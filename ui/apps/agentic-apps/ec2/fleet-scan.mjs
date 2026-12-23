import { GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { DescribeAddressesCommand, DescribeTagsCommand, DescribeVolumesCommand } from "@aws-sdk/client-ec2";
import { findWaste, summarizeCpu } from "./waste.mjs";

const DAY = 86_400_000;
const USAGE_DAYS = 14;
const errorSummary = (error) => String(error?.name || "AWS request failed").slice(0, 120);

/** Fleet-wide waste scan: inventory pages from the shared cache, plus CPU, EBS and Elastic IP facts per scope. */
export function createFleetScan(configuration, { inventory, clientsForScope, now = Date.now, log = console } = {}) {
  const scopes = configuration.accounts.flatMap((account) => configuration.regions.map((region) => ({ profile: account.profile, accountId: account.accountId || null, region })));
  const results = new Map(scopes.map((scope) => [key(scope), { ...scope, status: "pending", scannedAt: null, warnings: [], instances: [], volumes: [], addresses: [], findings: [] }]));
  const ttl = configuration.cacheTtlMs;
  let running = null;
  let startedAt = null;
  let completedAt = null;
  let refreshing = false;
  let completedScopes = 0;

  function key(scope) { return scope.profile + ":" + scope.region; }

  async function readInstances(scope) {
    const rows = []; let cursor = ""; let pages = 0; const warnings = [];
    do {
      const page = await inventory.read(scope, { cursor });
      rows.push(...page.instances); warnings.push(...page.warnings);
      cursor = page.nextToken || ""; pages += 1;
    } while (cursor && pages < 200);
    return { rows, warnings, accountId: rows[0]?.accountId || scope.accountId };
  }

  async function readUsage(clients, instances, signal) {
    const usage = new Map();
    const running = instances.filter((row) => row.state === "running");
    const end = new Date(Math.floor(now() / DAY) * DAY);
    const start = new Date(end.getTime() - USAGE_DAYS * DAY);
    for (let offset = 0; offset < running.length; offset += 250) {
      const batch = running.slice(offset, offset + 250);
      const queries = batch.flatMap((row, index) => ["Average", "Maximum"].map((stat) => ({
        Id: (stat === "Average" ? "a" : "m") + index,
        MetricStat: { Metric: { Namespace: "AWS/EC2", MetricName: "CPUUtilization", Dimensions: [{ Name: "InstanceId", Value: row.instanceId }] }, Period: 86_400, Stat: stat },
        ReturnData: true,
      })));
      const series = new Map(); let token; let pages = 0;
      do {
        const page = await clients.cloudwatch.send(new GetMetricDataCommand({ MetricDataQueries: queries, StartTime: start, EndTime: end, ScanBy: "TimestampAscending", ...(token ? { NextToken: token } : {}) }), { abortSignal: signal });
        for (const result of page.MetricDataResults || []) series.set(result.Id, [...(series.get(result.Id) || []), ...(result.Values || [])]);
        token = page.NextToken; pages += 1;
      } while (token && pages < 20);
      batch.forEach((row, index) => {
        const summary = summarizeCpu(series.get("a" + index) || [], series.get("m" + index) || []);
        if (summary) usage.set(row.instanceId, summary);
      });
    }
    return usage;
  }

  async function readVolumes(clients, scope, accountId, signal) {
    const volumes = []; let token; let pages = 0;
    do {
      const page = await clients.ec2.send(new DescribeVolumesCommand({ MaxResults: 500, ...(token ? { NextToken: token } : {}) }), { abortSignal: signal });
      for (const volume of page.Volumes || []) volumes.push({
        volumeId: volume.VolumeId, name: volume.Tags?.find((tag) => tag.Key === "Name")?.Value || null,
        state: volume.State, volumeType: volume.VolumeType, sizeGiB: volume.Size ?? 0,
        createdAt: volume.CreateTime ? new Date(volume.CreateTime).toISOString() : null,
        attachedTo: (volume.Attachments || []).map((item) => item.InstanceId).filter(Boolean),
        tags: (volume.Tags || []).map((tag) => ({ key: String(tag.Key || ""), value: String(tag.Value || "") })),
        accountId, profile: scope.profile, region: scope.region,
      });
      token = page.NextToken; pages += 1;
    } while (token && pages < 40);
    return volumes;
  }

  async function readAddresses(clients, scope, accountId, signal) {
    const page = await clients.ec2.send(new DescribeAddressesCommand({}), { abortSignal: signal });
    return (page.Addresses || []).filter((address) => address.AllocationId).map((address) => ({
      allocationId: address.AllocationId, publicIp: address.PublicIp || null,
      associated: Boolean(address.AssociationId || address.InstanceId || address.NetworkInterfaceId),
      tags: (address.Tags || []).map((tag) => ({ key: String(tag.Key || ""), value: String(tag.Value || "") })),
      accountId, profile: scope.profile, region: scope.region,
    }));
  }

  async function scanScope(scope, failures) {
    const entry = results.get(key(scope));
    entry.status = "scanning";
    const warnings = [];
    const signal = AbortSignal.timeout(120_000);
    try {
      // A failed AWS refresh leaves the old cache readable. Never label it as fresh.
      if (failures.has(key(scope))) {
        Object.assign(entry, { status: entry.scannedAt ? "stale" : "error", error: failures.get(key(scope)) });
        return;
      }
      const { rows, warnings: inventoryWarnings, accountId } = await readInstances(scope);
      warnings.push(...inventoryWarnings);
      const clients = clientsForScope(scope);
      const [usage, volumes, addresses] = await Promise.all([
        readUsage(clients, rows, signal).catch((error) => { warnings.push("CPU usage unavailable: " + errorSummary(error) + "."); return new Map(); }),
        readVolumes(clients, scope, accountId, signal).catch((error) => { warnings.push("EBS volumes unavailable: " + errorSummary(error) + "."); return []; }),
        readAddresses(clients, scope, accountId, signal).catch((error) => { warnings.push("Elastic IPs unavailable: " + errorSummary(error) + "."); return []; }),
      ]);
      const instances = rows.map((row) => ({ ...row, usage: usage.get(row.instanceId) || null }));
      Object.assign(entry, { status: "ready", scannedAt: new Date(now()).toISOString(), warnings: [...new Set(warnings)].slice(0, 20), instances, volumes, addresses, findings: findWaste({ instances, volumes, addresses }, { now: now() }), error: null });
    } catch (error) {
      // Keep the last good scan visible; the error explains why it is older.
      Object.assign(entry, { status: entry.scannedAt ? "stale" : "error", error: errorSummary(error) });
      log.warn?.("[ec2-fleet] Scope scan failed", { profile: scope.profile, region: scope.region, error: errorSummary(error) });
    }
  }

  async function collect(refreshInventory) {
    startedAt = new Date(now()).toISOString();
    completedScopes = 0;
    const failures = new Map();
    if (refreshInventory) {
      // Finish the inventory pass first so we never race the background cache writer.
      const status = await inventory.refreshAll();
      for (const failure of status.failures) failures.set(key(failure), failure.error);
    }
    const queue = [...scopes];
    const worker = async () => {
      while (queue.length) {
        await scanScope(queue.shift(), failures);
        completedScopes += 1;
      }
    };
    await Promise.all([worker(), worker()]);
    completedAt = new Date(now()).toISOString();
  }

  function scan({ force = false, refreshInventory = false } = {}) {
    if (running && (!refreshInventory || refreshing)) return running;
    if (!refreshInventory && !force && completedAt && Date.parse(completedAt) + ttl > now()) return Promise.resolve();
    // Queue at most one live refresh behind a cached rescan. Other callers join it.
    const previous = running;
    refreshing = refreshInventory;
    const task = (previous ? previous.then(() => collect(true)) : collect(refreshInventory)).finally(() => {
      if (running === task) { running = null; refreshing = false; }
    });
    running = task;
    return task;
  }

  function snapshot() {
    const entries = [...results.values()];
    return {
      scanning: Boolean(running), refreshing, completedScopes, startedAt, completedAt,
      scopes: entries.map(({ profile, accountId, region, status, scannedAt, warnings, error, instances, volumes }) => ({ profile, accountId, region, status, scannedAt, warnings, error: error || null, instanceCount: instances.length, volumeCount: volumes.length })),
      instances: entries.flatMap((entry) => entry.instances),
      volumes: entries.flatMap((entry) => entry.volumes.filter((volume) => volume.state === "available")),
      addresses: entries.flatMap((entry) => entry.addresses),
      findings: entries.flatMap((entry) => entry.findings),
    };
  }

  /** Marks one instance's state after a verified power change, so the overview does not wait for the next scan. */
  function applyInstanceState(target, state) {
    const entry = results.get(key(target));
    const row = entry?.instances.find((item) => item.instanceId === target.instanceId);
    if (!row) return;
    // A status check can observe a stop long after it happened.
    row.retrievedAt = target.retrievedAt;
    row.stoppedAt = state === "stopped" ? target.stoppedAt ?? null : null;
    row.state = state;
    entry.findings = findWaste(entry, { now: now() });
  }

  /** The scanned instance row (with tags) for a label target, or null. */
  function findInstance(target) {
    const entry = results.get(key(target));
    if (!entry || (entry.accountId && entry.accountId !== target.accountId)) return null;
    return entry.instances.find((row) => row.instanceId === target.resourceId && row.accountId === target.accountId) || null;
  }

  function hasResource(target) {
    const entry = results.get(key(target));
    if (!entry || (entry.accountId && entry.accountId !== target.accountId)) return false;
    const id = target.resourceId;
    return entry.instances.some((row) => row.instanceId === id && row.accountId === target.accountId) ||
      entry.volumes.some((row) => row.volumeId === id) || entry.addresses.some((row) => row.allocationId === id);
  }

  function rowsOf(entry) {
    return [
      ...entry.instances.map((row) => [row, row.instanceId]),
      ...entry.volumes.map((row) => [row, row.volumeId]),
      ...entry.addresses.map((row) => [row, row.allocationId]),
    ];
  }

  /** Any scanned resource (instance, volume or Elastic IP) for a label target, or null. */
  function findResource(target) {
    const entry = results.get(key(target));
    if (!entry || (entry.accountId && entry.accountId !== target.accountId)) return null;
    const found = rowsOf(entry).find(([row, id]) => id === target.resourceId && (!row.accountId || row.accountId === target.accountId));
    return found ? found[0] : null;
  }

  /** Replaces one resource's tags after a verified tag write, so the page does not wait for the next scan. */
  function applyTags(target, tags) {
    const row = findResource(target);
    if (!row) return;
    row.tags = tags.map((tag) => ({ key: String(tag.key), value: String(tag.value ?? "") }));
    if (Object.hasOwn(row, "tagCount")) row.tagCount = row.tags.length;
    if (target.resourceId.startsWith("i-")) row.name = row.tags.find((tag) => tag.key === "Name")?.value || row.name;
  }

  /**
   * Re-reads only the given tag keys (labels kept as AWS tags) in every scanned scope. One cheap,
   * read-only call per scope picks up labels another deployment saved, without a full rescan.
   */
  async function refreshTags(keys) {
    let updated = 0;
    for (const entry of results.values()) {
      if (!entry.scannedAt) continue;
      try {
        const clients = clientsForScope(entry);
        const found = new Map(); let token; let pages = 0;
        do {
          const page = await clients.ec2.send(new DescribeTagsCommand({ Filters: [{ Name: "key", Values: keys }, { Name: "resource-type", Values: ["instance", "volume", "elastic-ip"] }], MaxResults: 1000, ...(token ? { NextToken: token } : {}) }), { abortSignal: AbortSignal.timeout(30_000) });
          for (const tag of page.Tags || []) found.set(tag.ResourceId, [...(found.get(tag.ResourceId) || []), { key: String(tag.Key || ""), value: String(tag.Value ?? "") }]);
          token = page.NextToken; pages += 1;
        } while (token && pages < 50);
        if (token) continue; // Too many to read safely: keep this scope's scanned tags.
        for (const [row, id] of rowsOf(entry)) {
          const next = [...row.tags.filter((tag) => !keys.includes(tag.key)), ...(found.get(id) || [])];
          const before = JSON.stringify(row.tags.filter((tag) => keys.includes(tag.key)).sort((a, b) => a.key.localeCompare(b.key)));
          const after = JSON.stringify((found.get(id) || []).slice().sort((a, b) => a.key.localeCompare(b.key)));
          if (before === after) continue;
          row.tags = next; if (Object.hasOwn(row, "tagCount")) row.tagCount = next.length; updated += 1;
        }
      } catch (error) {
        log.warn?.("[ec2-fleet] Label tag refresh failed", { profile: entry.profile, region: entry.region, error: errorSummary(error) });
      }
    }
    return updated;
  }

  return { scan, snapshot, applyInstanceState, hasResource, findInstance, findResource, applyTags, refreshTags };
}

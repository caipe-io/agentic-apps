/** Pure waste findings and label suggestions. Inputs are AWS facts; outputs say which rule produced them. */

export const HOURS_PER_MONTH = 730;
export const ELASTIC_IP_MONTHLY_USD = 3.6;
/** us-east-1 list prices per GB-month; labeled as estimates wherever they are shown. */
export const EBS_GB_MONTH_USD = { gp3: 0.08, gp2: 0.1, io1: 0.125, io2: 0.125, st1: 0.045, sc1: 0.015, standard: 0.05 };
const DAY = 86_400_000;
const round = (value) => Math.round(value * 100) / 100;

export const WASTE_RULES = {
  idle: { title: "Idle running instance", action: "stop", lifecycle: "check-owner", rule: "CPU daily average stayed under 5% for 14 days." },
  oversized: { title: "Oversized instance", action: "rightsize", lifecycle: "recheck-6m", rule: "Average CPU under 15% and peak under 30% on 8 or more vCPUs." },
  "stopped-long": { title: "Stopped for over 30 days", action: "review-delete", lifecycle: "delete", rule: "Instance has been stopped for 30 days or more; attached EBS is still billed." },
  "unattached-volume": { title: "Unattached EBS volume", action: "delete-volume", lifecycle: "delete", rule: "Volume is in the available state with no attachment." },
  "idle-address": { title: "Unassociated Elastic IP", action: "release-address", lifecycle: "delete", rule: "Elastic IP has no association and is billed hourly." },
};

/** Parses "User initiated (2025-01-02 03:04:05 GMT)" from EC2 StateTransitionReason. */
export function stoppedAtFromReason(reason) {
  const match = /\((\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) GMT\)/.exec(String(reason || ""));
  if (!match) return null;
  const value = Date.parse(match[1] + "T" + match[2] + "Z");
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

export function volumeMonthlyUsd(volume) {
  const rate = EBS_GB_MONTH_USD[volume.volumeType] ?? EBS_GB_MONTH_USD.gp3;
  return round((volume.sizeGiB || 0) * rate);
}

/** Summarizes daily CloudWatch averages and maxima for one instance. */
export function summarizeCpu(dailyAverages, dailyMaxima) {
  const averages = dailyAverages.filter(Number.isFinite);
  const maxima = dailyMaxima.filter(Number.isFinite);
  if (!averages.length) return null;
  return {
    days: averages.length,
    avgCpu: round(averages.reduce((sum, value) => sum + value, 0) / averages.length),
    maxDailyAvg: round(Math.max(...averages)),
    peakCpu: maxima.length ? round(Math.max(...maxima)) : null,
    daily: averages.map(round),
  };
}

function base(kind, resource, monthlyUsd, savingsUsd, evidence, confidence) {
  return { id: kind + ":" + resource.accountId + ":" + resource.region + ":" + resource.resourceId, kind, ...WASTE_RULES[kind], resource, monthlyUsd, savingsUsd, evidence, confidence, source: "rule" };
}

/** One scope's waste findings. `now` is injectable for tests. */
export function findWaste({ instances = [], volumes = [], addresses = [] }, { now = Date.now() } = {}) {
  const findings = [];
  const ref = (row, extra = {}) => ({ type: "ec2-instance", resourceId: row.instanceId, name: row.name, accountId: row.accountId, profile: row.profile, region: row.region, ...extra });
  const attached = new Map();
  for (const volume of volumes) for (const instanceId of volume.attachedTo || []) {
    attached.set(instanceId, (attached.get(instanceId) || 0) + volumeMonthlyUsd(volume));
  }
  for (const row of instances) {
    const hourly = row.pricing?.hourlyUsd;
    const monthly = Number.isFinite(hourly) ? round(hourly * HOURS_PER_MONTH) : null;
    const usage = row.usage;
    if (row.state === "running" && usage && usage.days >= 7) {
      if (usage.maxDailyAvg < 5) {
        findings.push(base("idle", ref(row), monthly, monthly, [`Daily average CPU peaked at ${usage.maxDailyAvg}% over ${usage.days} days.`, `Average CPU ${usage.avgCpu}%.`], usage.days >= 13 ? 0.9 : 0.75));
      } else if ((row.vcpu ?? 0) >= 8 && usage.avgCpu < 15 && usage.peakCpu !== null && usage.peakCpu < 30) {
        findings.push(base("oversized", ref(row), monthly, monthly === null ? null : round(monthly * 0.5), [`${row.vcpu} vCPUs averaging ${usage.avgCpu}% CPU, peak ${usage.peakCpu}%.`, "One size down halves the on-demand rate."], 0.7));
      }
    }
    if (row.state === "stopped" && row.stoppedAt) {
      const days = Math.floor((now - Date.parse(row.stoppedAt)) / DAY);
      if (days >= 30) {
        const storage = round(attached.get(row.instanceId) || 0);
        findings.push(base("stopped-long", ref(row, { stoppedDays: days }), storage || null, storage || null, [`Stopped ${days} days ago.`, storage ? `Attached EBS costs about $${storage}/month.` : "Attached EBS cost is unknown."], days >= 90 ? 0.85 : 0.65));
      }
    }
  }
  for (const volume of volumes) if (volume.state === "available") {
    const monthly = volumeMonthlyUsd(volume);
    const days = volume.createdAt ? Math.floor((now - Date.parse(volume.createdAt)) / DAY) : null;
    findings.push(base("unattached-volume", { type: "ebs-volume", resourceId: volume.volumeId, name: volume.name, accountId: volume.accountId, profile: volume.profile, region: volume.region }, monthly, monthly, [`${volume.sizeGiB} GiB ${volume.volumeType} with no attachment.`, days === null ? "Creation time unknown." : `Created ${days} days ago.`], days !== null && days >= 30 ? 0.85 : 0.6));
  }
  for (const address of addresses) if (!address.associated) {
    findings.push(base("idle-address", { type: "elastic-ip", resourceId: address.allocationId, name: address.publicIp, accountId: address.accountId, profile: address.profile, region: address.region }, ELASTIC_IP_MONTHLY_USD, ELASTIC_IP_MONTHLY_USD, [`${address.publicIp} has no association.`], 0.9));
  }
  return findings;
}

const normalizeKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Owner from configured tag keys first; otherwise a Name prefix shared by owned instances. */
export function suggestOwner(row, ownerTagKeys, prefixOwners) {
  const wanted = ownerTagKeys.map(normalizeKey);
  for (const key of wanted) {
    const tag = row.tags?.find((item) => normalizeKey(item.key) === key && item.value.trim());
    if (tag) return { value: tag.value.trim().slice(0, 120), confidence: 0.95, reason: `Tag ${tag.key} = ${tag.value.trim().slice(0, 60)}.` };
  }
  const prefix = namePrefix(row.name);
  const owner = prefix && prefixOwners.get(prefix);
  if (owner) return { value: owner.value, confidence: 0.7, reason: `${owner.count} other "${prefix}-*" resources are owned by ${owner.value}.` };
  return null;
}

function namePrefix(name) {
  const match = /^([a-z][a-z0-9]{2,})[-_]/i.exec(String(name || ""));
  return match ? match[1].toLowerCase() : null;
}

/** Builds the prefix → owner map from resources whose owner is already known and unambiguous. */
export function ownerPrefixes(rows, ownerOf) {
  const counts = new Map();
  for (const row of rows) {
    const prefix = namePrefix(row.name); const owner = ownerOf(row);
    if (!prefix || !owner) continue;
    const entry = counts.get(prefix) || new Map();
    entry.set(owner, (entry.get(owner) || 0) + 1);
    counts.set(prefix, entry);
  }
  const result = new Map();
  for (const [prefix, owners] of counts) {
    if (owners.size !== 1) continue;
    const [[value, count]] = owners;
    if (count >= 2) result.set(prefix, { value, count });
  }
  return result;
}

/** Priority hints from explicit tags only; anything else is left for the agent review. */
export function suggestPriority(row) {
  const tags = new Map((row.tags || []).map((tag) => [normalizeKey(tag.key), normalizeKey(tag.value)]));
  const tagged = tags.get("priority") || tags.get("criticality") || tags.get("tier");
  const map = { critical: "critical", p0: "critical", tier0: "critical", tier1: "critical", essential: "essential", high: "essential", p1: "essential", tier2: "essential", nonessential: "non-essential", low: "non-essential", p3: "non-essential", tier3: "non-essential" };
  if (tagged && map[tagged]) return { value: map[tagged], confidence: 0.9, reason: "Priority tag on the instance." };
  const env = tags.get("environment") || tags.get("env") || tags.get("stage");
  if (env && ["prod", "production", "prd"].includes(env)) return { value: "essential", confidence: 0.6, reason: "Environment tag says production." };
  if (env && ["dev", "development", "test", "qa", "sandbox", "lab", "demo", "poc"].includes(env)) return { value: "non-essential", confidence: 0.8, reason: `Environment tag says ${env}.` };
  return null;
}

/** Lifecycle from the strongest waste finding; unowned resources go to "Check with owner". */
export function suggestLifecycle(findings, hasOwner) {
  const order = ["idle-address", "unattached-volume", "stopped-long", "idle", "oversized"];
  const finding = order.map((kind) => findings.find((item) => item.kind === kind)).find(Boolean);
  if (finding) return { value: finding.lifecycle, confidence: finding.confidence, reason: finding.rule };
  if (!hasOwner) return { value: "check-owner", confidence: 0.6, reason: "No owner tag or label." };
  return null;
}

/** Rule-based label proposals for every resource. Values already stored are never proposed again. */
export function proposeLabels({ instances = [], volumes = [], addresses = [], findings = [] }, ownerTagKeys) {
  const wanted = ownerTagKeys.map(normalizeKey);
  const tagOwner = (row) => row.tags?.find((tag) => wanted.includes(normalizeKey(tag.key)) && tag.value.trim())?.value.trim() || null;
  const ownerOf = (row) => row.ownerExclusion ? null : row.workloadLabels?.owner || tagOwner(row);
  const prefixes = ownerPrefixes([...instances, ...volumes], ownerOf);
  const byResource = new Map();
  for (const finding of findings) {
    const id = finding.resource.accountId + ":" + finding.resource.region + ":" + finding.resource.resourceId;
    byResource.set(id, [...(byResource.get(id) || []), finding]);
  }
  const rows = [
    ...instances.filter((row) => row.state !== "terminated").map((row) => ({ row, type: "ec2-instance", resourceId: row.instanceId })),
    ...volumes.map((row) => ({ row, type: "ebs-volume", resourceId: row.volumeId })),
    ...addresses.filter((row) => !row.associated).map((row) => ({ row, type: "elastic-ip", resourceId: row.allocationId })),
  ];
  const proposals = [];
  for (const { row, type, resourceId } of rows) {
    const labels = row.workloadLabels || {};
    const id = row.accountId + ":" + row.region + ":" + resourceId;
    const proposal = { id, type, resourceId, name: row.name ?? row.publicIp ?? null, accountId: row.accountId, profile: row.profile, region: row.region };
    // Resources already owned through a label or an owner tag need no owner proposal.
    if (!row.ownerExclusion && !ownerOf(row)) {
      const owner = suggestOwner(row, ownerTagKeys, prefixes);
      if (owner) proposal.owner = owner;
    }
    if (type === "ec2-instance" && !row.workloadPriority) {
      const priority = suggestPriority(row);
      proposal.priority = priority || { value: null, confidence: 0, reason: "No priority signal in tags; the agent reviews this one." };
    }
    if (!labels.lifecycle) {
      const lifecycle = suggestLifecycle(byResource.get(id) || [], Boolean(ownerOf(row) || proposal.owner));
      if (lifecycle) proposal.lifecycle = lifecycle;
    }
    if (proposal.owner || proposal.priority || proposal.lifecycle) proposals.push(proposal);
  }
  return proposals;
}

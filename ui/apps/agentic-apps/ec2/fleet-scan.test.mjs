import assert from "node:assert/strict";
import test from "node:test";
import { createFleetScan } from "./fleet-scan.mjs";

const configuration = { accounts: [{ profile: "dev", accountId: "111111111111" }, { profile: "prod", accountId: "222222222222" }], regions: ["us-east-1"], cacheTtlMs: 60_000 };
const now = () => Date.parse("2026-12-15T12:00:00Z");

function instanceRow(scope, id, state = "running") {
  return { instanceId: id, name: "web", state, vcpu: 2, tags: [], pricing: { hourlyUsd: 0.2 }, accountId: scope.accountId, profile: scope.profile, region: scope.region };
}

test("scans every scope, merges CPU, volumes and Elastic IPs, and survives partial AWS failures", async () => {
  const inventory = { read: async (scope) => ({ instances: [instanceRow(scope, scope.profile === "dev" ? "i-00000000000000001" : "i-00000000000000002")], warnings: [], nextToken: null }) };
  const clientsForScope = (scope) => ({
    cloudwatch: { send: async (command) => {
      if (scope.profile === "prod") throw Object.assign(new Error("denied"), { name: "AccessDenied" });
      return { MetricDataResults: command.input.MetricDataQueries.map((query) => ({ Id: query.Id, Values: query.Id.startsWith("a") ? Array(14).fill(1) : Array(14).fill(4) })) };
    } },
    ec2: { send: async (command) => command.constructor.name === "DescribeVolumesCommand"
      ? { Volumes: [{ VolumeId: "vol-00000000000000001", State: "available", VolumeType: "gp3", Size: 10, Attachments: [] }] }
      : { Addresses: [{ AllocationId: "eipalloc-00000000000000001", PublicIp: "198.51.100.1" }] } },
  });
  const fleet = createFleetScan(configuration, { inventory, clientsForScope, now, log: { warn() {} } });
  await fleet.scan();
  const snapshot = fleet.snapshot();
  assert.equal(snapshot.scanning, false);
  assert.deepEqual(snapshot.scopes.map((scope) => scope.status), ["ready", "ready"]);
  assert.equal(snapshot.instances.find((row) => row.profile === "dev").usage.avgCpu, 1);
  assert.equal(snapshot.instances.find((row) => row.profile === "prod").usage, null);
  assert.match(snapshot.scopes[1].warnings[0], /CPU usage unavailable: AccessDenied/);
  assert.deepEqual(snapshot.findings.map((finding) => finding.kind).sort(), ["idle", "idle-address", "idle-address", "unattached-volume", "unattached-volume"]);
  assert.equal(fleet.hasResource({ profile: "dev", region: "us-east-1", accountId: "111111111111", resourceId: "vol-00000000000000001" }), true);
  assert.equal(fleet.hasResource({ profile: "dev", region: "us-east-1", accountId: "222222222222", resourceId: "vol-00000000000000001" }), false);
  fleet.applyInstanceState({ profile: "dev", region: "us-east-1", instanceId: "i-00000000000000001" }, "stopped");
  assert.equal(fleet.snapshot().findings.some((finding) => finding.kind === "idle"), false);
});

test("live state updates keep the observed running and stop timestamps distinct", async () => {
  const scope = { profile: "primary", region: "us-east-1" };
  const instance = instanceRow(scope, "i-00000001");
  const inventory = { read: async () => ({ instances: [instance], warnings: [] }) };
  const clientsForScope = () => ({ cloudwatch: { send: async () => ({}) }, ec2: { send: async () => ({}) } });
  const fleet = createFleetScan({ ...configuration, accounts: [scope] }, { inventory, clientsForScope, now });
  await fleet.scan();
  const observed = { ...instance, retrievedAt: "2026-12-15T11:00:00Z", stoppedAt: "2026-12-10T10:00:00Z" };
  fleet.applyInstanceState(observed, "stopped");
  assert.equal(fleet.snapshot().instances[0].stoppedAt, observed.stoppedAt);
  fleet.applyInstanceState({ ...observed, stoppedAt: null }, "stopped");
  assert.equal(fleet.snapshot().instances[0].stoppedAt, null);
  fleet.applyInstanceState(observed, "running");
  assert.equal(fleet.snapshot().instances[0].retrievedAt, observed.retrievedAt);
  assert.equal(fleet.snapshot().instances[0].stoppedAt, null);
});

test("a failed rescan keeps the last good data and marks it stale", async () => {
  let fail = false;
  const inventory = { read: async (scope) => { if (fail) throw Object.assign(new Error("x"), { name: "ExpiredToken" }); return { instances: [instanceRow(scope, "i-00000000000000001")], warnings: [], nextToken: null }; } };
  const clientsForScope = () => ({ cloudwatch: { send: async () => ({ MetricDataResults: [] }) }, ec2: { send: async () => ({}) } });
  const fleet = createFleetScan({ ...configuration, accounts: [configuration.accounts[0]] }, { inventory, clientsForScope, now, log: { warn() {} } });
  await fleet.scan();
  fail = true;
  await fleet.scan({ force: true });
  const [scope] = fleet.snapshot().scopes;
  assert.equal(scope.status, "stale");
  assert.equal(scope.error, "ExpiredToken");
  assert.equal(fleet.snapshot().instances.length, 1);
});

test("label tags refresh from AWS without a rescan, and a tag write updates one resource", async () => {
  const inventory = { read: async (scope) => ({ instances: [{ ...instanceRow(scope, scope.profile === "dev" ? "i-00000000000000001" : "i-00000000000000002"), tags: [{ key: "Name", value: "web" }, { key: "Priority", value: "Essential" }], tagCount: 2 }], warnings: [], nextToken: null }) };
  let failProd = false;
  const clientsForScope = (scope) => ({
    cloudwatch: { send: async () => ({ MetricDataResults: [] }) },
    ec2: { send: async (command) => {
      const name = command.constructor.name;
      if (name === "DescribeVolumesCommand") return { Volumes: [] };
      if (name === "DescribeAddressesCommand") return { Addresses: [] };
      if (name === "DescribeTagsCommand") {
        assert.deepEqual(command.input.Filters[0], { Name: "key", Values: ["Priority", "OwnerEmail"] });
        if (scope.profile === "prod" && failProd) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
        return { Tags: scope.profile === "dev" ? [{ ResourceId: "i-00000000000000001", Key: "Priority", Value: "Non-essential" }, { ResourceId: "i-00000000000000001", Key: "OwnerEmail", Value: "jane@example.com" }] : [] };
      }
      throw new Error("unexpected " + name);
    } },
  });
  const warnings = [];
  const fleet = createFleetScan(configuration, { inventory, clientsForScope, now, log: { warn: (...args) => warnings.push(args) } });
  await fleet.scan();
  assert.equal(await fleet.refreshTags(["Priority", "OwnerEmail"]), 2, "dev gains labels, prod loses its Priority tag");
  const dev = fleet.findResource({ profile: "dev", region: "us-east-1", accountId: "111111111111", resourceId: "i-00000000000000001" });
  assert.deepEqual(dev.tags, [{ key: "Name", value: "web" }, { key: "Priority", value: "Non-essential" }, { key: "OwnerEmail", value: "jane@example.com" }]);
  assert.equal(dev.tagCount, 3);
  const prod = fleet.findResource({ profile: "prod", region: "us-east-1", accountId: "222222222222", resourceId: "i-00000000000000002" });
  assert.deepEqual(prod.tags, [{ key: "Name", value: "web" }]);
  assert.equal(await fleet.refreshTags(["Priority", "OwnerEmail"]), 0, "nothing changed");
  failProd = true;
  fleet.applyTags({ profile: "prod", region: "us-east-1", accountId: "222222222222", resourceId: "i-00000000000000002" }, [{ key: "Name", value: "api" }, { key: "Priority", value: "Critical" }]);
  assert.equal(await fleet.refreshTags(["Priority", "OwnerEmail"]), 0);
  assert.deepEqual(prod.tags.map((tag) => tag.value), ["api", "Critical"], "a failed refresh keeps what the scope had");
  assert.equal(prod.name, "api");
  assert.equal(warnings.length, 1);
  assert.equal(fleet.findResource({ profile: "dev", region: "us-east-1", accountId: "222222222222", resourceId: "i-00000000000000001" }), null);
});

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

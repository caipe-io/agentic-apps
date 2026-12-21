import assert from "node:assert/strict";
import test from "node:test";
import { findWaste, proposeLabels, stoppedAtFromReason, summarizeCpu } from "./waste.mjs";

const now = Date.parse("2026-12-15T00:00:00Z");
const scope = { accountId: "111111111111", profile: "primary", region: "us-east-1" };
const instance = (id, extra) => ({ instanceId: id, name: null, state: "running", vcpu: 2, tags: [], pricing: { hourlyUsd: 0.1 }, ...scope, ...extra });

test("parses stop times and CPU summaries", () => {
  assert.equal(stoppedAtFromReason("User initiated (2026-10-01 12:30:00 GMT)"), "2026-10-01T12:30:00.000Z");
  assert.equal(stoppedAtFromReason("Server.SpotInstanceTermination"), null);
  assert.deepEqual(summarizeCpu([1, 2, 3], [4, 9]), { days: 3, avgCpu: 2, maxDailyAvg: 3, peakCpu: 9, daily: [1, 2, 3] });
  assert.equal(summarizeCpu([], []), null);
});

test("finds idle, oversized, long-stopped, unattached and unassociated waste", () => {
  const findings = findWaste({
    instances: [
      instance("i-00000000000000001", { usage: { days: 14, avgCpu: 1, maxDailyAvg: 3, peakCpu: 20 } }),
      instance("i-00000000000000002", { vcpu: 16, usage: { days: 14, avgCpu: 9, maxDailyAvg: 12, peakCpu: 25 } }),
      instance("i-00000000000000003", { state: "stopped", stoppedAt: "2026-08-01T00:00:00Z" }),
      instance("i-00000000000000004", { usage: { days: 14, avgCpu: 40, maxDailyAvg: 60, peakCpu: 90 } }),
      instance("i-00000000000000005", { usage: { days: 3, avgCpu: 1, maxDailyAvg: 1, peakCpu: 1 } }),
    ],
    volumes: [
      { volumeId: "vol-00000000000000001", state: "available", volumeType: "gp3", sizeGiB: 100, createdAt: "2026-01-01T00:00:00Z", attachedTo: [], ...scope },
      { volumeId: "vol-00000000000000002", state: "in-use", volumeType: "gp2", sizeGiB: 50, attachedTo: ["i-00000000000000003"], ...scope },
    ],
    addresses: [{ allocationId: "eipalloc-00000000000000001", publicIp: "198.51.100.1", associated: false, ...scope }, { allocationId: "eipalloc-00000000000000002", associated: true, ...scope }],
  }, { now });
  const byKind = Object.fromEntries(findings.map((finding) => [finding.kind, finding]));
  assert.deepEqual(Object.keys(byKind).sort(), ["idle", "idle-address", "oversized", "stopped-long", "unattached-volume"]);
  assert.equal(byKind.idle.savingsUsd, 73);
  assert.equal(byKind.oversized.savingsUsd, 36.5);
  assert.equal(byKind["stopped-long"].savingsUsd, 5);
  assert.equal(byKind["unattached-volume"].savingsUsd, 8);
  assert.equal(byKind["idle-address"].savingsUsd, 3.6);
  assert.equal(findings.length, 5);
});

test("proposes owners, priorities and lifecycles without overwriting stored labels", () => {
  const instances = [
    instance("i-00000000000000001", { name: "billing-api-1", tags: [{ key: "Owner", value: "payments" }, { key: "env", value: "prod" }] }),
    instance("i-00000000000000002", { name: "billing-worker", tags: [{ key: "CreatedBy", value: "payments" }] }),
    instance("i-00000000000000003", { name: "billing-cron", tags: [{ key: "Environment", value: "dev" }], usage: { days: 14, avgCpu: 1, maxDailyAvg: 2, peakCpu: 5 } }),
    instance("i-00000000000000004", { name: "labelled", workloadLabels: { owner: "ops", lifecycle: "delete" }, workloadPriority: { value: "critical" } }),
  ];
  const findings = findWaste({ instances }, { now });
  const proposals = new Map(proposeLabels({ instances, findings }, ["Owner", "CreatedBy"]).map((proposal) => [proposal.resourceId, proposal]));
  assert.equal(proposals.get("i-00000000000000001").owner, undefined);
  assert.equal(proposals.get("i-00000000000000001").priority.value, "essential");
  const cron = proposals.get("i-00000000000000003");
  assert.equal(cron.owner.value, "payments");
  assert.equal(cron.owner.confidence, 0.7);
  assert.equal(cron.priority.value, "non-essential");
  assert.equal(cron.lifecycle.value, "check-owner");
  assert.equal(proposals.has("i-00000000000000004"), false);
  assert.equal(proposals.get("i-00000000000000002").priority.value, null);
});

test("owner suggestions never assign EKS nodes from a shared prefix", () => {
  const instances = [1, 2, 3].map((id) => instance("i-0000000" + id, {
    name: "example-" + id, ownerExclusion: id === 3 ? "EKS node" : null, tags: id === 3 ? [] : [{ key: "Owner", value: "owner@example.org" }],
  }));
  const proposals = proposeLabels({ instances }, ["Owner"]);
  assert.equal(proposals.find((item) => item.resourceId === instances[2].instanceId).owner, undefined);
});

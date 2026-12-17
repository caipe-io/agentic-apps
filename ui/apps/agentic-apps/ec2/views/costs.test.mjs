import assert from "node:assert/strict";
import test from "node:test";
import { costsView } from "./costs.mjs";

// Round-trip every lib function through toString(), as the browser receives them, so a reference
// outside a function body fails here instead of in the page.
const lib = Object.fromEntries(Object.entries(costsView.lib).map(([name, fn]) => [name, new Function("return " + fn.toString())()]));

const resource = (id, extra = {}) => ({
  key: "111111111111:us-east-1:" + id, type: "ec2-instance", resourceId: id, name: null, accountId: "111111111111", profile: "primary", region: "us-east-1",
  tags: [], owner: null, lifecycle: null, priority: null, state: "running", instanceType: "m5.large", gpu: false, platform: "Linux/UNIX",
  monthly: 70, savings: 0, findings: [], ...extra,
});

test("follows the view contract", () => {
  assert.equal(costsView.id, "costs");
  assert.equal(costsView.label, "Costs & analytics");
  const ids = [...costsView.markup.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(ids.length > 5);
  for (const id of ids) assert.match(id, /^costs-/, id);
  const selectors = [...costsView.styles.matchAll(/([^{}]+)\{/g)].map((match) => match[1].trim()).filter((prelude) => !prelude.startsWith("@"));
  assert.ok(selectors.length > 10);
  for (const prelude of selectors) for (const selector of prelude.split(",")) assert.match(selector.trim(), /^#view-costs(?![\w-])/, selector);
  assert.equal(typeof new Function("return " + costsView.init.toString())(), "function");
  for (const fn of Object.values(lib)) assert.equal(typeof fn, "function");
});

test("summarizes known and unknown estimates", () => {
  const summary = lib.costSummary([
    resource("i-1", { monthly: 73 }),
    resource("i-2", { monthly: null }),
    resource("i-3", { state: "stopped", monthly: 0 }),
    resource("vol-1", { type: "ebs-volume", state: "available", monthly: 8, savings: 8 }),
    resource("eip-1", { type: "elastic-ip", state: "unassociated", monthly: 3.6, savings: 3.6 }),
  ]);
  assert.equal(summary.total, 5);
  assert.equal(summary.known, 4);
  assert.equal(summary.unknown, 1);
  assert.equal(Math.round(summary.monthly * 100) / 100, 84.6);
  assert.equal(summary.hourly, summary.monthly / 730);
  assert.equal(summary.daily, summary.hourly * 24);
  assert.deepEqual([summary.instances, summary.running, summary.runningPriced, summary.stopped, summary.orphaned], [3, 2, 1, 1, 2]);
  assert.equal(Math.round(summary.savings * 10) / 10, 11.6);
  assert.equal(lib.costSummary([]).monthly, 0);
});

test("groups every dimension and skips instance-only dimensions for other resources", () => {
  const names = { accounts: { primary: "Primary account" }, lifecycles: { delete: "DELETE" } };
  const instance = resource("i-1", { owner: "alice", priority: "non-essential", lifecycle: "delete", instanceType: "g5.xlarge", gpu: true, cpu: "x86" });
  const volume = resource("vol-1", { type: "ebs-volume", state: "available", instanceType: undefined, gpu: undefined, platform: undefined });
  assert.deepEqual(lib.dimensionOf(instance, "account", names), { key: "primary", label: "Primary account" });
  assert.deepEqual(lib.dimensionOf({ ...instance, profile: "" }, "account", names), { key: "111111111111", label: "111111111111" });
  assert.deepEqual(lib.dimensionOf(instance, "region"), { key: "us-east-1", label: "us-east-1" });
  assert.deepEqual(lib.dimensionOf(instance, "owner"), { key: "alice", label: "alice" });
  assert.deepEqual(lib.dimensionOf(volume, "owner"), { key: "@none", label: "Unowned" });
  assert.deepEqual(lib.dimensionOf(instance, "type"), { key: "g5.xlarge", label: "g5.xlarge" });
  assert.deepEqual(lib.dimensionOf(instance, "family"), { key: "g5", label: "g5" });
  assert.deepEqual(lib.dimensionOf(instance, "state"), { key: "running", label: "Running" });
  assert.deepEqual(lib.dimensionOf(volume, "state"), { key: "available", label: "Available (unattached)" });
  assert.deepEqual(lib.dimensionOf(instance, "priority"), { key: "non-essential", label: "Non-essential" });
  assert.deepEqual(lib.dimensionOf(resource("i-2"), "priority"), { key: "@none", label: "Unclassified" });
  assert.deepEqual(lib.dimensionOf(instance, "lifecycle", names), { key: "delete", label: "DELETE" });
  assert.deepEqual(lib.dimensionOf(volume, "lifecycle"), { key: "@none", label: "No lifecycle" });
  assert.deepEqual(lib.dimensionOf(volume, "resourceType"), { key: "ebs-volume", label: "EBS volumes" });
  assert.deepEqual(lib.dimensionOf(instance, "cpu"), { key: "x86", label: "x86" });
  assert.deepEqual(lib.dimensionOf(instance, "gpu"), { key: "gpu", label: "GPU" });
  assert.deepEqual(lib.dimensionOf(resource("i-3", { gpu: null }), "gpu"), { key: "@none", label: "GPU unknown" });
  assert.deepEqual(lib.dimensionOf(instance, "platform"), { key: "Linux/UNIX", label: "Linux/UNIX" });
  for (const dimension of ["type", "family", "priority", "cpu", "gpu", "platform"]) assert.equal(lib.dimensionOf(volume, dimension), null, dimension);
  assert.equal(lib.dimensionOf(instance, "nope"), null);
});

test("aggregates by cost or count and folds everything past the top 8 into Other", () => {
  const rows = Array.from({ length: 11 }, (_, index) => resource("i-" + index, { region: "r" + index, monthly: (index + 1) * 10, savings: index }));
  rows.push(resource("i-x", { region: "r0", monthly: null }));
  const byRegion = (row) => lib.dimensionOf(row, "region");
  const cost = lib.aggregate(rows, byRegion, { measure: "cost" });
  assert.equal(cost.groups, 11);
  assert.equal(cost.rows.length, 9);
  assert.deepEqual(cost.rows.slice(0, 2).map((row) => [row.key, row.monthly, row.value]), [["r10", 110, 110], ["r9", 100, 100]]);
  const other = cost.rows.at(-1);
  assert.equal(other.other, true);
  assert.equal(other.key, null);
  assert.equal(other.label, "Other (3 more)");
  assert.deepEqual([other.count, other.known, other.unknown, other.monthly, other.savings], [4, 3, 1, 60, 3]);
  assert.deepEqual([cost.totals.count, cost.totals.known, cost.totals.unknown, cost.totals.monthly], [12, 11, 1, 660]);
  assert.equal(cost.max, 110);
  const count = lib.aggregate(rows, byRegion, { measure: "count", limit: 3 });
  assert.equal(count.rows[0].key, "r0");
  assert.equal(count.rows[0].value, 2);
  assert.equal(count.rows.length, 4);
  assert.equal(lib.aggregate(rows.slice(0, 8), byRegion).rows.some((row) => row.other), false);
  assert.deepEqual(lib.aggregate([resource("vol-1", { type: "ebs-volume" })], (row) => lib.dimensionOf(row, "type")).rows, []);
});

test("sums waste savings by rule and keeps unknown savings visible", () => {
  const finding = (kind, savingsUsd) => ({ kind, savingsUsd, title: kind });
  const rules = { idle: { title: "Idle running instance" }, "stopped-long": { title: "Stopped for over 30 days" } };
  const result = lib.wasteByRule([
    resource("i-1", { findings: [finding("idle", 70)] }),
    resource("i-2", { findings: [finding("idle", 30), finding("stopped-long", null)] }),
    resource("vol-1", { findings: [finding("unattached-volume", 8)] }),
  ], rules);
  assert.deepEqual(result.rows.map((row) => [row.key, row.label, row.count, row.unknown, row.savings]), [
    ["idle", "Idle running instance", 2, 0, 100], ["unattached-volume", "unattached-volume", 1, 0, 8], ["stopped-long", "Stopped for over 30 days", 1, 1, 0]]);
  assert.equal(result.totals.savings, 108);
  assert.equal(result.max, 100);
});

test("lists top spenders by monthly estimate", () => {
  const rows = [resource("i-1", { monthly: 10 }), resource("i-2", { monthly: null }), resource("i-3", { monthly: 0 }), resource("i-4", { monthly: 90 }), resource("i-5", { monthly: 10, name: "a" })];
  assert.deepEqual(lib.topSpenders(rows).map((row) => row.resourceId), ["i-4", "i-5", "i-1"]);
  assert.equal(lib.topSpenders(rows, 1).length, 1);
});

test("adds CPU architecture from raw instances", () => {
  const raw = [
    { instanceId: "i-1", accountId: "111111111111", region: "us-east-1", architecture: "x86_64" },
    { instanceId: "i-2", accountId: "111111111111", region: "us-east-1", architecture: "arm64", cpuManufacturer: "AWS" },
    { instanceId: "i-3", accountId: "111111111111", region: "us-east-1", architecture: "arm64" },
  ];
  const result = lib.attachCpu([resource("i-1"), resource("i-2"), resource("i-3"), resource("i-4"), resource("vol-1", { type: "ebs-volume" })], raw);
  assert.deepEqual(result.map((row) => row.cpu), ["x86", "Graviton", "Arm · manufacturer unknown", "Unknown architecture", undefined]);
});

test("builds Overview searches with supported syntax only", () => {
  assert.equal(lib.searchFor("account", "primary"), "primary");
  assert.equal(lib.searchFor("account", "primary", { instancesOnly: true }), "instances primary");
  assert.equal(lib.searchFor("region", "us-west-2"), "us-west-2");
  assert.equal(lib.searchFor("owner", "alice@example.com"), "owned by alice@example.com");
  assert.equal(lib.searchFor("owner", "@none"), "no owner");
  assert.equal(lib.searchFor("owner", "(platform)"), "(platform)");
  assert.equal(lib.searchFor("type", "m5.large"), "instances m5.large");
  assert.equal(lib.searchFor("family", "m5"), "instances m5.");
  assert.equal(lib.searchFor("state", "stopped"), "stopped");
  assert.equal(lib.searchFor("state", "available"), "unattached volumes");
  assert.equal(lib.searchFor("state", "unassociated"), "elastic ips");
  assert.equal(lib.searchFor("state", "shutting-down"), "instances");
  assert.equal(lib.searchFor("priority", "non-essential"), "non-essential");
  assert.equal(lib.searchFor("priority", "@none"), "no priority");
  assert.equal(lib.searchFor("lifecycle", "recheck-6m"), "lifecycle recheck");
  assert.equal(lib.searchFor("lifecycle", "check-owner"), "lifecycle check with owner");
  assert.equal(lib.searchFor("lifecycle", "@none"), "no lifecycle");
  assert.equal(lib.searchFor("resourceType", "elastic-ip"), "elastic ips");
  assert.equal(lib.searchFor("gpu", "gpu"), "gpu");
  assert.equal(lib.searchFor("gpu", "no-gpu"), null);
  assert.equal(lib.searchFor("cpu", "x86"), null);
  assert.equal(lib.searchFor("platform", "Windows"), "instances Windows");
  assert.equal(lib.searchFor("waste", "stopped-long"), "stopped over 30 days");
  assert.equal(lib.searchFor("waste", "idle-address"), "elastic ips");
  assert.equal(lib.searchFor("region", null), null);
  assert.equal(lib.searchFor("owner", "x".repeat(300)).length, 200);
});

test("formats bar values and descriptions", () => {
  const row = { label: "primary", count: 3, known: 2, unknown: 1, monthly: 1234.4, savings: 50 };
  assert.deepEqual(lib.valueText(row, "cost"), { main: "$1,234", note: "+1 unpriced" });
  assert.deepEqual(lib.valueText({ ...row, known: 0, monthly: 0 }, "cost"), { main: "Unpriced", note: "+1 unpriced" });
  assert.deepEqual(lib.valueText(row, "count"), { main: "3", note: "" });
  assert.deepEqual(lib.valueText(row, "savings"), { main: "$50", note: "+1 unknown" });
  const totals = { count: 6, monthly: 2468.8, savings: 100 };
  assert.equal(lib.describeRow(row, "cost", totals), "primary: $1,234 per month, 1 unpriced, 50% of known cost, 3 resources");
  assert.equal(lib.describeRow(row, "count", totals), "primary: 3 resources, 50% of resources, $1,234 per month, 1 unpriced");
  assert.equal(lib.describeRow({ ...row, count: 1 }, "savings", totals), "primary: $50 per month savings, 50% of savings, 1 finding, 1 with unknown savings");
  assert.equal(lib.usd(0.1234, 3), "$0.123");
  assert.equal(lib.usd(1234.5), "$1,235");
  assert.equal(lib.usd(null), "—");
});

import assert from "node:assert/strict";
import test from "node:test";
import { gpuView } from "./gpu.mjs";
import { shutdownView } from "./shutdown.mjs";

const { shutdownPlan, daysUntil, shutdownCsv, shutdownText } = shutdownView.lib;
const { gpuModel, gpuFleet } = gpuView.lib;

const instance = (id, extra = {}) => ({
  key: "111122223333:us-east-2:" + id, type: "ec2-instance", resourceId: id, name: null, accountId: "111122223333", profile: "dev", region: "us-east-2",
  owner: null, state: "running", priority: "non-essential", monthly: 73, findings: [], usage: null, gpu: false, instanceType: "t3.large", ...extra,
});

test("the shutdown plan lists Non-essential instances and who stops each", () => {
  const plan = shutdownPlan([
    instance("i-0000000a", { monthly: 10 }),
    instance("i-0000000b", { monthly: 500, profile: "prod" }),
    instance("i-0000000c", { state: "stopped", monthly: 0 }),
    instance("i-0000000d", { priority: "essential" }),
    instance("i-0000000e", { state: "terminated" }),
    instance("i-0000000f", { monthly: null }),
    { ...instance("vol-0000000a"), type: "ebs-volume" },
  ], ["dev"]);
  assert.deepEqual(plan.rows.map((row) => [row.resourceId, row.plan]), [
    ["i-0000000b", "owner"], ["i-0000000a", "stop-here"], ["i-0000000f", "stop-here"], ["i-0000000c", "stopped"],
  ]);
  assert.deepEqual({ ...plan.totals, dailyRunning: Math.round(plan.totals.dailyRunning * 100) / 100 }, {
    total: 4, running: 3, stopped: 1, stoppable: 2, owner: 1, unpriced: 1, monthlyRunning: 510, dailyRunning: 16.77,
  });
  assert.equal(shutdownPlan([instance("i-0000000a")], []).rows[0].plan, "owner", "no power profiles means owners stop everything");
});

test("days until the stop date count whole UTC days", () => {
  const now = Date.parse("2026-12-16T22:30:00Z");
  assert.equal(daysUntil("2026-12-23", now), 7);
  assert.equal(daysUntil("2026-12-16", now), 0);
  assert.equal(daysUntil("2026-12-15", now), -1);
  assert.equal(daysUntil("", now), null);
  assert.equal(daysUntil("12/23/2026", now), null);
});

test("the CSV escapes quotes and neutralizes spreadsheet formulas", () => {
  const rows = shutdownPlan([instance("i-0000000a", { name: '=HYPERLINK("x")', owner: "team, \"core\"", lifecycle: "check-owner" })], ["dev"]).rows;
  const csv = shutdownCsv(rows, { dev: "Dev account" });
  const [header, line] = csv.trimEnd().split("\r\n");
  assert.equal(header, "Name,Instance ID,Account,Account ID,Region,Owner,Instance type,State,Plan,Monthly cost (USD),Lifecycle");
  assert.equal(line, `"'=HYPERLINK(""x"")",i-0000000a,Dev account,111122223333,us-east-2,"team, ""core""",t3.large,running,Stop from dashboard,73.00,check-owner`);
});

test("the chat list groups running instances by owner, unowned last", () => {
  const rows = shutdownPlan([
    instance("i-0000000a", { owner: "zeta" }), instance("i-0000000b"), instance("i-0000000c", { owner: "alpha", name: "web" }),
    instance("i-0000000d", { owner: "alpha", state: "stopped" }),
  ], ["dev"]).rows;
  assert.equal(shutdownText(rows, "Holiday shutdown", "2026-12-23"), [
    "Holiday shutdown — stopping by 2026-12-23: 3 running Non-essential instances", "",
    "alpha:", "- web (i-0000000c) · dev · us-east-2 · t3.large", "",
    "zeta:", "- i-0000000a · dev · us-east-2 · t3.large", "",
    "No owner:", "- i-0000000b · dev · us-east-2 · t3.large", "",
  ].join("\n").trimEnd() + "\n");
});

test("GPU instances get a model and an idle flag", () => {
  assert.equal(gpuModel("g5.2xlarge"), "NVIDIA A10G");
  assert.equal(gpuModel("p4d.24xlarge"), "NVIDIA A100");
  assert.equal(gpuModel("g9.xlarge"), "Other GPU");
  const fleet = gpuFleet([
    instance("i-0000000a", { gpu: true, instanceType: "g5.xlarge", usage: { avgCpu: 2 }, monthly: 700 }),
    instance("i-0000000b", { gpu: true, instanceType: "g5.2xlarge", usage: { avgCpu: 40 }, monthly: 900 }),
    instance("i-0000000c", { gpu: true, instanceType: "p3.2xlarge", findings: [{ kind: "idle" }], monthly: 2200 }),
    instance("i-0000000d", { gpu: true, instanceType: "g4dn.xlarge", state: "stopped", usage: { avgCpu: 0 }, monthly: 0 }),
    instance("i-0000000e", { gpu: false }),
  ]);
  assert.deepEqual(fleet.rows.map((row) => [row.resourceId, row.idle]), [["i-0000000c", true], ["i-0000000b", false], ["i-0000000a", true], ["i-0000000d", false]]);
  assert.deepEqual(fleet.models.map((model) => [model.model, model.running, model.idle, model.monthly]), [
    ["NVIDIA V100", 1, 1, 2200], ["NVIDIA A10G", 2, 1, 1600], ["NVIDIA T4", 0, 0, 0],
  ]);
  assert.deepEqual(fleet.totals, { total: 4, running: 3, idle: 2, monthly: 3800, idleMonthly: 2900 });
});

for (const view of [shutdownView, gpuView]) {
  test(`${view.id} view follows the module contract`, () => {
    for (const [, id] of view.markup.matchAll(/\bid="([^"]+)"/g)) assert.ok(id.startsWith(view.id + "-"), id);
    for (const rule of view.styles.split("}").map((part) => part.trim()).filter(Boolean)) {
      const selectors = rule.startsWith("@media") ? rule.slice(rule.indexOf("{") + 1).split("{")[0] : rule.split("{")[0];
      for (const selector of selectors.split(",")) assert.ok(selector.trim().startsWith("#view-" + view.id), selector);
    }
    assert.doesNotThrow(() => new Function("return " + view.init.toString())());
    for (const fn of Object.values(view.lib)) assert.doesNotThrow(() => new Function("return " + fn.toString())());
  });
}

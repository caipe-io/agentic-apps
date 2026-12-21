import assert from "node:assert/strict";
import test from "node:test";
import { gpuView } from "./gpu.mjs";
import { ec2ShutdownConfiguration, shutdownView } from "./shutdown.mjs";

const { shutdownPlan, daysUntil, shutdownCsv, shutdownText, parseKeepIds, replyUrl, ownerStatus, replyChoices, keptOnlineRows, overrideBy } = shutdownView.lib;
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
    total: 4, running: 3, stopped: 1, stoppable: 2, owner: 1, unpriced: 1, confirmed: 0, awaiting: 0, notNotified: 3, confirmedStoppable: 0, monthlyRunning: 510, dailyRunning: 16.77,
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
  assert.equal(header, "Name,Instance ID,Account,Account ID,Region,Owner,Owner email,Owner reply,Instance type,State,Plan,Monthly cost (USD),Lifecycle");
  assert.equal(line, `"'=HYPERLINK(""x"")",i-0000000a,Dev account,111122223333,us-east-2,"team, ""core""",,Not notified,t3.large,running,Stop from dashboard,73.00,check-owner`);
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
      const selectors = /^@(media|container)\b/.test(rule) ? rule.slice(rule.indexOf("{") + 1).split("{")[0] : rule.split("{")[0];
      for (const selector of selectors.split(",")) assert.ok(selector.trim().startsWith("#view-" + view.id), selector);
    }
    assert.doesNotThrow(() => new Function("return " + view.init.toString())());
    for (const fn of Object.values(view.lib)) assert.doesNotThrow(() => new Function("return " + fn.toString())());
  });
}

test("reply links carry up to 25 valid instance IDs and an optional choice", () => {
  assert.deepEqual(parseKeepIds(" i-0000000A, i-0000000a,vol-0000000a,i-0123456789abcdef0,<script>,"), ["i-0000000a", "i-0123456789abcdef0"]);
  assert.deepEqual(parseKeepIds(null), []);
  assert.equal(parseKeepIds(Array.from({ length: 30 }, (_, index) => "i-" + String(index).padStart(8, "0")).join(",")).length, 25);
  assert.equal(replyUrl("https://grid.example.com/apps/ec2#view=costs", ["i-0000000a", "i-0000000b"]), "https://grid.example.com/apps/ec2#view=shutdown&respond=i-0000000a,i-0000000b");
  assert.equal(replyUrl("https://grid.example.com/apps/ec2", ["i-0000000a"], "stop"), "https://grid.example.com/apps/ec2#view=shutdown&respond=i-0000000a&choice=stop");
  assert.equal(replyUrl("https://grid.example.com/apps/ec2", ["i-0000000a"], "delete"), "https://grid.example.com/apps/ec2#view=shutdown&respond=i-0000000a");
  assert.equal(replyUrl("", ["i-0000000a"]), null);
  assert.equal(replyUrl("https://grid.example.com/apps/ec2", []), null);
});

test("owner status tracks notices and answers", () => {
  assert.equal(ownerStatus(instance("i-0000000a")), "not-notified");
  assert.equal(ownerStatus(instance("i-0000000a", { notice: { at: "2026-12-18T09:00:00Z" } })), "awaiting");
  assert.equal(ownerStatus(instance("i-0000000a", { notice: {}, ownerReply: { decision: "stop" } })), "confirmed");
  assert.equal(ownerStatus(instance("i-0000000a", { priority: "essential", ownerReply: { decision: "keep" } })), "kept");
  assert.equal(ownerStatus(instance("i-0000000a", { ownerReply: { decision: "keep" } })), "not-notified", "marked Non-essential again after a keep: back to asking");
  assert.equal(ownerStatus(instance("i-0000000a", { priority: "essential", ownerReply: { decision: "stop" } })), "not-notified");
});

test("only the owner email or an editor may answer for a linked instance", () => {
  const resources = [
    instance("i-0000000a", { ownerEmail: "jane@example.com" }),
    instance("i-0000000b", { ownerEmail: "omar@example.com" }),
    instance("i-0000000c"),
    instance("i-0000000d", { ownerEmail: "jane@example.com", priority: "essential", ownerReply: { decision: "keep", by: "jane@example.com", at: "2026-12-18T10:00:00.000Z" } }),
    instance("i-0000000e", { ownerEmail: "jane@example.com", priority: "essential" }),
    instance("i-00000010", { ownerEmail: "jane@example.com", ownerReply: { decision: "stop", by: "jane@example.com" } }),
    { ...instance("vol-0000000f"), type: "ebs-volume" },
  ];
  const ids = ["i-0000000a", "i-0000000b", "i-0000000c", "i-0000000d", "i-0000000e", "i-00000009", "i-00000010"];
  const owner = replyChoices(resources, ids, { viewerEmail: "Jane@Example.com", canEdit: false });
  assert.deepEqual(owner.map((choice) => choice.status), ["eligible", "not-owner", "not-owner", "kept", "not-planned", "missing", "eligible"]);
  assert.deepEqual(owner.map((choice) => choice.decision), [null, null, null, null, null, null, "stop"], "an earlier OK to stop is preselected");
  assert.match(owner[1].note, /omar@example\.com/);
  assert.match(owner[2].note, /No owner email/);
  assert.match(owner[3].note, /by jane@example\.com/);
  assert.deepEqual(replyChoices(resources, ["i-0000000a", "i-00000010"], { viewerEmail: "jane@example.com", choice: "keep" }).map((choice) => choice.decision), ["keep", "keep"], "the link's choice is preselected");
  const editor = replyChoices(resources, ids, { viewerEmail: null, canEdit: true });
  assert.deepEqual(editor.map((choice) => choice.status), ["eligible", "eligible", "eligible", "kept", "not-planned", "missing", "eligible"]);
  assert.deepEqual(replyChoices(resources, ["i-0000000a"], { viewerEmail: "", canEdit: false }).map((choice) => choice.status), ["not-owner"]);
  assert.deepEqual(keptOnlineRows([...resources, instance("i-00000011", { ownerReply: { decision: "keep", at: "2026-12-19T00:00:00.000Z" } })]).map((row) => row.resourceId), ["i-0000000d"],
    "an instance marked Non-essential again is back in the plan, not in the kept list");
});

test("an override says whether the owner or an editor kept the instance online", () => {
  const kept = (by, extra) => ({ ownerEmail: "jane@example.com", ownerReply: { decision: "keep", by, at: "2026-12-18T10:00:00Z", ...extra } });
  assert.deepEqual(overrideBy(kept("Jane@Example.com", { reason: "Demo on Dec 28" })), { by: "Jane@Example.com", role: "owner", at: "2026-12-18T10:00:00Z", reason: "Demo on Dec 28" });
  assert.equal(overrideBy(kept("lead@example.com")).role, "editor");
  assert.equal(overrideBy(kept("lead@example.com")).reason, "");
  assert.equal(overrideBy({ ownerReply: { decision: "keep", by: "jane@example.com" } }).role, "editor", "without an owner email on record the answer counts as an editor's");
  assert.equal(overrideBy({ ownerEmail: "jane@example.com", ownerReply: { decision: "keep" } }).role, "unknown");
  assert.equal(overrideBy({}).by, null);
});

test("find instances searches beyond the plan and distinguishes mine from unclassified", () => {
  const { shutdownCandidates } = shutdownView.lib;
  const email = "owner@example.com";
  const rows = [
    instance("i-00000001", { name: "Example worker", ownerEmail: email, priority: "essential" }),
    instance("i-00000002", { ownerEmail: email }),
    instance("i-00000003", { priority: null, owner: "Test team" }),
    instance("i-00000004", { priority: null, state: "stopped" }),
    instance("i-00000005", { priority: null, ownerReply: { decision: "keep" } }),
    instance("i-00000006", { state: "terminated" }),
    instance("vol-00000007", { type: "ebs-volume", priority: null }),
  ];
  const find = (text, scope = "all", viewer = email) => shutdownCandidates(rows, text, scope, viewer, { dev: "Primary" });
  assert.deepEqual(find(""), []);
  assert.deepEqual(find(" WORKER "), [rows[0]]);
  assert.deepEqual(find("00000003"), [rows[2]]);
  assert.deepEqual(find("team"), [rows[2]]);
  assert.equal(find("primary").length, 5);
  assert.deepEqual(find("", "mine", email.toUpperCase()), [rows[0], rows[1]]);
  assert.deepEqual(find("", "mine", null), []);
  assert.deepEqual(find("", "unclassified"), [rows[2]]);
  assert.deepEqual(find("worker", "unclassified"), []);
});

test("quick tagging respects the account, priority, instance state and keep-online response", () => {
  const { shutdownEligibility } = shutdownView.lib;
  const row = instance("i-00000001", { priority: null });
  assert.equal(shutdownEligibility(row, true), null);
  assert.equal(shutdownEligibility({ ...row, priority: "essential" }, true), null);
  assert.equal(shutdownEligibility(row, false), "Read-only");
  assert.equal(shutdownEligibility({ ...row, priority: "critical" }, true), "Critical · review details");
  assert.equal(shutdownEligibility({ ...row, priority: "non-essential" }, true), "In plan");
  assert.equal(shutdownEligibility({ ...row, state: "stopped" }, true), "Not running");
  assert.equal(shutdownEligibility({ ...row, priority: "essential", ownerReply: { decision: "keep" } }, true), "Keep online requested");
});

test("undo restores only confirmed priorities with the exact post-save revision", () => {
  const { shutdownUndo } = shutdownView.lib;
  const changes = [null, "essential", null, "essential"].map((previous, index) => ({
    previous, row: instance("i-0000000" + index, { priorityRevision: "newer-scan" }),
  }));
  const undo = shutdownUndo(changes, [
    { priority: { revision: "first" } }, { error: "Denied" }, {}, { priority: { revision: "last" } },
  ]);
  assert.deepEqual(undo.map(({ row, priority }) => [row.resourceId, priority, row.priorityRevision]), [
    ["i-00000000", null, "first"], ["i-00000003", "essential", "last"],
  ]);
  assert.equal(changes[0].row.priorityRevision, "newer-scan");
});

test("read-only search shows the owner’s protected instances without offering a tag action", () => {
  const { shutdownCandidates, shutdownEligibility } = shutdownView.lib;
  const row = instance("i-0000000a", {
    name: "example-testing", priority: "essential", ownerEmail: "owner@example.org", ownerReply: { decision: "keep" },
  });
  assert.deepEqual(shutdownCandidates([row], "testing", "mine", "owner@example.org", {}), [row]);
  assert.equal(shutdownEligibility(row, false), "Keep online requested");
});

test("shutdown review configuration preserves formatting and restricts space links and placeholders", () => {
  const parse = (value) => ec2ShutdownConfiguration({ EC2_SHUTDOWN_REVIEW_TEXT: value }).reviewText;
  const message = "**{heading}**\n\n{resources}\n\n[Join](https://eurl.io/#example)";
  assert.equal(parse("  " + message + "  "), message);
  assert.equal(parse(""), null);
  for (const invalid of ["{resources}{resources}", "{heading}{heading}{resources}", "{resources}{heading}",
    "[Join](https://example.org/)", "<@all>", "x".repeat(601)]) {
    assert.throws(() => parse(invalid), /EC2_SHUTDOWN_REVIEW_TEXT/);
  }
});

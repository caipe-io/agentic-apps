import assert from "node:assert/strict";
import test from "node:test";
import { buildEc2AnomalyRequest } from "../anomalies.mjs";
import { investigationsView } from "./investigations.mjs";

// Rebuild every lib function from its source, as the browser does, so the tests also prove self-containment.
const lib = Object.fromEntries(Object.entries(investigationsView.lib).map(([name, fn]) => [name, new Function("return " + fn.toString())()]));

const NOW = Date.parse("2026-12-16T12:00:00Z");
const DAY = 86_400_000;
const thresholds = { minMonthlyUsd: 500, stoppedAgeDays: 60, requiredTags: ["Owner", "Environment"] };
const tags = (...keys) => keys.map((key) => ({ key, value: "x" }));
function instance(id, extra = {}) {
  const resourceId = "i-" + id.padStart(17, "0");
  return { key: "111122223333:us-east-2:" + resourceId, type: "ec2-instance", resourceId, name: "web-" + id, accountId: "111122223333", profile: "dev", region: "us-east-2",
    tags: tags("Owner", "Environment"), state: "running", instanceType: "m5.large", monthly: 70, launchTime: new Date(NOW - 10 * DAY).toISOString(), findings: [], usage: null, ...extra };
}

test("view follows the contract shape", () => {
  assert.equal(investigationsView.id, "investigations");
  assert.equal(investigationsView.label, "Investigations");
  assert.equal(typeof investigationsView.init, "function");
  assert.doesNotThrow(() => new Function("return " + investigationsView.init.toString())());
  assert.equal(typeof new Function("return " + investigationsView.init.toString())(), "function");
});

test("every markup id is namespaced and every referenced id exists", () => {
  const ids = [...investigationsView.markup.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(ids.length > 10);
  for (const id of ids) assert.match(id, /^investigations-/);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const match of investigationsView.markup.matchAll(/\b(?:aria-labelledby|aria-describedby|aria-controls|for)="([^"]+)"/g)) {
    for (const ref of match[1].split(/\s+/)) assert.ok(ids.includes(ref), ref + " is defined");
  }
  const source = investigationsView.init.toString();
  for (const match of source.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.includes(match[1]), match[1] + " used by init exists in markup");
});

test("every CSS selector is scoped to the view panel", () => {
  const css = investigationsView.styles.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /@/, "no at-rules, so every block is a plain rule");
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((match) => match[1].split(",")).map((selector) => selector.trim()).filter(Boolean);
  assert.ok(selectors.length > 20);
  for (const selector of selectors) assert.ok(selector.startsWith("#view-investigations"), selector);
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b|rgb\(/i, "colors come from page variables");
});

test("agent output is never written as HTML", () => {
  assert.doesNotMatch(investigationsView.init.toString(), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test("thresholds use the server's bounds and dedupe tags", () => {
  assert.deepEqual(lib.parseInvestigationThresholds({ minMonthlyUsd: "500", stoppedAgeDays: "60", requiredTags: " Owner, Environment ,Owner,," }),
    { ok: true, thresholds: { minMonthlyUsd: 500, stoppedAgeDays: 60, requiredTags: ["Owner", "Environment"] } });
  assert.equal(lib.parseInvestigationThresholds({ minMonthlyUsd: "", stoppedAgeDays: "60" }).field, "minMonthlyUsd");
  assert.equal(lib.parseInvestigationThresholds({ minMonthlyUsd: "2000000", stoppedAgeDays: "60" }).field, "minMonthlyUsd");
  assert.equal(lib.parseInvestigationThresholds({ minMonthlyUsd: "0", stoppedAgeDays: "1.5" }).field, "stoppedAgeDays");
  assert.equal(lib.parseInvestigationThresholds({ minMonthlyUsd: "0", stoppedAgeDays: "0" }).field, "stoppedAgeDays");
  assert.equal(lib.parseInvestigationThresholds({ minMonthlyUsd: "0", stoppedAgeDays: "5", requiredTags: Array.from({ length: 17 }, (_, i) => "k" + i).join(",") }).field, "requiredTags");
  assert.deepEqual(lib.parseInvestigationThresholds({ minMonthlyUsd: "0", stoppedAgeDays: "5", requiredTags: "" }).thresholds.requiredTags, []);
});

test("candidates match the anomaly rules and skip other resource types", () => {
  const resources = [
    instance("1", { monthly: 900 }),
    instance("2", { tags: [] }),
    instance("3", { tags: tags("Owner") }),
    instance("4", { state: "stopped", monthly: 0, launchTime: new Date(NOW - 90 * DAY).toISOString() }),
    instance("5", { state: "stopped", monthly: 0, launchTime: null }),
    instance("6", { monthly: null }),
    instance("7", { tags: tags("Owner"), tagCount: 3 }),
    instance("8"),
    { ...instance("9", { tags: [] }), type: "ebs-volume", resourceId: "vol-1" },
    instance("a", { state: "terminated", tags: [] }),
    instance("b", { tags: [], findings: [{ kind: "idle", title: "Idle running instance" }], usage: { days: 14, avgCpu: 1.2, peakCpu: 4, maxDailyAvg: 2 } }),
  ];
  const view = lib.selectInvestigationCandidates(resources, thresholds, { now: NOW });
  const byId = Object.fromEntries(view.candidates.map((candidate) => [candidate.instanceId.slice(-1), candidate]));
  assert.deepEqual(Object.keys(byId).sort(), ["1", "2", "3", "4", "b"]);
  assert.deepEqual(byId["1"].rules, ["high_reference_cost"]);
  assert.deepEqual(byId["2"].rules, ["untagged"]);
  assert.deepEqual(byId["3"].rules, ["missing_required_tags"]);
  assert.deepEqual(byId["3"].missingTags, ["Environment"]);
  assert.deepEqual(byId["4"].rules, ["aged_stopped"]);
  assert.equal(byId["4"].launchAgeDays, 90);
  assert.deepEqual(byId.b.waste, [{ kind: "idle", title: "Idle running instance" }]);
  assert.deepEqual(byId.b.usage, { days: 14, avgCpu: 1.2, peakCpu: 4 });
  assert.equal(view.candidates[0].instanceId.slice(-1), "1", "highest reference cost first");
  assert.deepEqual(view.coverage, { instances: 9, unknownPrices: 1, unknownLaunchAge: 1, incompleteTags: 1 });
  assert.deepEqual(view.counts, { high_reference_cost: 1, aged_stopped: 1, untagged: 2, missing_required_tags: 1 });
  const filtered = lib.selectInvestigationCandidates(resources, thresholds, { now: NOW, rule: "untagged" });
  assert.equal(filtered.candidates.length, 2);
  assert.equal(filtered.total, 5);
  assert.deepEqual(lib.selectInvestigationCandidates(null, thresholds, { now: NOW }).candidates, []);
});

test("signal descriptions state snapshot facts, not conclusions", () => {
  const [candidate] = lib.selectInvestigationCandidates([instance("1", { monthly: 1234.4, tags: tags("Owner"), usage: { days: 14, avgCpu: 3, peakCpu: null } })], thresholds, { now: NOW }).candidates;
  const notes = lib.describeInvestigationSignal(candidate, thresholds);
  assert.equal(notes.length, 3);
  assert.match(notes[0], /\$1,234\/month meets the \$500 review threshold\. This is not measured billed spend\./);
  assert.match(notes[1], /Missing required tags: Environment\./);
  assert.equal(notes[2], "Scan CPU: average 3% over 14 days.");
});

test("selection groups by account region and enforces one to five instances", () => {
  const resources = [instance("1", { tags: [] }), instance("2", { tags: [] }), instance("3", { tags: [], region: "us-west-2", key: "111122223333:us-west-2:i-00000000000000003" }), instance("4", { tags: [] }), instance("5", { tags: [] }), instance("6", { tags: [] })];
  const { candidates } = lib.selectInvestigationCandidates(resources, thresholds, { now: NOW });
  assert.match(lib.groupInvestigationScopes(candidates, [], 5).error, /at least one/);
  assert.match(lib.groupInvestigationScopes(candidates, candidates.map((candidate) => candidate.key), 5).error, /at most 5/);
  const grouped = lib.groupInvestigationScopes(candidates, [candidates[0].key, candidates[2].key, "unknown"], 5);
  assert.equal(grouped.total, 2);
  const keys = new Set([candidates[0].key, candidates[2].key]);
  const regions = candidates.filter((candidate) => keys.has(candidate.key)).map((candidate) => candidate.region);
  assert.equal(grouped.scopes.length, new Set(regions).size);
  for (const scope of grouped.scopes) {
    assert.equal(scope.id, scope.profile + ":" + scope.region);
    for (const item of scope.candidates) assert.deepEqual(Object.keys(item), ["instanceId", "rules"]);
  }
  const pick = [...candidates.filter((candidate) => candidate.region === "us-west-2"), ...candidates.filter((candidate) => candidate.region === "us-east-2").slice(0, 4)];
  const west = lib.groupInvestigationScopes(candidates, pick.map((candidate) => candidate.key), 5);
  assert.equal(west.scopes.reduce((sum, scope) => sum + scope.candidates.length, 0), 5);
  assert.deepEqual(west.scopes.map((scope) => scope.id).sort(), ["dev:us-east-2", "dev:us-west-2"]);
});

test("grouped selection is accepted by the server's request builder", () => {
  const { candidates } = lib.selectInvestigationCandidates([instance("1", { monthly: 900, tags: [] })], thresholds, { now: NOW });
  const { scopes } = lib.groupInvestigationScopes(candidates, [candidates[0].key], 5);
  const plan = buildEc2AnomalyRequest({ kind: "anomalies", thresholds, profile: scopes[0].profile, region: scopes[0].region, candidates: scopes[0].candidates }, { profile: "dev", accountId: "111122223333", region: "us-east-2" });
  assert.deepEqual(plan.instanceIds, [candidates[0].instanceId]);
});

function validReply(plan, overrides = {}) {
  const day = (offset) => new Date(Date.parse(plan.range.startDate + "T00:00:00Z") + offset * DAY).toISOString().slice(0, 10);
  return {
    status: "complete", source: "mcp-aws", requestId: plan.requestId, profile: plan.scope.profile, region: plan.scope.region, accountId: "111122223333",
    startDate: plan.range.startDate, endExclusive: plan.range.endExclusive, summary: "<img src=x onerror=alert(1)> Reviewed one instance.", warnings: ["CPU only."],
    findings: [{ instanceId: plan.instanceIds[0], observations: ["Running."], hypotheses: ["Batch host?"], nextSteps: ["Check memory."],
      cpuDaily: [{ date: day(1), averagePercent: 12.34, maximumPercent: 40 }, { date: day(0), averagePercent: 10, maximumPercent: 22.26 }] }],
    evidence: [{ tool: "aws_cli_execute", command: "sts get-caller-identity", profile: "dev", region: "us-east-2" }, { tool: "aws_cli_execute", command: plan.command, profile: "dev", region: "us-east-2" },
      { tool: "aws_cli_execute", command: plan.metricCommands[plan.instanceIds[0]], profile: "dev", region: "us-east-2" }],
    ...overrides,
  };
}

test("validated reports are shaped for display with names, CPU summary and resource keys", () => {
  const id = "i-0000000000000000a";
  const plan = buildEc2AnomalyRequest({ kind: "anomalies", thresholds, candidates: [{ instanceId: id, rules: ["untagged"] }] }, { profile: "dev", accountId: "111122223333", region: "us-east-2" });
  const report = lib.validateEc2AnomalyResponse(JSON.stringify(validReply(plan)), plan);
  const shaped = lib.shapeInvestigationReport(report, { ["111122223333:us-east-2:" + id]: "web-a" });
  assert.equal(shaped.summary, "<img src=x onerror=alert(1)> Reviewed one instance.", "text kept verbatim for textContent rendering");
  assert.deepEqual(shaped.window, { start: plan.range.startDate, endExclusive: plan.range.endExclusive });
  const [finding] = shaped.findings;
  assert.equal(finding.key, "111122223333:us-east-2:" + id);
  assert.equal(finding.name, "web-a");
  assert.deepEqual(finding.cpu, { days: 2, average: 11.2, maximum: 40, insufficient: true,
    daily: [{ date: plan.range.startDate, average: 10, maximum: 22.3 }, { date: finding.cpu.daily[1].date, average: 12.3, maximum: 40 }] });
  assert.ok(finding.cpu.daily[0].date < finding.cpu.daily[1].date, "daily CPU sorted by date");
  assert.equal(shaped.evidence.length, 3);
  assert.equal(lib.shapeInvestigationReport({ ...report, findings: [{ ...report.findings[0], cpuDaily: [] }] }, {}).findings[0].name, id, "falls back to the instance ID");
  assert.equal(lib.shapeInvestigationReport({ ...report, findings: [{ ...report.findings[0], cpuDaily: [] }] }).findings[0].cpu.average, null);
});

test("replies outside the requested scope are rejected before display", () => {
  const id = "i-0000000000000000a";
  const plan = buildEc2AnomalyRequest({ kind: "anomalies", thresholds, candidates: [{ instanceId: id, rules: ["untagged"] }] }, { profile: "dev", accountId: "111122223333", region: "us-east-2" });
  assert.throws(() => lib.validateEc2AnomalyResponse(validReply(plan, { accountId: "999999999999" }), plan), /different AWS account/);
  assert.throws(() => lib.validateEc2AnomalyResponse(validReply(plan, { region: "us-west-2" }), plan), /scope or date window/);
  assert.throws(() => lib.validateEc2AnomalyResponse(validReply(plan, { status: "unavailable", summary: "No access." }), plan), /No access\./);
  assert.throws(() => lib.validateEc2AnomalyResponse("not json", plan), /did not return a JSON/);
});

test("run summary reports progress, completion, errors and cancel", () => {
  assert.equal(lib.investigationRunSummary({ running: true, requested: 3, completedScopes: 1, totalScopes: 2 }), "Investigating 3 instance(s): 1 of 2 account regions done.");
  assert.equal(lib.investigationRunSummary({ reviewed: 2, requested: 3, completedScopes: 2, totalScopes: 2, errors: 1, mock: true }),
    "Mock investigation · Agent reviewed 2 of 3 requested instance(s) across 2 account region(s). 1 account region(s) returned no validated report.");
  assert.match(lib.investigationRunSummary({ canceled: true, completedScopes: 0, totalScopes: 2 }), /^Investigation canceled after 0 of 2/);
  assert.match(lib.investigationRunSummary(), /Agent reviewed 0 of 0/);
});

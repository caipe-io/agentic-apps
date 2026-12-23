import assert from "node:assert/strict";
import test from "node:test";
import { DASHBOARD_VIEWS, serializeViews } from "../command-center.mjs";
import { ownerExclusion } from "../labels.mjs";
import { shutdownDropTarget, shutdownStage, sortWorkspaceRows, workspaceChanges, workspaceRows, workspaceStateGroups, workspaceStatus, workspaceTeams } from "./workspace.mjs";

const ownerEmail = "owner@example.org";
const primary = { profile: "primary", type: "ec2-instance", ownerEmail, state: "running", priority: "critical" };
const secondary = { ...primary, profile: "secondary", priority: "non-essential", ownerEmail: "second@example.org" };
const volume = { profile: "primary", type: "ebs-volume", ownerEmail };
const unknown = { ...primary, priority: null, ownerEmail: null };
const resources = [primary, secondary, volume, unknown];

test("My Resources matches a signed-in address exactly and never falls back to the fleet", () => {
  for (const viewer of [undefined, "", "other@example.org", "owner"]) {
    assert.deepEqual(workspaceRows(resources, { scope: "mine", viewer }), []);
  }
  assert.deepEqual(workspaceRows(resources, { scope: "mine", viewer: " OWNER@example.org " }), [primary, volume]);
});

test("priority slices are instance-only and compose with search and account filters", () => {
  assert.deepEqual(workspaceRows(resources, { scope: "critical" }), [primary]);
  assert.deepEqual(workspaceRows(resources, { scope: "non-essential" }), [secondary]);
  assert.deepEqual(workspaceRows(resources, { scope: "unclassified" }), [unknown]);
  assert.deepEqual(workspaceRows(resources, { scope: "missing" }), [unknown]);
  assert.deepEqual(workspaceRows(resources, { scope: "all", account: "primary", priority: "other", query: "OWNER" }), [volume]);
  assert.deepEqual(workspaceRows(resources, { scope: "critical", query: "second" }), []);
});

test("priority counts include alternatives within the chosen state and account", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const workspace = views.find((view) => view.id === "workspace").lib;
  const stopped = { ...primary, state: "stopped" };
  const essential = { ...primary, priority: "essential" };
  const inventory = [...resources, stopped, essential];
  const counts = new Map();
  const matches = workspace.workspaceRows(inventory, {
    scope: "all", account: "primary", priority: "critical", state: "running",
  }, counts);
  assert.deepEqual(Object.fromEntries(counts), { "": 3, critical: 1, essential: 1, unclassified: 1 });
  assert.deepEqual(workspace.workspaceStateGroups(matches), { "": [primary, stopped], running: [primary], stopped: [stopped] });
  counts.clear();
  assert.deepEqual(workspace.workspaceRows(inventory, { scope: "all", priority: "essential" }, counts), [essential]);
  assert.equal(counts.get(""), inventory.length);
  assert.equal(counts.get("other"), 1);
  assert.equal(counts.get("non-essential"), 1);
});

test("lifecycle and priority counts respect other filters while showing alternatives", () => {
  const { lib } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace");
  const match = { ...primary, lifecycle: "delete" };
  const stopped = { ...match, state: "stopped" };
  const recheck = { ...primary, lifecycle: "recheck-6m" };
  const inventory = [match, stopped, recheck, primary, { ...secondary, lifecycle: "delete" }, volume];
  const priorities = new Map(), lifecycles = new Map();
  const rows = lib.workspaceRows(inventory, {
    scope: "all", priority: "critical", lifecycle: "delete", state: "running",
  }, priorities, lifecycles);
  assert.deepEqual(Object.fromEntries(priorities), { "": 2, critical: 1, "non-essential": 1 });
  assert.deepEqual(Object.fromEntries(lifecycles), { "": 3, delete: 1, "recheck-6m": 1, none: 1 });
  assert.deepEqual(lib.workspaceStateGroups(rows), { "": [match, stopped], running: [match], stopped: [stopped] });
  assert.deepEqual(lib.workspaceRows(inventory, { lifecycle: "none" }), [primary, volume]);
  assert.deepEqual(lib.workspaceRows(inventory, { lifecycle: "recheck-6m", scope: "mine", viewer: ownerEmail }), [recheck]);
});

test("board lifecycle counts and matches exclude ineligible and hidden instances", () => {
  const match = { ...secondary, lifecycle: "check-owner" };
  const counts = new Map();
  const rows = workspaceRows([match, secondary, { ...match, key: "hidden" }, { ...match, ownerReply: { decision: "keep" } },
    { ...primary, lifecycle: "check-owner" }, volume], {
    board: true, lifecycle: "check-owner", excludeKeys: new Set(["hidden"]),
  }, null, counts);
  assert.deepEqual(rows, [match]);
  assert.deepEqual(Object.fromEntries(counts), { "": 2, "check-owner": 1, none: 1 });
});

test("lifecycle sort follows label order, breaks ties by name and keeps unlabeled rows last", () => {
  const { lib } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace");
  const check = { ...secondary, lifecycle: "check-owner" };
  const first = { ...volume, lifecycle: "delete", name: "example-2" };
  const second = { ...primary, lifecycle: "delete", name: "example-10" };
  const recheck = { ...secondary, lifecycle: "recheck-6m" };
  const input = Object.freeze([unknown, second, recheck, first, check]);
  assert.deepEqual(lib.sortWorkspaceRows(input, "lifecycle", "asc"), [check, first, second, recheck, unknown]);
  assert.deepEqual(lib.sortWorkspaceRows(input, "lifecycle", "desc"), [recheck, first, second, check, unknown]);
});

test("priority sorting ranks instances by importance, breaks ties by name and keeps missing values last", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const workspace = views.find((view) => view.id === "workspace").lib;
  const essential = { ...primary, priority: "essential" };
  const first = { ...primary, name: "example-2" };
  const second = { ...primary, name: "example-10" };
  const other = { ...volume, priority: "critical" };
  const rows = Object.freeze([unknown, secondary, second, other, essential, first]);
  assert.deepEqual(workspace.sortWorkspaceRows(rows, "priority", "desc"), [first, second, essential, secondary, unknown, other]);
  assert.deepEqual(workspace.sortWorkspaceRows(rows, "priority", "asc"), [secondary, essential, first, second, unknown, other]);
});

test("Missing email counts only exact instance states after other filters, before pagination", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const workspace = views.find((view) => view.id === "workspace").lib;
  const running = Array.from({ length: 61 }, (_, i) => ({ ...unknown, name: "example-" + i }));
  const stopped = { ...unknown, state: "stopped", name: "example-worker" };
  const other = [
    { ...stopped, state: "stopping" },
    { ...volume, ownerEmail: null, name: "example-data" },
    { type: "elastic-ip", name: "example-address" },
  ];
  const matches = workspace.workspaceRows([...running, stopped, ...other, { ...stopped, ownerEmail },
    { ...stopped, name: "other" }, { ...stopped, key: "hidden" }], {
    scope: "missing", query: "example", excludeKeys: new Set(["hidden"]),
  });
  assert.deepEqual(workspace.workspaceStateGroups(matches), {
    "": [...running, stopped, ...other], running, stopped: [stopped],
  });
});

test("board state counts include only eligible cards and keep transitions in All", () => {
  const stopped = { ...secondary, state: "stopped" };
  const pending = { ...secondary, state: "pending" };
  const kept = { ...secondary, ownerReply: { decision: "keep" } };
  const cards = workspaceRows([...resources, stopped, pending, kept], { board: true });
  assert.deepEqual(workspaceStateGroups(cards), {
    "": [secondary, stopped, pending], running: [secondary], stopped: [stopped],
  });
});

test("workspace sorting uses displayed names, email and team, keeping blanks last either way", () => {
  const first = { ...primary, name: "Worker 2", ownerEmail: "B@example.org", tags: [{ key: "team", value: "  alpha " }] };
  const second = { ...secondary, name: "worker 10", ownerEmail: "a@example.org", tags: [{ key: "Team", value: "Beta" }] };
  const unnamed = { ...volume, resourceId: "volume-1", ownerEmail: null };
  const input = Object.freeze([unnamed, second, first]);
  assert.deepEqual(sortWorkspaceRows(input, "name", "asc"), [unnamed, first, second]);
  assert.deepEqual(sortWorkspaceRows(input, "name", "desc"), [second, first, unnamed]);
  assert.deepEqual(sortWorkspaceRows(input, "email", "asc"), [second, first, unnamed]);
  assert.deepEqual(sortWorkspaceRows(input, "email", "desc"), [first, second, unnamed]);
  assert.deepEqual(sortWorkspaceRows(input, "team", "asc"), [first, second, unnamed]);
  assert.deepEqual(sortWorkspaceRows(input, "team", "desc"), [second, first, unnamed]);
  assert.equal(sortWorkspaceRows(input, "", ""), input);
});

test("state sorting groups before pagination and keeps other states and types last", () => {
  const stopped = { ...secondary, state: "stopped" };
  const pending = { ...secondary, state: "pending" };
  const running = Array.from({ length: 61 }, (_, i) => ({ ...primary, name: "example-" + i }));
  const matches = [volume, pending, ...running, stopped];
  assert.deepEqual(sortWorkspaceRows(matches, "state", "desc"), [stopped, ...running, volume, pending]);
  assert.deepEqual(sortWorkspaceRows(matches, "state", "asc"), [...running, stopped, volume, pending]);
});

test("serialized last active uses running observations and stop times, never launch or missing times", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const workspace = views.find((view) => view.id === "workspace").lib;
  const running = { ...primary, retrievedAt: "2026-01-12T11:00:00Z", launchTime: "2024-01-01T00:00:00Z" };
  const stopped = { ...running, state: "stopped", stoppedAt: "2026-01-12T11:30:00+02:00" };
  const missing = [{ ...stopped, stoppedAt: "invalid" }, { ...running, state: "stopping" }, volume, primary];
  const input = [...missing, stopped, running];
  assert.deepEqual(workspace.sortWorkspaceRows(input, "last-active", "desc"), [running, stopped, ...missing]);
  assert.deepEqual(workspace.sortWorkspaceRows(input, "last-active", "asc"), [stopped, running, ...missing]);
});

test("bulk classification skips protected instances, read-only resources, non-instances and unchanged rows", () => {
  const kept = { ...primary, priority: "essential", ownerReply: { decision: "keep" } };
  const locked = { ...unknown, profile: "secondary" };
  assert.deepEqual(workspaceChanges([...resources, kept, locked], "non-essential", (r) => r.profile === "primary"),
    [{ row: unknown, priority: "non-essential" }]);
  assert.equal(workspaceStatus(kept), "Keep online requested");
  assert.equal(workspaceStatus(secondary), "To notify");
  assert.equal(workspaceStatus({ ...secondary, notice: {} }), "Awaiting reply");
  assert.equal(workspaceStatus({ ...secondary, ownerReply: { decision: "stop" } }), "OK to stop");
  assert.equal(workspaceStatus({ ...secondary, state: "stopped" }), "stopped");
});

test("shutdown stages follow recorded notice, owner reply and EC2 state", () => {
  const notified = { ...secondary, notice: { at: "2026-12-19T00:00:00Z" } };
  const confirmed = { ...notified, ownerReply: { decision: "stop" } };
  assert.equal(shutdownStage(secondary), "tagged");
  assert.equal(shutdownStage(notified), "notified");
  assert.equal(shutdownStage(confirmed), "confirmed");
  assert.equal(shutdownStage({ ...confirmed, state: "stopping" }), "confirmed");
  assert.equal(shutdownStage({ ...confirmed, state: "stopped" }), "stopped");
  assert.equal(shutdownStage({ ...notified, ownerReply: { decision: "keep" } }), null);
  for (const row of [primary, volume, unknown]) assert.equal(shutdownStage(row), null);
});

test("board drops open only the next eligible notice, reply or stop review", () => {
  const permissions = { canReviewNotice: true, canReviewReply: true, canStop: true };
  const notified = { ...secondary, notice: { at: "2026-01-01T00:00:00Z" } };
  assert.equal(shutdownDropTarget(notified, permissions), "confirmed");
  assert.equal(shutdownDropTarget(notified, { ...permissions, canReviewReply: false }), null);
  assert.equal(shutdownDropTarget({ ...notified, ownerReply: { decision: "stop" } }, permissions), "stopped");
  const approved = { ...secondary, ownerReply: { decision: "stop" } };
  assert.equal(shutdownDropTarget(secondary, permissions), "notified");
  assert.equal(shutdownDropTarget(approved, permissions), "stopped");
  assert.equal(shutdownDropTarget(secondary, { ...permissions, canReviewNotice: false }), null);
  assert.equal(shutdownDropTarget(approved, { ...permissions, canStop: false }), null);
  for (const row of [
    { ...notified, state: "pending" },
    { ...secondary, ownerEmail: null },
    { ...secondary, ownerExclusion: "EKS node" },
    { ...secondary, ownerReply: { decision: "keep" } },
    { ...approved, state: "stopping" },
    { ...approved, state: "stopped" },
    primary,
    volume,
  ]) assert.equal(shutdownDropTarget(row, permissions), null);
});

test("Team tag filters match exact normalized values and combine with workspace search", () => {
  const platform = { ...primary, name: "gateway", tags: [{ key: "Team", value: "Platform" }] };
  const platformVolume = { ...volume, name: "data", tags: [{ key: "team", value: " platform " }] };
  const application = { ...secondary, name: "runner", tags: [{ key: "TEAM", value: "Application Engineering" }] };
  const blank = { ...unknown, tags: [{ key: "Team", value: "  " }, { key: "Owner", value: "Platform" }] };
  const rows = [platform, platformVolume, application, blank];
  assert.deepEqual(workspaceTeams(rows), [
    { key: "application engineering", name: "Application Engineering", count: 1 },
    { key: "platform", name: "Platform", count: 2 },
  ]);
  assert.deepEqual(workspaceRows(rows, { scope: "teams" }), [platform, platformVolume, application]);
  assert.deepEqual(workspaceRows(rows, { scope: "mine", viewer: ownerEmail, team: "PLATFORM", query: "platform data" }), [platformVolume]);
  assert.deepEqual(workspaceRows(rows, { scope: "all", query: "application engineering" }), [application]);
  assert.deepEqual(workspaceRows(rows, { scope: "all", team: "plat" }), []);
  assert.deepEqual(workspaceRows(rows, { scope: "critical", team: "platform", account: "secondary" }), []);
});

test("team suggestions rank matching owners and accounts without copying other resources' email", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const { teamSuggestions, matchTeams } = views.find((view) => view.id === "workspace").lib;
  const target = { ...primary, key: "target" };
  const tagged = (row, value) => ({ ...row, tags: [{ key: "team", value }] });
  const rows = [
    tagged(secondary, "Outside"), tagged(secondary, "Outside"),
    tagged({ ...primary, ownerEmail: null }, "Local"),
    tagged({ ...secondary, ownerEmail: ownerEmail.toUpperCase() }, "Shared Group"),
    tagged(target, "Current"), tagged(secondary, "  example  GROUP "), tagged(secondary, "invalid*"),
  ];
  const suggestions = teamSuggestions(rows, [{ team: "Example Group", ownerEmail: "shortcut@example.org" }], target);
  assert.deepEqual(suggestions.map(({ name }) => name), ["Shared Group", "Example Group", "Current", "Local", "Outside"]);
  assert.equal(suggestions[0].ownerEmail, undefined);
  assert.equal(suggestions[1].count, 1);
  assert.equal(suggestions[2].sameOwner, false);
  assert.deepEqual(matchTeams(suggestions, "sHOrTcUt"), [suggestions[1]]);
  assert.deepEqual(matchTeams(suggestions, "Group"), suggestions.slice(0, 2));
  assert.deepEqual(matchTeams(suggestions, "  EXAMPLE  group "), [suggestions[1]]);
  assert.deepEqual(matchTeams(suggestions, "new team"), []);
  assert.equal(teamSuggestions([tagged(unknown, "Example")], [], unknown)[0].sameOwner, false);
});

test("team search puts exact matches and prefixes ahead of higher ranked substrings", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const { matchTeams } = views.find((view) => view.id === "workspace").lib;
  const items = ["shared example", "example one", "example"].map((key) => ({ key }));
  assert.deepEqual(matchTeams(items, "example"), [items[2], items[1], items[0]]);
  assert.deepEqual(matchTeams(items, ""), items);
});

test("EKS nodes stay in inventory without appearing in personal or missing-email queues", () => {
  const node = { ...secondary, ownerExclusion: "EKS node", ownerEmail };
  assert.deepEqual(workspaceRows([node, primary], { scope: "mine", viewer: ownerEmail }), [primary]);
  assert.deepEqual(workspaceRows([{ ...node, ownerEmail: null }, unknown], { scope: "missing" }), [unknown]);
  assert.deepEqual(workspaceRows([node], { scope: "all" }), [node]);
  assert.equal(workspaceStatus(node), "EKS node");
});

test("the serialized EKS filter uses cluster membership, independent of instance names and other owner exclusions", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const workspace = views.find((view) => view.id === "workspace").lib;
  const instance = { ...secondary, name: "worker.example.test", instanceId: "i-00000001",
    tags: [{ key: "eks:nodegroup-name", value: "workers" }] };
  const node = { ...instance, ownerExclusion: ownerExclusion(instance) };
  const similar = { ...secondary, name: "worker.example.test" };
  const other = { ...secondary, name: "eks-example", ownerExclusion: "Name exclusion" };
  const rows = [node, similar, other, volume];
  assert.deepEqual(workspace.workspaceRows(rows, { scope: "all", excludeEks: true }), [similar, other, volume]);
  assert.deepEqual(workspace.workspaceRows(rows, { scope: "non-essential", excludeEks: true, query: "worker" }), [similar]);
  assert.deepEqual(workspace.workspaceRows(rows, { scope: "all", excludeEks: false }), rows);
});

test("row exclusions use resource keys, compose with patterns and never expand a name into a wildcard", () => {
  const first = { ...primary, name: "example, *?", key: "primary:region:i-00000001" };
  const duplicate = { ...first, key: "secondary:region:i-00000001" };
  const unnamed = { ...volume, key: "primary:region:vol-00000001" };
  const match = { ...primary, name: "example-app", key: "primary:region:i-00000002" };
  const rows = [first, duplicate, unnamed, match];
  const excludeKeys = new Set([first.key, unnamed.key]);
  assert.deepEqual(workspaceRows(rows, { scope: "all", excludeKeys }), [duplicate, match]);
  assert.deepEqual(workspaceRows(rows, { scope: "mine", viewer: ownerEmail, excludeKeys, excludeNames: ["*-app"] }), [duplicate]);
  excludeKeys.delete(first.key);
  assert.deepEqual(workspaceRows(rows, { scope: "all", excludeKeys }), [first, duplicate, match]);
});

test("row filters compose exactly across table, shutdown board and state counts", () => {
  const { lib } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace");
  const match = { ...secondary, tags: [{ key: "Team", value: "Example Services" }] };
  const stopped = { ...match, state: "stopped" };
  const inventory = [match, stopped, secondary, { ...match, priority: "critical" },
    { ...match, ownerEmail: "other-second@example.org" }, { ...match, ownerExclusion: "EKS node" }];
  const filters = { scope: "all", team: "example services", ownerEmail: " SECOND@example.org ", priority: "non-essential" };
  const rows = lib.workspaceRows(inventory, filters);
  assert.deepEqual(rows, [match, stopped]);
  assert.deepEqual(lib.workspaceStateGroups(lib.workspaceRows(inventory, { ...filters, board: true })), { "": rows, running: [match], stopped: [stopped] });
  assert.deepEqual(lib.workspaceRows(inventory, { ...filters, ownerEmail: "second" }), []);
  assert.deepEqual(lib.workspaceRows(inventory, { ...filters, scope: "mine", viewer: ownerEmail }), []);
  assert.deepEqual(lib.workspaceRows(inventory, { ...filters, query: "unrelated" }), []);
});

test("Launch Wizard combines both signals with workspace filters and excludes non-instances", () => {
  const { lib } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace");
  const tagged = { ...primary, wizard: { resourceGroupId: "sample" } };
  const grouped = { ...secondary, wizard: { consoleGroup: "launch-wizard-1" } };
  const both = { ...secondary, wizard: { ...tagged.wizard, ...grouped.wizard } };
  const inventory = [tagged, grouped, both, primary, { ...volume, wizard: tagged.wizard }];
  const filter = (launchWizard, extra) => lib.workspaceRows(inventory, { scope: "all", launchWizard, ...extra });
  assert.deepEqual(filter(""), inventory);
  assert.deepEqual(filter("any"), [tagged, grouped, both]);
  assert.deepEqual(filter("tag"), [tagged, both]);
  assert.deepEqual(filter("security-group"), [grouped, both]);
  assert.deepEqual(filter("any", { account: "primary" }), [tagged]);
});

test("team editing explains disabled actions and respects each account and resource", () => {
  const { lib } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace");
  const profiles = ["primary", "secondary"];
  for (const row of [primary, secondary, volume]) assert.equal(lib.teamEditReason(row, profiles), "");
  assert.match(lib.teamEditReason(secondary, ["primary"]), /secondary/);
  assert.match(lib.teamEditReason(primary, undefined), /off/);
  assert.equal(lib.teamEditReason(primary, profiles, "Read only"), "Read only");
  assert.match(lib.teamEditReason({ ...primary, ownerExclusion: "EKS node" }, profiles), /EKS node/);
  for (const key of ["TEAM", "team", " Team "]) {
    assert.match(lib.teamEditReason({ ...primary, tags: [{ key }] }, profiles), /casing/);
  }
  assert.equal(lib.teamEditReason({ ...primary, tags: [{ key: "Team" }] }, profiles), "");
});

test("notice resolution follows workspace ownership and never guesses from names or duplicate IDs", () => {
  const { noticeTarget } = new Function("return " + serializeViews(DASHBOARD_VIEWS))().find((view) => view.id === "workspace").lib;
  const id = "i-0123456789abcdef0";
  const instance = { ...primary, resourceId: id, state: "stopped" };
  const unrelated = [{ ...secondary, name: id }, { ...volume, resourceId: id }];
  assert.deepEqual(noticeTarget(unrelated, id, ownerEmail), { row: null, scope: "all", ambiguous: false });
  assert.deepEqual(noticeTarget([...unrelated, instance], id, " OWNER@example.org "), { row: instance, scope: "mine", ambiguous: false });
  assert.equal(noticeTarget([instance], id, secondary.ownerEmail).scope, "all");
  assert.equal(noticeTarget([instance], id, "").scope, "all");
  assert.equal(noticeTarget([{ ...instance, ownerExclusion: "EKS node" }], id, ownerEmail).scope, "all");
  assert.deepEqual(noticeTarget([instance, { ...secondary, resourceId: id }], id, ownerEmail), { row: null, scope: "all", ambiguous: true });
});

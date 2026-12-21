import assert from "node:assert/strict";
import test from "node:test";
import { shutdownStage, workspaceChanges, workspaceRows, workspaceStatus, workspaceTeams } from "./workspace.mjs";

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

test("EKS nodes stay in inventory without appearing in personal or missing-email queues", () => {
  const node = { ...secondary, ownerExclusion: "EKS node", ownerEmail };
  assert.deepEqual(workspaceRows([node, primary], { scope: "mine", viewer: ownerEmail }), [primary]);
  assert.deepEqual(workspaceRows([{ ...node, ownerEmail: null }, unknown], { scope: "missing" }), [unknown]);
  assert.deepEqual(workspaceRows([node], { scope: "all" }), [node]);
  assert.equal(workspaceStatus(node), "EKS node");
});

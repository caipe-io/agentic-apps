import assert from "node:assert/strict";
import test from "node:test";
import { workspaceChanges, workspaceRows, workspaceStatus } from "./workspace.mjs";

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

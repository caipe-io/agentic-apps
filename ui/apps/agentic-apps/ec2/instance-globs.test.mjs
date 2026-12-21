import assert from "node:assert/strict";
import test from "node:test";
import { DASHBOARD_VIEWS, serializeViews } from "./command-center.mjs";
import { matchesInstanceName, parseInstanceGlobs } from "./instance-globs.mjs";
import { ec2Configuration } from "./inventory.mjs";
import { ownerExclusion, resourceOwnerEmail } from "./labels.mjs";

test("name globs match whole names case-insensitively with literal regex punctuation", () => {
  const patterns = parseInstanceGlobs(" *-Bastion, example.?, *-bastion, ");
  assert.deepEqual(patterns, ["*-bastion", "example.?"]);
  for (const name of ["primary-bastion", "secondary-BASTION", "example.1"]) assert.ok(matchesInstanceName(name, patterns));
  for (const name of ["primary-bastion-copy", "example01", "example.12", null]) assert.ok(!matchesInstanceName(name, patterns));
  assert.ok(matchesInstanceName("example", ["*a*p*e"]));
  assert.ok(!matchesInstanceName("a".repeat(256), ["*a".repeat(100) + "b"]));
  assert.throws(() => parseInstanceGlobs("x".repeat(257)), /256/);
  assert.throws(() => parseInstanceGlobs(Array.from({ length: 21 }, (_, i) => i).join(",")), /20/);
});

test("serialized workspace excludes matching VMs before selection and keeps volumes", () => {
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  const { workspaceRows, parseInstanceGlobs } = views.find((v) => v.id === "workspace").lib;
  const viewer = "owner@example.org";
  const vm = { name: "primary-bastion", type: "ec2-instance", ownerEmail: viewer };
  const rows = [vm, { ...vm, name: "secondary-bastion" }, { ...vm, name: "primary-app" }, { ...vm, type: "ebs-volume" }];
  for (const scope of ["mine", "all"]) {
    assert.deepEqual(workspaceRows(rows, { scope, viewer, excludeNames: parseInstanceGlobs("*-bastion") }), rows.slice(2));
    assert.deepEqual(workspaceRows(rows, { scope, viewer, excludeNames: [] }), rows);
  }
});

test("deployment patterns suppress ownership and server notice recipients only for matching instances", () => {
  const { ownerExcludeGlobs } = ec2Configuration({ EC2_OWNER_EXCLUDE_GLOBS: "*-bastion" });
  const ownerEmail = "owner@example.org";
  const row = { instanceId: "i-00000001", name: "primary-bastion", tags: [{ key: "MailAlias", value: ownerEmail }] };
  const resolve = (resource, labels) => resourceOwnerEmail(labels, resource, [], [], ["MailAlias"], ownerExcludeGlobs);
  assert.equal(ownerExclusion(row, ownerExcludeGlobs), "Name exclusion");
  assert.equal(resolve(row), null);
  assert.equal(resolve(row, { ownerEmail }), null);
  assert.equal(resolve({ ...row, name: "primary-app" }), ownerEmail);
  assert.equal(resolve({ ...row, instanceId: undefined, volumeId: "vol-00000001" }), ownerEmail);
  assert.equal(ownerExclusion(row, ec2Configuration({}).ownerExcludeGlobs), null);
});

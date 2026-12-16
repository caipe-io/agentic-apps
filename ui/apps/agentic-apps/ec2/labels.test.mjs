import assert from "node:assert/strict";
import test from "node:test";
import { canEditEc2Labels, createEc2LabelStore, parseEc2LabelBatch, recheckDate, StaleLabelError } from "./labels.mjs";

const configuration = { accounts: [{ profile: "primary", accountId: "111111111111" }], regions: ["us-east-1"] };
const base = { profile: "primary", accountId: "111111111111", region: "us-east-1", revision: null };

test("label batches accept instances, volumes and Elastic IPs with owner, lifecycle and priority", () => {
  const [instance, volume, address] = parseEc2LabelBatch({ items: [
    { ...base, resourceId: "i-0123456789abcdef0", owner: " platform-team ", lifecycle: "check-owner", priority: "essential", priorityRevision: null },
    { ...base, resourceId: "vol-0123456789abcdef0", lifecycle: "delete" },
    { ...base, resourceId: "eipalloc-0123456789abcdef0", owner: null },
  ] }, configuration);
  assert.equal(instance.owner, "platform-team");
  assert.equal(instance.priority, "essential");
  assert.equal(volume.lifecycle, "delete");
  assert.equal(address.owner, null);
});

test("label batches reject unknown values, duplicates, other accounts and priority on volumes", () => {
  const item = { ...base, resourceId: "i-0123456789abcdef0", lifecycle: "delete" };
  for (const items of [
    [],
    [{ ...item, lifecycle: "archive" }],
    [item, item],
    [{ ...item, accountId: "222222222222" }],
    [{ ...item, region: "eu-west-1" }],
    [{ ...base, resourceId: "vol-0123456789abcdef0", priority: "critical", priorityRevision: null }],
    [{ ...base, resourceId: "i-0123456789abcdef0" }],
    [{ ...item, owner: "<script>" }],
    [{ ...item, revision: "not-a-revision" }],
    Array.from({ length: 51 }, (_, index) => ({ ...item, resourceId: "i-" + index.toString(16).padStart(17, "0") })),
  ]) assert.throws(() => parseEc2LabelBatch({ items }, configuration));
});

test("recheck labels review six months out", () => {
  assert.equal(recheckDate(Date.parse("2026-12-15T10:00:00Z")), "2027-06-15");
});

test("label store keeps unchanged fields and enforces revisions", async () => {
  const docs = new Map();
  const collection = {
    async insertOne(doc) { if (docs.has(doc._id)) throw Object.assign(new Error("dup"), { code: 11000 }); docs.set(doc._id, { ...doc }); },
    async findOneAndUpdate(filter, update) {
      const doc = docs.get(filter._id);
      if (!doc || doc.revision !== filter.revision) return null;
      Object.assign(doc, update.$set); return { ...doc };
    },
    find(filter) { return (async function* () { for (const id of filter._id.$in) if (docs.has(id)) yield docs.get(id); })(); },
  };
  const store = createEc2LabelStore(collection, "aws", { now: () => Date.parse("2026-12-15T00:00:00Z") });
  const target = { accountId: "111111111111", region: "us-east-1", resourceId: "vol-0123456789abcdef0" };
  const first = await store.save({ target, owner: "data-team", revision: null, subject: "user" });
  assert.equal(first.lifecycle, null);
  const second = await store.save({ target, lifecycle: "recheck-6m", revision: first.revision, subject: "user" });
  assert.deepEqual([second.owner, second.lifecycle, second.reviewAt], ["data-team", "recheck-6m", "2027-06-15"]);
  await assert.rejects(store.save({ target, owner: "other", revision: first.revision, subject: "user" }), StaleLabelError);
  await assert.rejects(store.save({ target, owner: "other", revision: null, subject: "user" }), StaleLabelError);
  const [row] = await store.list([{ ...target }]);
  assert.equal(row.workloadLabels.owner, "data-team");
});

test("label editing allows signed Grid admins and listed editors only", () => {
  const editors = new Set(["editor-sub"]);
  assert.equal(canEditEc2Labels({ subject: "admin-sub", scopes: ["ec2:read"], raw: { is_admin: true } }, editors), true);
  assert.equal(canEditEc2Labels({ subject: "editor-sub", scopes: ["ec2:read"], raw: {} }, editors), true);
  assert.equal(canEditEc2Labels({ subject: "someone", scopes: ["ec2:read"], raw: { is_admin: "true" } }, editors), false);
  assert.equal(canEditEc2Labels({ subject: "admin-sub", scopes: [], raw: { is_admin: true } }, editors), false);
  assert.equal(canEditEc2Labels(undefined, editors), false);
});

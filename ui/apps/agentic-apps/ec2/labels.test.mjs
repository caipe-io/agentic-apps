import assert from "node:assert/strict";
import test from "node:test";
import { canEditEc2Labels, createEc2LabelStore, normalizeOwnerEmail, parseEc2LabelBatch, parseKeepOnline, parseOwnerEmailDomains, recheckDate, resourceOwnerEmail, StaleLabelError } from "./labels.mjs";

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

test("owner emails are normalized, validated and limited to configured domains", () => {
  assert.equal(normalizeOwnerEmail(" Jane.Doe+ec2@Example.com "), "jane.doe+ec2@example.com");
  for (const bad of ["jane", "jane@", "@example.com", "jane@example", "jane..doe@example.com", "jane doe@example.com", "<x>@example.com", "a".repeat(250) + "@example.com", 42, null]) {
    assert.equal(normalizeOwnerEmail(bad), null, String(bad));
  }
  const domains = parseOwnerEmailDomains(" Example.com , corp.example.org,example.com ");
  assert.deepEqual(domains, ["example.com", "corp.example.org"]);
  assert.equal(normalizeOwnerEmail("jane@example.com", domains), "jane@example.com");
  assert.equal(normalizeOwnerEmail("jane@other.com", domains), null);
  assert.equal(normalizeOwnerEmail("jane@sub.example.com", domains), null, "subdomains must be listed");
  assert.deepEqual(parseOwnerEmailDomains(""), []);
  assert.throws(() => parseOwnerEmailDomains("example.com,bad domain"), /invalid domain/);
});

test("label batches set, clear and reject owner emails", () => {
  const options = { ownerEmailDomains: ["example.com"] };
  const [set, cleared, blank] = parseEc2LabelBatch({ items: [
    { ...base, resourceId: "i-0123456789abcdef0", ownerEmail: " Jane@Example.com " },
    { ...base, resourceId: "vol-0123456789abcdef0", ownerEmail: null },
    { ...base, resourceId: "eipalloc-0123456789abcdef0", ownerEmail: "" },
  ] }, configuration, options);
  assert.equal(set.ownerEmail, "jane@example.com");
  assert.equal(cleared.ownerEmail, null);
  assert.equal(blank.ownerEmail, null);
  assert.throws(() => parseEc2LabelBatch({ items: [{ ...base, resourceId: "i-0123456789abcdef0", ownerEmail: "jane@other.com" }] }, configuration, options), /example\.com/);
  assert.throws(() => parseEc2LabelBatch({ items: [{ ...base, resourceId: "i-0123456789abcdef0", ownerEmail: "not-an-email" }] }, configuration), /valid email/);
});

test("the label store saves and lists owner emails without touching other fields", async () => {
  const docs = new Map();
  const collection = {
    async insertOne(doc) { docs.set(doc._id, { ...doc }); },
    async findOneAndUpdate(filter, update) {
      const doc = docs.get(filter._id);
      if (!doc || doc.revision !== filter.revision) return null;
      Object.assign(doc, update.$set); return { ...doc };
    },
    find(query) { return (async function* () { for (const id of query._id.$in) if (docs.has(id)) yield docs.get(id); })(); },
  };
  const store = createEc2LabelStore(collection, "test");
  const target = { accountId: "111111111111", region: "us-east-1", resourceId: "i-0123456789abcdef0" };
  const first = await store.save({ target, owner: "Platform", revision: null, subject: "u1" });
  assert.equal(first.ownerEmail, null);
  const second = await store.save({ target, ownerEmail: "jane@example.com", revision: first.revision, subject: "u1" });
  assert.equal(second.owner, "Platform");
  assert.equal(second.ownerEmail, "jane@example.com");
  const [row] = await store.list([target]);
  assert.equal(row.workloadLabels.ownerEmail, "jane@example.com");
});

test("the owner email comes from the saved email, then an owner label or tag that is an allowed address", () => {
  const keys = ["Owner", "owner_email"];
  const tags = [{ key: "OWNER-EMAIL", value: "Tag.Owner@Example.com" }];
  assert.equal(resourceOwnerEmail({ ownerEmail: "saved@example.com", owner: "label@example.com" }, tags, keys), "saved@example.com");
  assert.equal(resourceOwnerEmail({ ownerEmail: null, owner: "Label@Example.com" }, tags, keys), "label@example.com");
  assert.equal(resourceOwnerEmail({ ownerEmail: null, owner: "Platform team" }, tags, keys), null, "an owner label that is not an address hides the tag");
  assert.equal(resourceOwnerEmail(null, tags, keys), "tag.owner@example.com");
  assert.equal(resourceOwnerEmail(null, tags, keys, ["cisco.com"]), null);
  assert.equal(resourceOwnerEmail(null, [], keys), null);
});

test("keep-online requests take instances only, once each, with a short plain reason", () => {
  const item = { profile: "primary", accountId: "111111111111", region: "us-east-1", resourceId: "i-0123456789abcdef0" };
  const parsed = parseKeepOnline({ items: [item], reason: "  demo on\nDec 28  " }, configuration);
  assert.equal(parsed.targets[0].resourceId, "i-0123456789abcdef0");
  assert.equal(parsed.reason, "demo on Dec 28");
  assert.equal(parseKeepOnline({ items: [item], reason: "" }, configuration).reason, null);
  for (const input of [
    { items: [] },
    { items: [item, item] },
    { items: [{ ...item, resourceId: "vol-0123456789abcdef0" }] },
    { items: [{ ...item, accountId: "222222222222" }] },
    { items: [item], reason: "x".repeat(201) },
    { items: [item], reason: 42 },
    { items: Array.from({ length: 26 }, (_, index) => ({ ...item, resourceId: "i-" + index.toString(16).padStart(17, "0") })) },
  ]) assert.throws(() => parseKeepOnline(input, configuration));
});

test("keeping an instance online records who and why without touching other labels", async () => {
  const docs = new Map();
  const collection = {
    async insertOne(doc) { docs.set(doc._id, { ...doc }); },
    async findOneAndUpdate(filter, update) { const doc = docs.get(filter._id); if (!doc || doc.revision !== filter.revision) return null; Object.assign(doc, update.$set); return { ...doc }; },
    async updateOne(filter, update, options) {
      const doc = docs.get(filter._id);
      if (doc) Object.assign(doc, update.$set);
      else if (options?.upsert) docs.set(filter._id, { _id: filter._id, ...update.$setOnInsert, ...update.$set });
    },
    find(query) { return (async function* () { for (const id of query._id.$in) if (docs.has(id)) yield docs.get(id); })(); },
  };
  const store = createEc2LabelStore(collection, "aws", { now: () => Date.parse("2026-12-18T09:00:00Z") });
  const target = { accountId: "111111111111", region: "us-east-1", resourceId: "i-0123456789abcdef0" };
  const saved = await store.save({ target, owner: "Jane", revision: null, subject: "editor" });
  const kept = await store.keepOnline({ target, by: "jane@example.com", reason: "demo", subject: "jane" });
  assert.deepEqual(kept, { by: "jane@example.com", reason: "demo", at: "2026-12-18T09:00:00.000Z" });
  const [row] = await store.list([target]);
  assert.equal(row.workloadLabels.owner, "Jane");
  assert.equal(row.workloadLabels.revision, saved.revision, "keeping online does not invalidate an editor's open form");
  assert.deepEqual(row.workloadLabels.keptOnline, kept);
  const fresh = { ...target, resourceId: "i-0123456789abcdef1" };
  await store.keepOnline({ target: fresh, by: "jane@example.com", reason: null, subject: "jane" });
  const [created] = await store.list([fresh]);
  assert.equal(created.workloadLabels.owner, null);
  assert.match(created.workloadLabels.revision, /^[a-f0-9-]{36}$/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { canEditEc2Labels, createEc2LabelStore, normalizeOwnerEmail, aliasTagEmail, parseEc2LabelBatch, parseOwnerAliasTagKeys, parseOwnerEmailDomains, parseOwnerNotice, parseOwnerReply, parseTeamOwners, recheckDate, resourceOwnerEmail, StaleLabelError } from "./labels.mjs";

const configuration = { accounts: [{ profile: "primary", accountId: "111111111111" }], regions: ["us-east-1"] };
const base = { profile: "primary", accountId: "111111111111", region: "us-east-1", revision: null };

test("team shortcuts validate shared addresses against the owner policy", () => {
  const domains = ["example.org"];
  assert.deepEqual(parseTeamOwners(undefined), []);
  assert.deepEqual(parseTeamOwners('{"Example Team":"group.gen@EXAMPLE.ORG"}', domains),
    [{ team: "Example Team", ownerEmail: "group.gen@example.org" }]);
  for (const raw of ["{", "[]", "null", '{"A":"test@example.com"}', '{"A":"a@example.org"," a ":"b@example.org"}']) {
    assert.throws(() => parseTeamOwners(raw, domains), /EC2_TEAM_OWNERS/);
  }
});

test("a Team write requires an enabled account and never implies a change to the owner", () => {
  const item = { ...base, resourceId: "i-00000001", team: " Example Team " };
  const options = { teamProfiles: ["primary"], ownerEmailDomains: ["example.org"] };
  const parse = (change) => parseEc2LabelBatch({ items: [{ ...item, ...change }] }, configuration, options)[0];
  assert.throws(() => parseEc2LabelBatch({ items: [item] }, configuration), /unavailable/);
  const clear = parseEc2LabelBatch({ items: [{ ...item, team: null }] }, configuration, { ...options, teamClearProfiles: ["primary"] })[0];
  assert.equal(clear.team, null);
  assert.ok(!Object.hasOwn(clear, "ownerEmail"));
  const change = parse({ ownerEmail: "shared@example.org" });
  assert.equal(change.team, "Example Team");
  assert.equal(change.ownerEmail, "shared@example.org");
  assert.ok(!Object.hasOwn(change, "owner"));
  assert.ok(!Object.hasOwn(parse({}), "ownerEmail"));
  for (const team of [null, " ", 123, "example*"]) assert.throws(() => parse({ team }), /team name/);
  for (const ownerEmail of ["", "other@example.com", "invalid", "ex%ample@example.org"]) assert.throws(() => parse({ ownerEmail }), /email/i);
});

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

test("the owner email comes from the saved email, an owner label, a mail-alias tag, then an owner tag", () => {
  const keys = ["Owner", "owner_email"];
  const alias = ["MailAlias"];
  const tags = [{ key: "OWNER-EMAIL", value: "Tag.Owner@Example.com" }];
  const withAlias = [...tags, { key: "MailAlias", value: " JDoe " }];
  assert.equal(resourceOwnerEmail({ ownerEmail: "saved@example.com", owner: "label@example.com" }, { tags: withAlias }, keys, [], alias), "saved@example.com");
  assert.equal(resourceOwnerEmail({ ownerEmail: null, owner: "Label@Example.com" }, { tags: withAlias }, keys, ["example.com"], alias), "label@example.com");
  assert.equal(resourceOwnerEmail({ ownerEmail: null, owner: "Platform team" }, { tags: withAlias }, keys, ["example.com"], alias), "jdoe@example.com", "the alias tag names a person even when the owner label is a team");
  assert.equal(resourceOwnerEmail(null, { tags: withAlias }, keys, ["example.com"], alias), "jdoe@example.com", "the alias tag wins over an owner tag");
  assert.equal(resourceOwnerEmail({ ownerEmail: null, owner: "Platform team" }, { tags }, keys, [], alias), null, "an owner label that is not an address hides the owner tag");
  assert.equal(resourceOwnerEmail(null, { tags }, keys), "tag.owner@example.com");
  assert.equal(resourceOwnerEmail(null, { tags }, keys, ["corp.example.com"]), null);
  assert.equal(resourceOwnerEmail(null, { tags: [] }, keys), null);
});

test("mail-alias tags become addresses at the first allowed domain", () => {
  assert.deepEqual(parseOwnerAliasTagKeys(undefined), [], "no alias tags unless the deployment names them");
  assert.deepEqual(parseOwnerAliasTagKeys(""), []);
  assert.deepEqual(parseOwnerAliasTagKeys("MailAlias, mail_alias,MailAlias"), ["MailAlias", "mail_alias"]);
  assert.throws(() => parseOwnerAliasTagKeys(Array.from({ length: 9 }, (_, index) => "k" + index).join(",")));
  const tag = (value) => [{ key: "mailalias", value }];
  assert.equal(aliasTagEmail(tag("jdoe"), ["MailAlias"], ["example.com", "corp.example.com"]), "jdoe@example.com");
  assert.equal(aliasTagEmail(tag("JDoe@Example.com"), ["MailAlias"], ["example.com"]), "jdoe@example.com");
  assert.equal(aliasTagEmail(tag("jdoe@other.test"), ["MailAlias"], ["example.com"]), null);
  assert.equal(aliasTagEmail(tag("jdoe"), ["MailAlias"], []), null, "a bare alias needs a domain");
  assert.equal(aliasTagEmail(tag("j doe; rm"), ["MailAlias"], ["example.com"]), null);
  assert.equal(aliasTagEmail(tag("jdoe"), [], ["example.com"]), null);
});

test("owner replies take instances only, once each, OK to stop or keep online, with a short plain reason", () => {
  const item = { profile: "primary", accountId: "111111111111", region: "us-east-1", resourceId: "i-0123456789abcdef0" };
  const parsed = parseOwnerReply({ kind: "owner-reply", items: [{ ...item, decision: "stop" }], reason: "  demo on\nDec 28  " }, configuration);
  assert.equal(parsed.replies[0].target.resourceId, "i-0123456789abcdef0");
  assert.equal(parsed.replies[0].decision, "stop");
  assert.equal(parsed.reason, "demo on Dec 28");
  assert.equal(parseOwnerReply({ kind: "keep-online", items: [item] }, configuration).replies[0].decision, "keep", "older keep-online links still mean keep");
  assert.equal(parseOwnerReply({ kind: "owner-reply", items: [{ ...item, decision: "keep" }], reason: "" }, configuration).reason, null);
  for (const input of [
    { kind: "owner-reply", items: [] },
    { kind: "owner-reply", items: [item] },
    { kind: "owner-reply", items: [{ ...item, decision: "delete" }] },
    { kind: "owner-reply", items: [{ ...item, decision: "stop" }, { ...item, decision: "keep" }] },
    { kind: "owner-reply", items: [{ ...item, resourceId: "vol-0123456789abcdef0", decision: "stop" }] },
    { kind: "owner-reply", items: [{ ...item, accountId: "222222222222", decision: "stop" }] },
    { kind: "owner-reply", items: [{ ...item, decision: "stop" }], reason: "x".repeat(201) },
    { kind: "owner-reply", items: [{ ...item, decision: "stop" }], reason: 42 },
    { kind: "owner-reply", items: Array.from({ length: 26 }, (_, index) => ({ ...item, decision: "stop", resourceId: "i-" + index.toString(16).padStart(17, "0") })) },
  ]) assert.throws(() => parseOwnerReply(input, configuration));
  const notice = parseOwnerNotice({ email: " Jane@Example.com ", items: [item] }, configuration, ["example.com"]);
  assert.equal(notice.email, "jane@example.com");
  assert.equal(notice.targets[0].resourceId, "i-0123456789abcdef0");
  // Notices may cover any scanned resource; the server decides which message each one gets.
  assert.equal(parseOwnerNotice({ email: "jane@example.com", items: [{ ...item, resourceId: "vol-0123456789abcdef0" }] }, configuration, ["example.com"]).targets[0].resourceId, "vol-0123456789abcdef0");
  for (const input of [
    { email: "jane@other.com", items: [item] },
    { email: "not an email", items: [item] },
    { email: "jane@example.com", items: [] },
    { email: "jane@example.com", items: [{ ...item, resourceId: "sg-0123456789abcdef0" }] },
    { email: "jane@example.com", items: [item, item] },
    { email: "jane@example.com", items: Array.from({ length: 26 }, (_, index) => ({ ...item, resourceId: "i-" + index.toString(16).padStart(17, "0") })) },
  ]) assert.throws(() => parseOwnerNotice(input, configuration, ["example.com"]));
});

test("replies and notices are recorded without touching other labels", async () => {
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
  const notice = await store.recordNotice({ target, by: "lead@example.com", subject: "lead" });
  const reply = await store.recordReply({ target, decision: "stop", by: "jane@example.com", reason: null, subject: "jane" });
  assert.deepEqual(notice, { by: "lead@example.com", at: "2026-12-18T09:00:00.000Z" });
  assert.deepEqual(reply, { decision: "stop", by: "jane@example.com", reason: null, at: "2026-12-18T09:00:00.000Z" });
  const [row] = await store.list([target]);
  assert.equal(row.workloadLabels.owner, "Jane");
  assert.equal(row.workloadLabels.revision, saved.revision, "replies do not invalidate an editor's open form");
  assert.deepEqual(row.workloadLabels.ownerReply, reply);
  assert.deepEqual(row.workloadLabels.notice, notice);
  const fresh = { ...target, resourceId: "i-0123456789abcdef1" };
  await store.recordReply({ target: fresh, decision: "keep", by: "jane@example.com", reason: "demo", subject: "jane" });
  const [created] = await store.list([fresh]);
  assert.equal(created.workloadLabels.owner, null);
  assert.equal(created.workloadLabels.ownerReply.decision, "keep");
  assert.match(created.workloadLabels.revision, /^[a-f0-9-]{36}$/);
  const legacy = { ...target, resourceId: "i-0123456789abcdef2" };
  docs.set("aws:111111111111:us-east-1:i-0123456789abcdef2", { _id: "aws:111111111111:us-east-1:i-0123456789abcdef2", revision: "r", keptOnline: { by: "jane@example.com", reason: null, at: "2026-12-17T00:00:00.000Z" } });
  const [old] = await store.list([legacy]);
  assert.deepEqual(old.workloadLabels.ownerReply, { decision: "keep", by: "jane@example.com", reason: null, at: "2026-12-17T00:00:00.000Z" }, "answers saved by the first keep-online release still count");
});

test("EKS instance membership overrides saved and inferred owners only on nodes", () => {
  const alias = { key: "MailAlias", value: "owner@example.org" };
  const resolve = (row, labels = null) => resourceOwnerEmail(labels, row, ["Owner"], [], ["MailAlias"]);
  const instanceId = "i-0123456789abcdef0";
  for (const key of ["aws:eks:cluster-name", "eks:cluster-name", "eks:eks-cluster-name", "eks:nodegroup-name"]) {
    const tags = [alias, { key, value: "primary" }];
    const node = { instanceId, tags };
    assert.equal(resolve(node), null);
    assert.equal(resolve(node, { ownerEmail: "saved@example.org" }), null);
    assert.equal(resolve(node, { owner: "label@example.org" }), null);
    assert.equal(resolve({ volumeId: "vol-0123456789abcdef0", tags }), alias.value);
  }
  assert.equal(resolve({ instanceId, tags: [alias, { key: "aws:eks:cluster-name", value: " " }] }), alias.value);
  assert.equal(resolve({ instanceId, name: "eks-example", tags: [alias] }), alias.value);
});

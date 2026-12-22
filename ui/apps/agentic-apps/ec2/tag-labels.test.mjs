import assert from "node:assert/strict";
import test from "node:test";
import { StaleLabelError } from "./labels.mjs";
import { StalePriorityError } from "./priority-store.mjs";
import { createEc2TagLabelStores, ec2LabelTagConfiguration, EC2_LABEL_TAG_DEFAULTS, labelResourceArn, labelsFromTags, labelTagChanges, labelTagKeys, labelTagSessionPolicy, tagRevision, tagValue, labelAccountWritable, labelWriteError } from "./tag-labels.mjs";

const configuration = { partition: "aws", crossAccountRoleName: "read-only", ownerTagKeys: ["ResourceOwner"] };
const target = { profile: "dev", accountId: "111122223333", region: "us-east-2", resourceId: "i-0123456789abcdef0" };
const keys = EC2_LABEL_TAG_DEFAULTS;

function fakeAws(initial = []) {
  let tags = initial.map((tag) => ({ ...tag }));
  const calls = [];
  const writer = {
    async readTags() { return tags.map((tag) => ({ ...tag })); },
    async write(resource, { set, remove }) {
      calls.push({ resource: resource.resourceId, set, remove });
      tags = [...tags.filter((tag) => !remove.includes(tag.key) && !set.some((item) => item.Key === tag.key)), ...set.map((item) => ({ key: item.Key, value: item.Value }))];
    },
  };
  const applied = [];
  const fleet = { applyTags: (resource, next) => applied.push({ resource: resource.resourceId, tags: next }) };
  return { writer, fleet, calls, applied, tags: () => tags };
}

test("configuration: tags store, dedicated role, optional base role and custom keys", () => {
  const settings = ec2LabelTagConfiguration({ EC2_LABEL_STORE: "tags", EC2_LABEL_TAG_ROLE_NAME: "dashboard-labels", EC2_LABEL_TAG_BASE_ROLE_ARN: "arn:aws:iam::123456789012:role/dashboard-identity", EC2_LABEL_TAG_KEYS: "ownerEmail=owner-email" }, configuration);
  assert.equal(settings.enabled, true);
  assert.equal(settings.keys.ownerEmail, "owner-email");
  assert.equal(settings.ownerKey, "ResourceOwner");
  assert.equal(settings.refreshMs, 300_000);
  assert.ok(labelTagKeys(settings).includes("ResourceOwner"));
  assert.equal(ec2LabelTagConfiguration({}, configuration).enabled, false);
  for (const env of [
    { EC2_LABEL_TAG_ROLE_NAME: "read-only" },
    { EC2_LABEL_TAG_ROLE_NAME: "bad role" },
    { EC2_LABEL_TAG_BASE_ROLE_ARN: "role/x" },
    { EC2_LABEL_TAG_KEYS: "priority=aws:priority" },
    { EC2_LABEL_TAG_KEYS: "unknown=Thing" },
    { EC2_LABEL_TAG_KEYS: "ownerEmail=Priority" },
    { EC2_LABEL_TAG_REFRESH_SECONDS: "5" },
  ]) assert.throws(() => ec2LabelTagConfiguration({ EC2_LABEL_STORE: "tags", ...env }, configuration), JSON.stringify(env));
});

test("Team is opt-in for both the tag store and the target's session policy", () => {
  const config = { ...configuration, accounts: [{ profile: "primary" }, { profile: "secondary" }] };
  const env = { EC2_LABEL_STORE: "tags", EC2_TEAM_TAG_ACCOUNTS: "primary" };
  const settings = ec2LabelTagConfiguration(env, config);
  assert.deepEqual(settings.teamClearProfiles, []);
  assert.throws(() => ec2LabelTagConfiguration({ ...env, EC2_TEAM_CLEAR_ACCOUNTS: "secondary" }, config), /subset/);
  assert.deepEqual(ec2LabelTagConfiguration({ ...env, EC2_TEAM_CLEAR_ACCOUNTS: "primary" }, config).teamClearProfiles, ["primary"]);
  assert.ok(labelTagKeys(settings, config.accounts[0]).includes("Team"));
  assert.ok(!labelTagKeys(settings, config.accounts[1]).includes("Team"));
  assert.ok(!labelTagKeys(ec2LabelTagConfiguration({}, config)).includes("Team"));
  assert.throws(() => ec2LabelTagConfiguration({ ...env, EC2_LABEL_STORE: "" }, config), /EC2_TEAM_TAG_ACCOUNTS/);
  assert.throws(() => ec2LabelTagConfiguration({ ...env, EC2_LABEL_TAG_ACCOUNTS: "secondary" }, config), /EC2_TEAM_TAG_ACCOUNTS/);
  assert.throws(() => ec2LabelTagConfiguration({ ...env, EC2_LABEL_TAG_KEYS: "ownerEmail=Team" }, config), /separate/);
});

test("team and email share one write and preserve unrelated tags, including the mail alias and owner reply", async () => {
  const original = [{ key: "MailAlias", value: "previous" }, { key: "ResourceOwner", value: "example" },
    { key: "ReviewAt", value: "2027-01-01" }, { key: "ShutdownReply", value: "keep user@example.org 2026-12-01T00:00:00Z" }];
  const aws = fakeAws(original);
  const { labels } = createEc2TagLabelStores({ keys: { ...keys, team: "Team" }, ownerKey: "ResourceOwner",
    teamProfiles: [target.profile], writer: aws.writer, fleet: aws.fleet });
  const [row] = await labels.list([{ ...target, tags: original }]);
  const change = { target, team: "Example Team", ownerEmail: "group@example.org", revision: row.workloadLabels.revision };
  const saved = await labels.save(change);
  assert.deepEqual(aws.calls, [{ resource: target.resourceId, set: [
    { Key: "OwnerEmail", Value: change.ownerEmail }, { Key: "Team", Value: change.team }], remove: [] }]);
  assert.deepEqual(aws.tags().slice(0, original.length), original);
  const other = await labels.save({ target, team: "Other", revision: saved.revision });
  assert.equal(aws.tags().find(({ key }) => key === "OwnerEmail").value, change.ownerEmail);
  await assert.rejects(labels.save({ ...change, revision: saved.revision }), StaleLabelError);
  await assert.rejects(labels.save({ ...change, target: { ...target, profile: "secondary" } }), /disabled/);
  assert.equal(aws.calls.length, 2);
  await labels.save({ target, team: null, revision: other.revision });
  assert.deepEqual(aws.calls.at(-1).remove, ["Team"]);
  assert.deepEqual(aws.tags(), [...original, { key: "OwnerEmail", value: change.ownerEmail }]);
});

test("a Team-only resource has a revision and differently cased tags never get a duplicate", async () => {
  for (const key of ["Team", "team", "TEAM"]) {
    const aws = fakeAws([{ key, value: "Original" }]);
    const { labels } = createEc2TagLabelStores({ keys: { ...keys, team: "Team" }, ownerKey: "ResourceOwner",
      teamProfiles: [target.profile], writer: aws.writer });
    const [row] = await labels.list([{ ...target, tags: aws.tags() }]);
    if (key === "Team") assert.ok(row.workloadLabels.revision);
    await assert.rejects(labels.save({ target, team: "New", revision: null }), StaleLabelError);
    assert.equal(aws.calls.length, 0);
  }
});

test("labels read from tags; anything else is ignored", () => {
  const tags = [
    { key: "Priority", value: "Non-essential" }, { key: "OwnerEmail", value: "Jane@Example.com" }, { key: "Lifecycle", value: "recheck-6m" },
    { key: "ReviewAt", value: "2027-06-17" }, { key: "ShutdownReply", value: "keep jane@example.com 2026-12-17T20:35:16Z" },
    { key: "ShutdownReplyReason", value: "Demo on Monday" }, { key: "ShutdownNotice", value: "2026-12-17T18:00:00Z lead@example.com" },
  ];
  const { priority, labels } = labelsFromTags(tags, keys);
  assert.equal(priority, "non-essential");
  assert.deepEqual(labels, { owner: null, ownerEmail: "jane@example.com", lifecycle: "recheck-6m", reviewAt: "2027-06-17",
    ownerReply: { decision: "keep", by: "jane@example.com", at: "2026-12-17T20:35:16Z", reason: "Demo on Monday" }, notice: { at: "2026-12-17T18:00:00Z", by: "lead@example.com" } });
  assert.equal(labelsFromTags([{ key: "Priority", value: "non essential" }], keys).priority, "non-essential");
  assert.deepEqual(labelsFromTags([{ key: "Priority", value: "maybe" }, { key: "Lifecycle", value: "forever" }, { key: "ShutdownReply", value: "nope" }], keys), { priority: null, labels: { owner: null, ownerEmail: null, lifecycle: null, reviewAt: null, ownerReply: null, notice: null } });
  assert.deepEqual(labelsFromTags([{ key: "Name", value: "web" }], keys), { priority: null, labels: null });
});

test("tag values keep only characters every AWS service accepts", () => {
  assert.equal(tagValue("Demo; on <Monday> & \"Tuesday\"\n"), "Demo on Monday Tuesday");
  assert.equal(tagValue("x".repeat(300)).length, 256);
  assert.deepEqual(labelTagChanges({ priority: "essential", ownerEmail: null, lifecycle: undefined, owner: "Platform team" }, keys, "ResourceOwner"),
    { set: [{ Key: "Priority", Value: "Essential" }, { Key: "ResourceOwner", Value: "Platform team" }], remove: ["OwnerEmail"] });
});

test("priority saves check the live tags, write, and update the scan", async () => {
  const aws = fakeAws([{ key: "Name", value: "web" }]);
  const { priorities } = createEc2TagLabelStores({ keys, ownerKey: "ResourceOwner", writer: aws.writer, fleet: aws.fleet });
  const saved = await priorities.save({ target: { ...target, instanceId: target.resourceId, resourceId: undefined }, priority: "non-essential", revision: null });
  assert.equal(saved.value, "non-essential");
  assert.deepEqual(aws.calls[0], { resource: target.resourceId, set: [{ Key: "Priority", Value: "Non-essential" }], remove: [] });
  assert.deepEqual(aws.applied[0].tags.map((tag) => tag.key), ["Name", "Priority"]);
  const [listed] = await priorities.list([{ ...target, tags: aws.tags() }]);
  assert.deepEqual(listed.workloadPriority, { value: "non-essential", revision: saved.revision });
  await assert.rejects(priorities.save({ target, priority: "essential", revision: null }), StalePriorityError, "a first save fails when another deployment set a priority");
  await assert.rejects(priorities.save({ target, priority: "essential", revision: tagRevision([], ["Priority"]) }), StalePriorityError);
  assert.equal(await priorities.save({ target, priority: null, revision: saved.revision }), null);
  assert.deepEqual(aws.calls.at(-1).remove, ["Priority"]);
});

test("label saves, owner replies and notices; replies and notices keep the label revision", async () => {
  const aws = fakeAws([{ key: "ResourceOwner", value: "old team" }]);
  const { labels } = createEc2TagLabelStores({ keys, ownerKey: "ResourceOwner", writer: aws.writer, fleet: aws.fleet, now: () => Date.parse("2026-12-17T12:00:00.123Z") });
  const saved = await labels.save({ target, owner: "Platform team", ownerEmail: "jane@example.com", lifecycle: "recheck-6m", revision: null });
  assert.deepEqual({ ...saved, revision: undefined, updatedAt: undefined }, { owner: "Platform team", ownerEmail: "jane@example.com", lifecycle: "recheck-6m", reviewAt: "2027-06-17", revision: undefined, updatedAt: undefined });
  const reply = await labels.recordReply({ target, decision: "keep", by: "jane@example.com", reason: "Demo; Monday" });
  assert.deepEqual(reply, { decision: "keep", by: "jane@example.com", reason: "Demo Monday", at: "2026-12-17T12:00:00Z" });
  const notice = await labels.recordNotice({ target, by: "lead@example.com" });
  assert.deepEqual(notice, { by: "lead@example.com", at: "2026-12-17T12:00:00Z" });
  const [listed] = await labels.list([{ ...target, tags: aws.tags() }]);
  assert.equal(listed.workloadLabels.revision, saved.revision, "a notice sent meanwhile does not make an open edit stale");
  assert.equal(listed.workloadLabels.ownerReply.reason, "Demo Monday");
  await assert.rejects(labels.save({ target, lifecycle: null, revision: null }), StaleLabelError);
  const cleared = await labels.save({ target, lifecycle: null, revision: saved.revision });
  assert.equal(cleared.lifecycle, null);
  assert.deepEqual(aws.calls.at(-1).remove, ["Lifecycle", "ReviewAt"]);
});

test("without a tag role the labels are read-only", async () => {
  const { priorities, labels } = createEc2TagLabelStores({ keys, ownerKey: "ResourceOwner", writer: null });
  await assert.rejects(priorities.save({ target, priority: "essential", revision: null }), /not set up/);
  await assert.rejects(labels.recordNotice({ target, by: "x@example.com" }), /not set up/);
});

test("each write session is narrowed to one resource and the label tag keys", () => {
  assert.equal(labelResourceArn("aws", target), "arn:aws:ec2:us-east-2:111122223333:instance/i-0123456789abcdef0");
  assert.equal(labelResourceArn("aws", { ...target, resourceId: "vol-0123456789abcdef0" }), "arn:aws:ec2:us-east-2:111122223333:volume/vol-0123456789abcdef0");
  assert.equal(labelResourceArn("aws", { ...target, resourceId: "eipalloc-0123456789abcdef0" }), "arn:aws:ec2:us-east-2:111122223333:elastic-ip/eipalloc-0123456789abcdef0");
  const policy = labelTagSessionPolicy("aws", target, ["Priority", "OwnerEmail"]);
  assert.deepEqual(policy.Statement[1], { Effect: "Allow", Action: ["ec2:CreateTags", "ec2:DeleteTags"], Resource: "arn:aws:ec2:us-east-2:111122223333:instance/i-0123456789abcdef0", Condition: { "ForAllValues:StringEquals": { "aws:TagKeys": ["Priority", "OwnerEmail"] } } });
});

test("EC2_LABEL_TAG_ACCOUNTS limits label writes to accounts that have the tag role", () => {
  const configuration = { accounts: [{ profile: "dev", accountId: "111122223333" }, { profile: "demo", accountId: "444455556666" }], ownerTagKeys: ["Owner"] };
  const all = ec2LabelTagConfiguration({ EC2_LABEL_STORE: "tags" }, configuration);
  assert.equal(all.accounts, null);
  assert.equal(labelAccountWritable(all, { profile: "demo", accountId: "444455556666" }), true);
  const some = ec2LabelTagConfiguration({ EC2_LABEL_STORE: "tags", EC2_LABEL_TAG_ACCOUNTS: "dev, 111122223333" }, configuration);
  assert.equal(labelAccountWritable(some, { profile: "dev", accountId: "111122223333" }), true);
  assert.equal(labelAccountWritable(some, { profile: "demo", accountId: "444455556666" }), false);
  assert.throws(() => ec2LabelTagConfiguration({ EC2_LABEL_STORE: "tags", EC2_LABEL_TAG_ACCOUNTS: "nope" }, configuration), /unknown account: nope/);
});

test("label write errors name AWS refusals without AWS detail", () => {
  assert.match(labelWriteError(Object.assign(new Error("not authorized on arn:aws:iam::1:role/x"), { name: "AccessDenied" })), /AWS did not allow a label write in this account/);
  assert.equal(labelWriteError(new Error("boom")), "Could not save these labels. Try again.");
});

test("setting a lifecycle only deletes a review date when the tag exists", async () => {
  const aws = fakeAws([{ key: "Name", value: "example" }]);
  const { labels } = createEc2TagLabelStores({ keys, ownerKey: "ResourceOwner", writer: aws.writer, fleet: aws.fleet });
  const first = await labels.save({ target, lifecycle: "check-owner", revision: null });
  assert.deepEqual(aws.calls[0], { resource: target.resourceId, set: [{ Key: "Lifecycle", Value: "check-owner" }], remove: [] });
  const reviewed = await labels.save({ target, lifecycle: "recheck-6m", revision: first.revision });
  await labels.save({ target, lifecycle: "check-owner", revision: reviewed.revision });
  assert.deepEqual(aws.calls.at(-1).remove, ["ReviewAt"]);
  assert.equal(aws.tags().some((tag) => tag.key === "ReviewAt"), false);
});

test("an EC2 authorization failure warns about partial saves without exposing AWS details", () => {
  const error = Object.assign(new Error("sensitive diagnostic"), { name: "UnauthorizedOperation" });
  assert.match(labelWriteError(error), /check which labels were saved/);
  assert.doesNotMatch(labelWriteError(error), /sensitive diagnostic|add the account/);
});

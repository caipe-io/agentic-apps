import assert from "node:assert/strict";
import test from "node:test";
import { matchesEc2RebootOwnership } from "./reboot-ownership.mjs";
import { createEc2RebootRequests, ec2RebootConfiguration, ec2RebootSessionPolicy, ec2RebootCaller, ec2RebootOwnershipTags, createEc2RebootClients } from "./reboot.mjs";

const configuration = { partition: "aws", accounts: [{ profile: "primary", accountId: "111111111111" }], regions: ["us-east-1"], crossAccountRoleName: "example-read-only" };
const settings = { enabled: true, profiles: ["primary"], roleName: "example-reboot", emailTagKeys: ["OwnerEmail"], userIdTagKeys: [] };
const identity = { subject: "test-user", email: "test-user@example.com", scopes: ["ec2:reboot"] };
const target = { profile: "primary", accountId: "111111111111", region: "us-east-1", instanceId: "i-0123456789abcdef0" };
function fixture({ ownershipSettings = settings, actor = identity } = {}) {
  let time = 0;
  const calls = [], audit = [], invalidated = [];
  const row = { InstanceId: target.instanceId, InstanceType: "t3.small", State: { Name: "running" }, Tags: [{ Key: "Name", Value: "example-worker" }, { Key: "OwnerEmail", Value: identity.email }] };
  let accountId = target.accountId;
  let ownerId = target.accountId;
  let failReboot = false;
  let beforeRead = () => {};
  const service = createEc2RebootRequests({ configuration, settings: ownershipSettings, now: () => time, audit: (event) => audit.push(event), inventory: { invalidateScope: (scope) => invalidated.push(scope) }, clientsForCaller: (scope, caller) => {
    assert.deepEqual(scope, target); assert.deepEqual(caller, ec2RebootCaller(actor, ownershipSettings));
    return {
      sts: { send: async () => { calls.push("identity"); return { Account: accountId }; } },
      ec2: { send: async (command) => {
        calls.push(command.constructor.name);
        assert.deepEqual(command.input, { InstanceIds: [target.instanceId] });
        if (command.constructor.name === "DescribeInstancesCommand") { beforeRead(); return { Reservations: [{ OwnerId: ownerId, Instances: [row] }] }; }
        if (failReboot) throw new Error("Connection lost after dispatch");
        return { $metadata: { requestId: "example-aws-request" } };
      } },
    };
  } });
  return { service, calls, audit, invalidated, row, setTime: (value) => time = value, setAccount: (value) => accountId = value, setOwner: (value) => ownerId = value, fail: () => failReboot = true, onRead: (fn) => beforeRead = fn };
}
const confirm = (approval) => ({ requestId: approval.requestId, confirmation: target.instanceId });

test("reboot opt-in requires explicit profiles and a separate role", () => {
  assert.equal(ec2RebootConfiguration({}, configuration).enabled, false);
  for (const env of [{}, { EC2_REBOOT_PROFILES: "secondary", EC2_REBOOT_ROLE_NAME: "example-reboot" }, { EC2_REBOOT_PROFILES: "primary", EC2_REBOOT_ROLE_NAME: "example-read-only" }, { EC2_REBOOT_PROFILES: "primary", EC2_REBOOT_ROLE_NAME: "example-reboot", EC2_REBOOT_OWNER_EMAIL_TAG_KEYS: "*" }]) assert.throws(() => ec2RebootConfiguration({ EC2_REBOOT_ENABLED: "true", ...env }, configuration));
});
test("missing identity, scope, malformed emails and unconfigured targets fail before AWS access", async () => {
  const f = fixture();
  for (const actor of [null, { ...identity, subject: "" }, { ...identity, email: null }, { ...identity, email: "${aws:PrincipalTag/OwnerEmail}@example.com" }, { ...identity, scopes: ["ec2:read"] }]) await assert.rejects(f.service.prepare(target, actor));
  for (const input of [{ ...target, profile: "secondary" }, { ...target, region: "us-west-2" }, { ...target, instanceId: target.instanceId + ",i-11111111111111111" }]) await assert.rejects(f.service.prepare(input, identity));
  assert.equal(f.calls.length, 0);
});
test("live owner and account checks reject other users, absent tags, wrong tag keys and stopped instances", async () => {
  for (const change of [(f) => f.setAccount("222222222222"), (f) => f.setOwner("222222222222"), (f) => f.row.Tags = [], (f) => f.row.Tags[1].Key = "ResourceOwner", (f) => f.row.Tags[1].Value = "other-user@example.com", (f) => f.row.State.Name = "stopped"]) {
    const f = fixture(); change(f);
    await assert.rejects(f.service.prepare({ ...target, email: identity.email, owner: identity.email }, identity));
    assert.ok(!f.calls.includes("RebootInstancesCommand"));
  }
});
test("approval binds subject, email and target, requires exact confirmation, and dispatches one exact SDK call", async () => {
  const f = fixture(); const a = await f.service.prepare(target, identity);
  assert.equal(a.target.name, "example-worker");
  for (const actor of [{ ...identity, subject: "other-user" }, { ...identity, email: "other-user@example.com" }]) await assert.rejects(f.service.confirm(confirm(a), actor));
  await assert.rejects(f.service.confirm({ ...confirm(a), confirmation: "example-worker" }, identity));
  const result = await f.service.confirm({ ...confirm(a), instanceId: "i-11111111111111111", accountId: "222222222222" }, identity);
  assert.equal(result.status, "accepted"); assert.deepEqual(result.target, target); assert.equal(result.awsRequestId, "example-aws-request");
  assert.equal(f.calls.filter((c) => c === "RebootInstancesCommand").length, 1);
  assert.deepEqual(f.audit.map((a) => a.outcome), ["submitting", "accepted"]);
  assert.deepEqual(f.invalidated, [target]);
  await assert.rejects(f.service.confirm(confirm(a), identity));
});
test("ownership changes and expired approvals are rejected immediately before dispatch", async () => {
  for (const change of [(f) => f.row.Tags[1].Value = "other-user@example.com", (f) => f.setTime(120_001), (f) => f.onRead(() => f.setTime(120_001)), (f) => f.row.State.Name = "stopping"]) {
    const f = fixture(); const a = await f.service.prepare(target, identity); change(f);
    await assert.rejects(f.service.confirm(confirm(a), identity));
    assert.ok(!f.calls.includes("RebootInstancesCommand"));
  }
});
test("concurrent confirms and ambiguous AWS failures never dispatch twice", async () => {
  for (const fail of [false, true]) {
    const f = fixture(); const a = await f.service.prepare(target, identity); if (fail) f.fail();
    const outcomes = await Promise.allSettled([f.service.confirm(confirm(a), identity), f.service.confirm(confirm(a), identity)]);
    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, fail ? 0 : 1);
    assert.equal(f.calls.filter((c) => c === "RebootInstancesCommand").length, 1);
    await assert.rejects(f.service.confirm(confirm(a), identity));
    if (fail) { assert.match(outcomes[0].reason.message, /unverified/); assert.equal(f.audit.at(-1).outcome, "unverified"); }
  }
});
test("session policy grants reboot only for the exact confirmed ARN and owner tag", () => {
  const policy = ec2RebootSessionPolicy(target, identity, settings, "aws");
  assert.deepEqual(policy.Statement[1], { Effect: "Allow", Action: "ec2:RebootInstances", Resource: "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", Condition: { StringEqualsIfExists: { "ec2:ResourceTag/OwnerEmail": [identity.email] } } });
  assert.deepEqual(policy.Statement[2].Condition, { Null: { "ec2:ResourceTag/OwnerEmail": "true" } });
  assert.deepEqual(policy.Statement[0].Action, ["sts:GetCallerIdentity", "ec2:DescribeInstances"]);
});

test("configured mail-alias tags accept exact canonical email or an explicitly mapped user ID", async () => {
  const ownershipSettings = { ...settings, emailTagKeys: ["CiscoMailAlias", "OwnerEmail"], userIdTagKeys: ["CiscoMailAlias", "username"], userIdEmailDomain: "example.com" };
  for (const [key, value] of [["CiscoMailAlias", identity.email], ["CiscoMailAlias", "test-user"], ["OwnerEmail", identity.email], ["username", "test-user"]]) {
    const f = fixture({ ownershipSettings }); f.row.Tags = [{ Key: key, Value: value }];
    const a = await f.service.prepare(target, identity);
    assert.equal((await f.service.confirm(confirm(a), identity)).status, "accepted");
  }
  const f = fixture({ ownershipSettings });
  f.row.Tags = [{ Key: "CiscoMailAlias", Value: identity.email }, { Key: "username", Value: "other-user" }];
  await assert.rejects(f.service.prepare(target, identity), /must agree/);
  assert.ok(!f.calls.includes("RebootInstancesCommand"));
  const changed = fixture({ ownershipSettings });
  changed.row.Tags = [{ Key: "CiscoMailAlias", Value: identity.email }];
  const a = await changed.service.prepare(target, identity);
  changed.row.Tags.push({ Key: "username", Value: "other-user" });
  await assert.rejects(changed.service.confirm(confirm(a), identity), /must agree/);
  assert.ok(!changed.calls.includes("RebootInstancesCommand"));
});

test("a changed signed user-ID claim invalidates an existing confirmation", async () => {
  const ownershipSettings = { ...settings, userIdTagKeys: ["username"], userIdClaim: "preferred_username" };
  const actor = { ...identity, raw: { preferred_username: "test-user" } };
  const f = fixture({ ownershipSettings, actor });
  const a = await f.service.prepare(target, actor);
  await assert.rejects(f.service.confirm(confirm(a), { ...actor, raw: { preferred_username: "other-user" } }), /expired or was already used/);
  assert.ok(!f.calls.includes("RebootInstancesCommand"));
});

test("user ID requires a trusted mapping and never comes from headers, request fields or arbitrary email domains", () => {
  assert.equal(ec2RebootCaller(identity, settings).userId, null);
  const mapped = { ...settings, userIdEmailDomain: "example.com" };
  assert.equal(ec2RebootCaller(identity, mapped).userId, "test-user");
  assert.equal(ec2RebootCaller({ ...identity, email: "test-user@other.example" }, mapped).userId, null);
  assert.equal(ec2RebootCaller({ ...identity, email: "test-user@sub.example.com" }, mapped).userId, null);
  const claimed = { ...settings, userIdClaim: "preferred_username" };
  assert.equal(ec2RebootCaller({ ...identity, username: "other-user", headers: { "x-user-id": "other-user" } }, claimed).userId, null);
  assert.equal(ec2RebootCaller({ ...identity, raw: { preferred_username: "verified-user" } }, claimed).userId, "verified-user");
  for (const value of ["*", "test-user,other-user", "test-user@example.com", "${aws:PrincipalTag/OwnerUserId}", ["test-user"]]) assert.equal(ec2RebootCaller({ ...identity, raw: { preferred_username: value } }, claimed).userId, null);
  assert.equal(ec2RebootCaller(identity, { ...mapped, userIdClaim: "preferred_username" }).userId, null, "a missing selected claim must not fall back to email");
});

test("ownership matching rejects missing, conflicting, duplicate, partial and shared values", () => {
  const tags = ec2RebootOwnershipTags({ ...identity, userId: "test-user" }, { ...settings, emailTagKeys: ["OwnerEmail"], userIdTagKeys: ["username"] });
  for (const input of [[], [{ key: "Owner", value: identity.email }], [{ key: "OwnerEmail", value: "other-user@example.com" }], [{ key: "OwnerEmail", value: identity.email + ",other-user@example.com" }], [{ key: "username", value: "test" }], [{ key: "username", value: " test-user " }], [{ key: "OwnerEmail", value: identity.email }, { key: "username", value: "other-user" }], [{ key: "OwnerEmail", value: identity.email }, { key: "OwnerEmail", value: identity.email }]]) assert.equal(matchesEc2RebootOwnership(input, tags), false);
  assert.equal(matchesEc2RebootOwnership([{ key: "OwnerEmail", value: identity.email }, { key: "username", value: "test-user" }], tags), true);
  const missingId = ec2RebootOwnershipTags({ ...identity, userId: null }, { ...settings, userIdTagKeys: ["username"] });
  assert.equal(matchesEc2RebootOwnership([{ key: "username", value: "test-user" }], missingId), false);
});

test("session IAM conditions reject ownership conflicts and missing identities at dispatch time", () => {
  const ownershipSettings = { ...settings, emailTagKeys: ["CiscoMailAlias", "OwnerEmail"], userIdTagKeys: ["CiscoMailAlias", "username"] };
  const caller = { ...identity, userId: "test-user" };
  const policy = ec2RebootSessionPolicy(target, caller, ownershipSettings, "aws");
  assert.deepEqual(policy.Statement[1].Condition.StringEqualsIfExists, { "ec2:ResourceTag/CiscoMailAlias": [identity.email, "test-user"], "ec2:ResourceTag/OwnerEmail": [identity.email], "ec2:ResourceTag/username": ["test-user"] });
  assert.deepEqual(policy.Statement[2].Condition.Null, { "ec2:ResourceTag/CiscoMailAlias": "true", "ec2:ResourceTag/OwnerEmail": "true", "ec2:ResourceTag/username": "true" });
  const missing = ec2RebootSessionPolicy(target, { ...caller, userId: null }, ownershipSettings, "aws");
  assert.deepEqual(missing.Statement[1].Condition.Null, { "ec2:ResourceTag/username": "true" });
  const longSettings = { ...settings, emailTagKeys: Array.from({ length: 8 }, (_, i) => "x".repeat(120) + i) };
  assert.throws(() => createEc2RebootClients(configuration, longSettings, target, caller), /size limit/);
});

test("user-ID configuration requires exactly one explicit trusted identity mapping", () => {
  const env = { EC2_REBOOT_ENABLED: "true", EC2_REBOOT_PROFILES: "primary", EC2_REBOOT_ROLE_NAME: "example-reboot", EC2_REBOOT_OWNER_EMAIL_TAG_KEYS: "CiscoMailAlias,OwnerEmail", EC2_REBOOT_OWNER_USER_ID_TAG_KEYS: "CiscoMailAlias,username" };
  assert.throws(() => ec2RebootConfiguration(env, configuration), /trusted signed claim/);
  assert.throws(() => ec2RebootConfiguration({ ...env, EC2_REBOOT_USER_ID_CLAIM: "preferred_username", EC2_REBOOT_USER_ID_EMAIL_DOMAIN: "example.com" }, configuration));
  const configured = ec2RebootConfiguration({ ...env, EC2_REBOOT_USER_ID_EMAIL_DOMAIN: "example.com" }, configuration);
  assert.deepEqual(configured.emailTagKeys, ["CiscoMailAlias", "OwnerEmail"]);
  assert.deepEqual(configured.userIdTagKeys, ["CiscoMailAlias", "username"]);
});

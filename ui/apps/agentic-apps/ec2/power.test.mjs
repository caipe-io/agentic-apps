import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import test from "node:test";
import { canManageEc2Power, createEc2PowerRequests, ec2PowerConfiguration, ec2PowerSessionPolicy } from "./power.mjs";

const scope = { profile: "primary", accountId: "111111111111", region: "us-east-1", instanceId: "i-0123456789abcdef0" };
const configuration = {
  accounts: [{ profile: scope.profile, accountId: scope.accountId }],
  regions: [scope.region], partition: "aws", crossAccountRoleName: "example-read-only",
};
const settings = { enabled: true, profiles: ["primary"], roleName: "example-power", tagging: true };
const scopes = ["ec2:read", "ec2:power"];
const admin = { subject: "test-user", scopes, raw: { is_admin: true } };

function fixture() {
  let currentState = "running";
  let clock = 0;
  let tagValue = "Essential";
  let fail = false;
  const changes = [];
  const clientsFor = () => ({
    sts: { send: async () => ({ Account: scope.accountId }) },
    ec2: { send: async (command) => {
      const name = command.constructor.name;
      if (name === "DescribeInstancesCommand") return { Reservations: [{
        OwnerId: scope.accountId,
        Instances: [{ InstanceId: scope.instanceId, RootDeviceType: "ebs", State: { Name: currentState },
          Tags: [{ Key: "Priority", Value: tagValue }] }],
      }] };
      changes.push({ name, input: command.input });
      if (fail) throw new Error("example timeout");
      return {};
    } },
  });
  const inventory = {
    invalidateScope: () => {},
    read: async () => ({ accountId: scope.accountId, instances: [{ ...scope, state: currentState,
      tags: [{ key: "Priority", value: tagValue }] }] }),
  };
  const power = createEc2PowerRequests({ configuration, settings, clientsFor, inventory, now: () => clock, audit: () => {} });
  return {
    power, changes, setState: (value) => { currentState = value; }, expire: () => { clock += 120_001; },
    changeTag: () => { tagValue = "Critical"; }, fail: () => { fail = true; },
  };
}

const confirm = (approval) => ({ requestId: approval.requestId, confirmation: scope.instanceId });

test("power requires configuration for bounded accounts and a separate role", () => {
  assert.equal(ec2PowerConfiguration({}, configuration).enabled, false);
  for (const changes of [{ EC2_POWER_PROFILES: "unknown" }, { EC2_POWER_ROLE_NAME: "example-read-only" },
    { EC2_REBOOT_ROLE_NAME: "example-power" }]) assert.throws(() => ec2PowerConfiguration({
    EC2_POWER_ENABLED: "true", EC2_POWER_PROFILES: "primary", EC2_POWER_ROLE_NAME: "example-power", ...changes,
  }, configuration));
});

test("stops once despite two prepared requests, then resumes only from stopped", async () => {
  const { power, changes, setState } = fixture();
  const approvals = await Promise.all([1, 2].map(() => power.prepare({ ...scope, action: "stop" }, admin)));
  const results = await Promise.allSettled(approvals.map((approval) => power.confirm(confirm(approval), admin)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.deepEqual(changes, [{ name: "StopInstancesCommand", input: { InstanceIds: [scope.instanceId] } }]);
  await assert.rejects(power.prepare({ ...scope, action: "resume" }, admin));
  setState("stopped");
  assert.equal((await power.status(scope, admin)).state, "stopped");
  const resume = await power.prepare({ ...scope, action: "resume" }, admin);
  assert.equal((await power.confirm(confirm(resume), admin)).targetState, "running");
  assert.deepEqual(changes[1], { name: "StartInstancesCommand", input: { InstanceIds: [scope.instanceId] } });
});

test("rechecks administration, bound caller, expiration and live state", async () => {
  const { power, changes, expire, setState } = fixture();
  const approval = await power.prepare({ ...scope, action: "stop" }, admin);
  for (const identity of [{ ...admin, raw: {} }, { ...admin, raw: { is_admin: "true" } }, { ...admin, subject: "other-user" }]) {
    await assert.rejects(power.confirm(confirm(approval), identity));
  }
  await assert.rejects(power.confirm({ ...confirm(approval), confirmation: "wrong" }, admin));
  expire();
  await assert.rejects(power.confirm(confirm(approval), admin));
  const stale = await power.prepare({ ...scope, action: "stop" }, admin);
  setState("stopping");
  await assert.rejects(power.confirm(confirm(stale), admin));
  assert.deepEqual(changes, []);
});

test("reports a lost AWS response without retrying and checks live status separately", async () => {
  const { power, changes, fail, setState } = fixture();
  const approval = await power.prepare({ ...scope, action: "stop" }, admin);
  fail();
  assert.equal((await power.confirm(confirm(approval), admin)).status, "unverified");
  await assert.rejects(power.confirm(confirm(approval), admin));
  assert.equal(changes.length, 1);
  setState("stopped");
  assert.equal((await power.status(scope, admin)).state, "stopped");
});

test("AWS tag writes bind one enum value and refuse to overwrite a changed live tag", async () => {
  const { power, changes, changeTag } = fixture();
  const input = { ...scope, action: "tag", priority: "non-essential" };
  await assert.rejects(power.prepare({ ...input, priority: "arbitrary" }, admin));
  const stale = await power.prepare(input, admin);
  changeTag();
  await assert.rejects(power.confirm(confirm(stale), admin));
  const approval = await power.prepare(input, admin);
  assert.equal(approval.previousPriority, "Critical");
  await power.confirm(confirm(approval), admin);
  assert.deepEqual(changes, [{ name: "CreateTagsCommand", input: {
    Resources: [scope.instanceId], Tags: [{ Key: "Priority", Value: "Non-essential" }],
  } }]);
  assert.deepEqual(ec2PowerSessionPolicy(scope, "tag", "aws", "non-essential").Statement[1], {
    Effect: "Allow", Action: "ec2:CreateTags", Resource: "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0",
    Condition: { "ForAllValues:StringEquals": { "aws:TagKeys": ["Priority"] }, StringEquals: { "aws:RequestTag/Priority": "Non-essential" } },
  });
});

test("HTTP authorization rejects old hosts, readers and forged admin headers", { timeout: 10_000 }, async (t) => {
  const secret = "example-power-runtime-test-secret-12345";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: { ...process.env, NODE_ENV: "test", EC2_APP_PORT: "0", EC2_BACKGROUND_REFRESH_ENABLED: "false",
      EC2_AWS_ACCOUNT_LIST: "primary:111111111111", EC2_AWS_REGIONS: "us-east-1", EC2_POWER_ENABLED: "true",
      EC2_POWER_PROFILES: "primary", EC2_POWER_ROLE_NAME: "example-power", EC2_PRIORITY_AWS_TAG_ENABLED: "false",
      AGENTIC_APP_EC2_JWT_DISABLED: "false", AGENTIC_APP_TOKEN_SECRET: secret },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      const match = chunk.toString().match(/localhost:(\d+)/);
      if (match) resolve(match[1]);
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Runtime exited before readiness.")));
  });
  const token = (scp, isAdmin) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = encode({ alg: "HS256" }) + "." + encode({
      iss: "caipe-agentic-apps", aud: "agentic-app:ec2", app_id: "ec2", sub: "test-user",
      scp, is_admin: isAdmin, exp: Math.floor(Date.now() / 1000) + 60,
    });
    return signed + "." + createHmac("sha256", secret).update(signed).digest("base64url");
  };
  const post = (authorization, path = "/api/power-request", type = "application/json") => fetch("http://127.0.0.1:" + port + path, {
    method: "POST", body: JSON.stringify({ kind: "capability" }),
    headers: { authorization: authorization ? "Bearer " + authorization : "", "content-type": type, "x-caipe-roles": "admin" },
  });
  assert.equal((await post()).status, 401);
  assert.equal((await post(token(scopes))).status, 403);
  assert.equal((await post(token(scopes, false))).status, 403);
  assert.equal((await post(token(["ec2:power"], true))).status, 403);
  assert.equal((await post(token(["ec2:read"], true))).status, 403);
  assert.equal((await post(token(scopes, true), "/api/power-request", "text/plain")).status, 415);
  assert.deepEqual((await (await post(token(scopes, true))).json()).data, { profiles: ["primary"], tagging: false });
  assert.equal((await post(token(["ec2:agent:invoke"], true), "/api/stop-request")).status, 404);
});

test("an explicit subject allowlist grants power without the admin claim", () => {
  const allowed = { ...settings, subjects: ["sre-user"] };
  assert.equal(canManageEc2Power({ subject: "sre-user", scopes, raw: {} }, allowed), true);
  assert.equal(canManageEc2Power({ subject: "sre-user", scopes: ["ec2:read"], raw: {} }, allowed), false);
  assert.equal(canManageEc2Power({ subject: "other-user", scopes, raw: {} }, allowed), false);
  assert.equal(canManageEc2Power({ subject: "sre-user", scopes, raw: {} }, { ...allowed, enabled: false }), false);
  assert.deepEqual(ec2PowerConfiguration({ EC2_POWER_ENABLED: "true", EC2_POWER_PROFILES: "primary", EC2_POWER_ROLE_NAME: "example-power", EC2_POWER_ALLOWED_SUBJECTS: " a, b ,a" }, configuration).subjects, ["a", "b"]);
});

test("team members marked by the server can prepare and confirm a stop", async () => {
  const { power, changes } = fixture();
  const member = { subject: "team-member", scopes: ["ec2:read", "ec2:power"], raw: {} };
  await assert.rejects(power.prepare({ ...scope, action: "stop" }, member), /power access is required/);
  const approval = await power.prepare({ ...scope, action: "stop" }, { ...member, teamMember: true });
  await power.confirm(confirm(approval), { ...member, teamMember: true });
  assert.equal(changes.length, 1);
});

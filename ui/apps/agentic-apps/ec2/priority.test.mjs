import assert from "node:assert/strict";
import test from "node:test";
import { buildEc2PriorityReview, ec2PrioritySignal, parseEc2PriorityChange, validateEc2PriorityReview } from "./priority.mjs";

const configuration = {
  accounts: [{ profile: "primary", accountId: "111111111111" }],
  regions: ["us-east-1"],
  agentId: "example-agent",
};
const target = { profile: "primary", accountId: "111111111111", region: "us-east-1", instanceId: "i-0123456789abcdef0" };
const tag = (key, value) => ({ key, value });
const signal = (...tags) => ec2PrioritySignal({ tagCount: tags.length, tags });

test("priority candidates need unambiguous non-production tags", () => {
  assert.equal(signal(tag("Environment", "Sandbox")), "Environment tag indicates sandbox.");
  assert.equal(signal(tag("Environment", "test"), tag("Stage", "prod")), null);
  assert.equal(signal(tag("Environment", "lab"), tag("Priority", "Critical")), null);
  assert.equal(signal(tag("Environment", "dev"), tag("Priority", "Essential")), null);
  assert.equal(signal(tag("Name", "example-lab")), null);
  assert.equal(signal(tag("Environment", "constructor")), null);
  assert.equal(ec2PrioritySignal({ tags: [tag("Environment", "QA")], tagCount: 2 }), null);
});

test("label writes accept exact enumerated values and verified scope shape", () => {
  assert.deepEqual(parseEc2PriorityChange({ ...target, priority: "non-essential", revision: null }, configuration),
    { target, priority: "non-essential", revision: null });
  for (const input of [{ accountId: "222222222222" }, { region: "us-east-2" }, { priority: ["critical"] },
    { priority: "__proto__" }, { priority: null }, { revision: { $ne: null } }]) {
    assert.throws(() => parseEc2PriorityChange({ ...target, priority: "critical", revision: null, ...input }, configuration));
  }
});

test("agent recommendations are bound to the requested instance and account", () => {
  const plan = buildEc2PriorityReview(target, configuration);
  assert.match(plan.prompt, /read-only advisory triage/);
  assert.match(plan.prompt, /sts get-caller-identity/);
  assert.match(plan.prompt, /return exactly one final JSON object/);
  assert.ok(plan.prompt.includes(JSON.stringify(plan.responseFormat.schema)));
  assert.doesNotMatch(plan.prompt, /PublicIpAddress/);
  const assessment = { ...target, requestId: plan.requestId, recommendation: "unknown", observations: ["Workload purpose is unavailable."], nextCheck: "Check with the owner." };
  assert.deepEqual(validateEc2PriorityReview(JSON.stringify(assessment), plan), assessment);
  assert.deepEqual(validateEc2PriorityReview("Review result\n```json\n" + JSON.stringify(assessment) + "\n```", plan), assessment);
  assert.throws(() => validateEc2PriorityReview("Workload purpose is unavailable.", plan));
  for (const change of [{ requestId: "other-request" }, { instanceId: "i-abcdef01234567890" },
    { profile: "secondary" }, { accountId: "222222222222" }, { recommendation: "stop" }, { observations: [] }, { rawEvidence: "example" }]) {
    assert.throws(() => validateEc2PriorityReview({ ...assessment, ...change }, plan));
  }
});

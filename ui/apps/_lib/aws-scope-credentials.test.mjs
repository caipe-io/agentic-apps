import assert from "node:assert/strict";
import test from "node:test";
import { createAwsScopeCredentials } from "./aws-scope-credentials.mjs";

test("IRSA uses the paired projected token and assumes only a configured account role", () => {
  const calls = [], base = {};
  const providers = { fromTokenFile: (input) => { calls.push(input); return base; }, fromTemporaryCredentials: (input) => { calls.push(input); return {}; }, fromNodeProviderChain: () => { throw new Error("must not fall back"); } };
  const resolve = createAwsScopeCredentials({ partition: "aws", crossAccountRoleName: "example-read-only" }, providers, { region: "us-east-1", sessionName: "example-dashboard", env: { AWS_ROLE_ARN: "arn:aws:iam::111111111111:role/example-runtime", AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/example/token" } });
  const first = resolve({ profile: "primary", accountId: "222222222222" }); assert.equal(resolve({ profile: "alias", accountId: "222222222222" }), first);
  assert.equal(calls.length, 2); assert.equal(calls[1].masterCredentials, base); assert.equal(calls[1].params.RoleArn, "arn:aws:iam::222222222222:role/example-read-only");
});

test("partial IRSA configuration fails without trying another credential source", () => {
  assert.throws(() => createAwsScopeCredentials({}, {}, { sessionName: "example", region: "us-east-1", env: { AWS_ROLE_ARN: "example-role" } }), /both/);
});

test("tagged operation credentials retain their session policy and never share providers across callers", () => {
  const calls = [];
  const providers = { fromNodeProviderChain: () => ({}), fromTemporaryCredentials: (options) => { calls.push(options); return {}; } };
  const configuration = { partition: "aws", crossAccountRoleName: "example-reboot" };
  const scope = { accountId: "111111111111", region: "us-east-1" };
  for (const email of ["test-user@example.com", "other-user@example.com"]) {
    const sessionPolicy = { Version: "2012-10-17", Statement: [] };
    const sessionTags = [{ Key: "OwnerEmail", Value: email }];
    createAwsScopeCredentials(configuration, providers, { sessionName: "example-operation", env: {}, sessionPolicy, sessionTags })(scope);
    assert.deepEqual(calls.at(-1).params.Tags, sessionTags);
    assert.equal(calls.at(-1).params.Policy, JSON.stringify(sessionPolicy));
  }
  assert.equal(calls.length, 2);
});

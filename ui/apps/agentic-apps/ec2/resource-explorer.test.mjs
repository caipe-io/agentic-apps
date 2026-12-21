import assert from "node:assert/strict";
import test from "node:test";
import { renderCommandCenter } from "./command-center.mjs";
import { createResourceExplorerInventory, readResourceFilters, resourceExplorerScope } from "./resource-explorer.mjs";

const configuration = {
  accounts: [{ profile: "primary", accountId: "111111111111" }],
  regions: ["us-east-2"], partition: "aws",
};
const scope = resourceExplorerScope(configuration, {
  AWS_RESOURCE_EXPLORER_PROFILE: "primary", AWS_RESOURCE_EXPLORER_REGION: "us-east-1",
});
const instanceId = "i-0123456789abcdef0";

test("Resource Explorer is opt-in and only selects a deployment-configured account", () => {
  assert.equal(resourceExplorerScope(configuration, {}), null);
  assert.deepEqual(scope, { profile: "primary", accountId: "111111111111", region: "us-east-1" });
  assert.throws(() => resourceExplorerScope(configuration, {
    AWS_RESOURCE_EXPLORER_PROFILE: "unconfigured", AWS_RESOURCE_EXPLORER_REGION: "us-east-1",
  }));
});

test("filters accept documented input and reject scope overrides or query syntax", () => {
  assert.deepEqual(readResourceFilters(new URLSearchParams("query=example-lab&service=EC2&region=global&priority=non-essential&cursor=page-2")), {
    query: "example-lab", service: "ec2", region: "global", priority: "non-essential", cursor: "page-2",
  });
  for (const query of ["accountId=222222222222", "service=ec2&service=s3", "query=accountid%3A222222222222", "query=%22example", "region=us*",
    "service=ec2%2Cs3", "priority=constructor", "cursor=%0A"]) {
    assert.throws(() => readResourceFilters(new URLSearchParams(query)));
  }
});

test("browse and search are scoped, paginated, and expose only indexed inventory fields", async () => {
  const commands = [];
  const client = { send: async (command) => {
    commands.push(command);
    return {
      NextToken: "page-2", Count: { Complete: false }, Resources: [
        { Service: "ec2", Arn: "arn:aws:ec2:us-east-2:111111111111:instance/" + instanceId, OwningAccountId: scope.accountId,
          Region: "us-east-2", ResourceType: "ec2:instance", LastReportedAt: new Date("2026-01-01T00:00:00Z"),
          Properties: [{ Name: "tags", Data: [
            { Key: "Name", Value: "example-lab" }, { Key: "Priority", Value: "Non-essential" },
            { Key: "example-private-tag", Value: "example-private-value" },
          ] }] },
        { Service: "iam", Arn: "arn:aws:iam::111111111111:role/example", Region: "global", OwningAccountId: scope.accountId, ResourceType: "iam:role" },
        { Service: "s3", Arn: "arn:aws:s3:::example", Region: "us-east-2", OwningAccountId: "222222222222" },
      ],
    };
  } };
  const list = createResourceExplorerInventory(configuration, scope, { client });
  const browse = await list(readResourceFilters(new URLSearchParams("service=ec2&priority=non-essential")));
  assert.equal(commands[0].constructor.name, "ListResourcesCommand");
  assert.deepEqual(commands[0].input, {
    MaxResults: 50, NextToken: undefined, Filters: { FilterString: 'accountid:111111111111 service:ec2 tag:"Priority=Non-essential"' },
  });
  assert.equal(browse.nextToken, "page-2");
  assert.equal(browse.omitted, 1);
  assert.equal(browse.resources[0].priority, "Non-essential");
  assert.equal(browse.resources[0].instanceId, instanceId);
  assert.equal(browse.resources[1].tagsReported, false);
  assert.equal(browse.resources[1].region, "global");
  assert.doesNotMatch(JSON.stringify(browse), /example-private/);
  const search = await list(readResourceFilters(new URLSearchParams("query=example-lab&cursor=page-2")));
  assert.equal(commands[1].constructor.name, "SearchCommand");
  assert.equal(commands[1].input.QueryString, 'accountid:111111111111 "example-lab"');
  assert.equal(commands[1].input.NextToken, "page-2");
  assert.equal(search.limited, true);
});

test("the dashboard exposes the Resource Explorer only when configured and keeps Fleet overview", () => {
  const render = (resourceExplorer) => renderCommandCenter({
    basePath: "/apps/ec2", appPath: "/apps/ec2",
    configuration: { accounts: [{ profile: "primary", accountId: "111111111111", label: "Primary" }], regions: ["us-east-2"], agentId: "agent-ec2", powerProfiles: [], labelsEnabled: true, resourceExplorer, shutdown: { title: "Shutdown plan", stopDate: null, resumeDate: null } },
  });
  assert.doesNotMatch(render(false), /id="tab-explorer"/);
  assert.match(render(true), /<title>AWS Resource Dashboard<\/title>/);
  assert.match(render(true), /id="tab-explorer"[^>]*>\s*<span class="nav-label">Resource Explorer/);
  assert.match(render(true), /id="tab-overview"[^>]*>\s*<span class="nav-label">Fleet overview/);
});

test("Explorer suppresses owner tags on EKS nodes and clusters, preserving ordinary instances", async () => {
  const owner = { Key: "Owner", Value: "owner@example.org" };
  const entry = (service, id, tags) => ({
    Service: service, Arn: "arn:aws:" + service + ":us-east-2:" + scope.accountId + ":" + id,
    OwningAccountId: scope.accountId, Region: "us-east-2", Properties: [{ Name: "tags", Data: tags }],
  });
  const client = { send: async () => ({ Resources: [
    entry("ec2", "instance/" + instanceId, [owner, { Key: "aws:eks:cluster-name", Value: "primary" }]),
    entry("eks", "cluster/primary", [owner]),
    entry("ec2", "instance/i-00000001", [owner]),
  ] }) };
  const list = createResourceExplorerInventory({ ...configuration, ownerTagKeys: ["Owner"] }, scope, { client });
  const { resources } = await list(readResourceFilters(new URLSearchParams()));
  assert.deepEqual(resources.map((row) => row.owner), [null, null, owner.Value]);
});

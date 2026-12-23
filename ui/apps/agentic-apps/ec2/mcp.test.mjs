import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { assistantScope } from "./command-center.mjs";
import { EC2_MANIFEST } from "./manifest.mjs";
import { registerDashboardTools } from "./mcp.mjs";
import { noticeHistory } from "./notice-history.mjs";
import { sendWebexDirectMessage } from "./webex.mjs";

const accountId = "111111111111";
const region = "us-east-1";
const profile = "primary";
const viewer = "viewer@example.com";
const first = "i-12345678";
const key = accountId + ":" + region + ":" + first;
const scope = { accountId, region, profile };
const marker = { by: "operator@example.com", at: "2026-01-01T01:00:00Z" };

function snapshot() {
  const base = { ...scope, state: "running", pricing: { hourlyUsd: 1 }, workloadPriority: { value: "non-essential" },
    tags: [{ key: "Team", value: "Example" }, { key: "Other", value: "hidden-tag" }] };
  return {
    completedAt: marker.at, labelStatus: "ready", powerProfiles: [profile],
    scopes: [{ ...scope, status: "ready" }, { ...scope, region: "us-west-2", status: "stale", error: "hidden-error" }],
    ownerTagKeys: ["Owner"], ownerAliasTagKeys: ["Alias"],
    instances: [
      { ...base, instanceId: first, name: "example-vm", usage: { days: 10, avgCpu: 1 },
        workloadLabels: { ownerEmail: viewer, notice: marker, lifecycle: "delete" } },
      { ...base, instanceId: "i-12345679", name: "worker", ownerExclusion: "EKS node", pricing: null },
      { ...base, instanceId: "i-12345680", tags: [{ key: "Alias", value: "second" }],
        workloadLabels: { ownerReply: { ...marker, decision: "stop", reason: "hidden-reason" } } },
      { ...base, instanceId: "i-12345681", state: "stopped", workloadPriority: { value: "essential" },
        workloadLabels: { ownerReply: { ...marker, decision: "keep" } } },
    ],
    volumes: [{ ...scope, volumeId: "vol-12345678", state: "available" }], addresses: [],
    findings: [{ resource: { ...scope, resourceId: first }, kind: "idle", savingsUsd: 730, evidence: ["Low CPU"] }],
  };
}

async function tools(t, overrides = {}) {
  const server = new McpServer({ name: "example", version: "1" });
  registerDashboardTools(server, { snapshot, accounts: [scope], viewer, ownerEmailDomains: ["example.com"],
    dashboardUrl: "/apps/ec2", history: noticeHistory(null, "aws"), ...overrides });
  const client = new Client({ name: "example", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  return async (name, args = {}, invalid = false) => {
    const response = await client.callTool({ name, arguments: args });
    if (invalid) return assert.equal(response.isError, true);
    assert.ok(!response.isError, JSON.stringify(response.content));
    assert.doesNotMatch(JSON.stringify(response), /hidden-(tag|reason|error)/);
    return response.structuredContent;
  };
}

test("workspace selection, exclusions, viewer and cost use dashboard semantics", async (t) => {
  const call = await tools(t);
  const filters = { state: "running", priority: "non-essential", excludeEks: true };
  const result = await call("search_resources", { filters, limit: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.nextOffset, 1);
  assert.equal(result.inventory.incompleteScopes, 1);
  assert.equal(result.resources[0].key, key);
  const next = await call("search_resources", { filters, offset: 1 });
  assert.equal(next.resources[0].ownerEmail, "second@example.com");
  assert.equal(next.nextOffset, null);
  for (const filter of [{ scope: "mine" }, { selectedKeys: [key] }, { lifecycle: "delete" },
    { visibleKeys: [key] }, { stage: "notified" }, { query: "example-vm" }, { decision: "pending" }]) {
    assert.deepEqual((await call("search_resources", { filters: filter })).resources.map((row) => row.key), [key]);
  }
  assert.equal((await call("search_resources", { filters: { visibleKeys: [] } })).total, 0);
  assert.equal((await call("search_resources", { filters: { ...filters, excludeKeys: [key] } })).total, 1);
  assert.equal((await call("get_team_resources", { filters: { team: "EXAMPLE", excludeNames: ["work*"] } })).total, 2);
  const costs = await call("get_cost_summary", { filters: { state: "running" } });
  assert.equal(costs.estimatedMonthlyUsd, 1460);
  assert.equal(costs.unpriced, 1);
  assert.equal((await call("get_inventory_status")).scopes[1].status, "stale");
  await call("search_resources", { filters: { viewer: "other@example.com" } }, true);
  await call("search_resources", { limit: 26 }, true);
  await call("get_resource_details", { filters: {} }, true);
  await call("get_team_resources", { filters: {} }, true);
});

test("plan, owner responses, findings and instance links preserve evidence boundaries", async (t) => {
  const call = await tools(t);
  const { totals } = await call("get_shutdown_plan");
  assert.equal(totals.confirmed, 1);
  assert.equal(totals.awaiting, 1);
  assert.equal((await call("get_owner_responses")).total, 2);
  const result = await call("get_resource_details", { filters: { resourceId: first } });
  assert.equal(result.resources[0].url, "/apps/ec2?q=" + first);
  assert.equal(result.resources[0].cpu.avgCpu, 1);
  assert.equal((await call("get_waste_findings")).resources[0].findings[0].kind, "idle");
  const history = await call("get_notification_history", { filters: { resourceId: first } });
  assert.equal(history.history.status, "disabled");
  assert.deepEqual(history.resources[0].notice, marker);
});

test("Webex acceptance preserves original recipient and limits receipt keys to queried resources", async (t) => {
  const recipient = "previous@example.com";
  let saved;
  const collection = {
    async insertOne(doc) { saved = doc; },
    find(filter) {
      assert.deepEqual(filter, { partition: "aws", keys: { $in: [key] } });
      return { sort: () => ({ limit: () => ({ toArray: async () => [saved] }) }) };
    },
  };
  const history = noticeHistory(collection, "aws");
  const messageId = await sendWebexDirectMessage({ token: "example" }, { toPersonEmail: recipient, markdown: "private-body" },
    async () => Response.json({ id: "example-id" }));
  const rows = [first, "i-22222222"].map((resourceId) => ({ target: { ...scope, resourceId } }));
  assert.equal(await history.record({ rows, by: marker.by, recipient, messageId }), "recorded");
  const call = await tools(t, { history });
  const result = await call("get_notification_history", { filters: { resourceId: first } });
  assert.equal(result.resources[0].ownerEmail, viewer);
  assert.equal(result.history.receipts[0].recipient, recipient);
  assert.equal(result.history.receipts[0].messageId, "example-id");
  assert.deepEqual(result.history.receipts[0].keys, [key]);
  assert.doesNotMatch(JSON.stringify(saved), /private-body/);
});

test("context stays within the host limit without silently shortening selections", () => {
  const selected = new Set([key]);
  const view = { selected, filters: { state: "running", team: "", excludeKeys: [] }, count: 3 };
  const context = assistantScope("workspace", view, null, snapshot());
  assert.deepEqual(context.selectedKeys, [key]);
  assert.deepEqual(context.filters, { state: "running" });
  for (let i = 0; i < 200; i++) selected.add(key + i);
  const large = assistantScope("workspace", { ...view, count: 220 }, null, snapshot());
  assert.ok(large.selectionIncomplete);
  assert.equal(large.selectedKeys, undefined);
  assert.ok(JSON.stringify(large).length < 2048);
  const all = assistantScope("workspace", { ...view, count: selected.size }, null, snapshot());
  assert.ok(all.allMatchingSelected);
  assert.deepEqual(all.filters, context.filters);
});

test("signed HTTP MCP endpoint enforces app read access and both allowlists", { timeout: 15000 }, async (t) => {
  const secret = "example-dashboard-runtime-test-secret";
  const child = spawn(process.execPath, ["server.mjs"], { cwd: new URL(".", import.meta.url), env: {
    NODE_ENV: "production", EC2_APP_PORT: "0", EC2_BACKGROUND_REFRESH_ENABLED: "false",
    EC2_AWS_ACCOUNT_LIST: "primary:111111111111", EC2_AWS_REGIONS: region, AGENTIC_APP_TOKEN_SECRET: secret,
    AWS_EC2_METADATA_DISABLED: "true",
  }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stderr = "";
  child.stderr.on("data", (value) => { stderr += value; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (value) => { const match = value.toString().match(/localhost:(\d+)/); if (match) resolve(match[1]); });
    child.once("error", reject);
    child.once("exit", () => reject(new Error(stderr)));
  });
  const url = new URL("http://127.0.0.1:" + port + "/mcp");
  const token = (scp, claims = {}) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = encode({ alg: "HS256" }) + "." + encode({ iss: "caipe-agentic-apps", aud: "agentic-app:ec2",
      app_id: "ec2", sub: "test-user", scp, exp: Math.floor(Date.now() / 1000) + 60, ...claims });
    return "Bearer " + input + "." + createHmac("sha256", secret).update(input).digest("base64url");
  };
  const status = async (authorization) => (await fetch(url, { method: "POST", headers: { authorization } })).status;
  assert.equal(await status("Bearer invalid"), 401);
  assert.equal(await status(token(["ec2:agent:invoke"])), 403);
  assert.equal(await status(token(["ec2:read"], { sub: "" })), 403);
  assert.equal(await status(token(["ec2:read"], { app_id: "other" })), 401);
  const client = new Client({ name: "example", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: token(["ec2:read"]) } } }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.equal(names.length, 9);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  for (const file of ["dashboard-mcp-server.yaml", "agent.yaml"]) {
    const yaml = readFileSync(new URL("deploy/caipe/" + file, import.meta.url), "utf8");
    const declared = [...yaml.matchAll(/^\s+- ((?:search|get)_\w+)$/gm)].map((match) => match[1]);
    assert.deepEqual(declared.sort(), names);
  }
  const policy = EC2_MANIFEST.access.policyActions.find((action) => action.path === "/mcp");
  assert.deepEqual(policy.requiredScopes, ["ec2:read"]);
  const before = await client.callTool({ name: "get_inventory_status", arguments: {} });
  assert.equal(before.structuredContent.scopes[0].status, "pending");
  assert.equal(before.structuredContent.refreshing, false);
  const bad = await client.callTool({ name: "send_message", arguments: {} });
  assert.ok(bad.isError);
});

test("a repeated ID across accounts stays ambiguous until the caller narrows the scope", async (t) => {
  const data = snapshot();
  data.instances.push({ ...data.instances[0], accountId: "222222222222", profile: "secondary" });
  const call = await tools(t, { snapshot: () => data });
  const ambiguous = await call("get_resource_details", { filters: { resourceId: first } });
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.total, 2);
  const exact = await call("get_resource_details", { filters: { resourceId: first, accountId, region } });
  assert.equal(exact.total, 1);
  assert.equal(exact.resources[0].key, key);
});

test("missing identity and receipt failures do not imply no matches or no messages", async (t) => {
  const unavailable = () => { throw new Error("hidden-error"); };
  const history = noticeHistory({ insertOne: unavailable, find: unavailable }, "aws");
  assert.equal(await history.record({ rows: [{ target: { ...scope, resourceId: first } }], by: marker.by,
    recipient: viewer, messageId: "example-id" }), "unavailable");
  const call = await tools(t, { viewer: null, history });
  await call("search_resources", { filters: { scope: "mine" } }, true);
  const result = await call("get_notification_history", { filters: { resourceId: first } });
  assert.equal(result.history.status, "unavailable");
  assert.deepEqual(result.resources[0].notice, marker);
  assert.equal(result.inventory.partial, true);
});

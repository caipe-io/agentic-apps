#!/usr/bin/env node

import { createServer } from "node:http";
import { MongoClient } from "mongodb";
import { readInfrastructureSourceConfiguration } from "../../_lib/infrastructure-source-config.mjs";
import { createRequiredAgenticAppJwtVerifier } from "../../_lib/jwt-verify.mjs";
import { authorizeAgenticAppRuntimeRequest } from "../../_lib/runtime-authorization.mjs";
import { resolveAgenticAppRuntimeBasePath, resolveAgenticAppSurface } from "../../_lib/runtime-base-path.mjs";
import { renderEc2Dashboard } from "./dashboard.mjs";
import { ec2Configuration, resolveEc2Scope } from "./inventory.mjs";
import { buildEc2AnomalyRequest } from "./anomalies.mjs";
import { createAwsInventoryService } from "./sdk-inventory.mjs";
import { canManageEc2Power, createEc2PowerRequests, ec2PowerConfiguration, Ec2PowerError } from "./power.mjs";
import { EC2_POWER_SCOPE } from "./power-contract.mjs";
import { createEc2RebootRequests, ec2RebootCaller, ec2RebootConfiguration, ec2RebootOwnershipTags, EC2_REBOOT_SCOPE } from "./reboot.mjs";
import { buildEc2PriorityReview, EC2_PRIORITY_WRITE_SCOPE, parseEc2PriorityChange } from "./priority.mjs";
import { createEc2PriorityStore, StalePriorityError } from "./priority-store.mjs";
import { createResourceExplorerInventory, readResourceFilters, resourceExplorerScope } from "./resource-explorer.mjs";

const configuration = { ...ec2Configuration(), infrastructureSources: readInfrastructureSourceConfiguration() };
const inventory = createAwsInventoryService(configuration);
const explorerScope = resourceExplorerScope(configuration);
const explorer = explorerScope && createResourceExplorerInventory(configuration, explorerScope);
const priorityMongo = process.env.EC2_PRIORITY_MONGODB_URI
  ? new MongoClient(process.env.EC2_PRIORITY_MONGODB_URI, { serverSelectionTimeoutMS: 3_000, socketTimeoutMS: 5_000 })
  : null;
const priorities = priorityMongo && createEc2PriorityStore(
  priorityMongo.db(process.env.EC2_PRIORITY_MONGODB_DATABASE || "ec2_dashboard").collection("workload_priorities"),
  configuration.partition,
);
const priorityEditors = new Set((process.env.EC2_PRIORITY_ALLOWED_SUBJECTS || "")
  .split(",").map((subject) => subject.trim()).filter(Boolean));
const powerSettings = ec2PowerConfiguration(process.env, configuration);
const power = createEc2PowerRequests({ configuration, settings: powerSettings, inventory });
const rebootSettings = ec2RebootConfiguration(process.env, configuration);
const reboots = createEc2RebootRequests({ configuration, settings: rebootSettings, inventory });
const configuredBasePath = String(process.env.EC2_APP_BASE_PATH || "/apps/ec2").replace(/\/+$/, "");
const verifier = createRequiredAgenticAppJwtVerifier({ appId: "ec2", disabled: process.env.AGENTIC_APP_EC2_JWT_DISABLED === "true" });

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://localhost");
  if (["/health/live", "/health/ready", "/healthz"].includes(url.pathname)) {
    sendJson(response, 200, { ok: true, app: "ec2", dataSource: "aws-sdk", investigations: "mcp-aws-via-agent", agentId: configuration.agentId });
    return;
  }
  if (verifier) {
    const verified = await verifier(request.headers);
    if (!verified.ok) { sendJson(response, verified.status, { error: "unauthorized" }); return; }
    request.caipeIdentity = verified.identity;
  }
  const invokeScopes = {
    "/api/reboot-request": EC2_REBOOT_SCOPE,
    "/api/power-request": EC2_POWER_SCOPE,
    "/api/workload-priority": EC2_PRIORITY_WRITE_SCOPE,
  };
  const invokeScope = Object.hasOwn(invokeScopes, url.pathname) ? invokeScopes[url.pathname] : "ec2:agent:invoke";
  const authorization = authorizeAgenticAppRuntimeRequest({ identity: request.caipeIdentity, appId: "ec2", method: request.method, readScope: "ec2:read", invokeScope, allowDevelopmentBypass: verifier === null });
  if (!authorization.ok) { sendJson(response, authorization.status, { error: authorization.error, requiredScope: authorization.requiredScope }); return; }

  const readRequest = ["GET", "HEAD"].includes(request.method);
  if (url.pathname === "/api/context" && readRequest) {
    sendJson(response, 200, { version: "1.0", appId: "ec2", route: configuredBasePath, title: "AWS Resource Dashboard", agentId: configuration.agentId, mcpServerId: "mcp-aws", domainAnswersRequireMcp: true, suggestedPrompts: ["Which instances should I investigate for cost savings?", "Show the OS and tags for the selected instance.", "Compare instance sizes using current AWS pricing."] });
  } else if (url.pathname === "/api/reboot-capability" && readRequest) {
    const caller = ec2RebootCaller(request.caipeIdentity, rebootSettings);
    sendJson(response, 200, { success: true, data: { allowed: Boolean(caller), profiles: caller ? rebootSettings.profiles : [], ownershipTags: caller ? ec2RebootOwnershipTags(caller, rebootSettings) : [] } });
  } else if (url.pathname === "/api/reboot-request" && request.method === "POST") {
    if (!ec2RebootCaller(request.caipeIdentity, rebootSettings)) { sendJson(response, 403, { success: false, error: "Instance reboot is not enabled for this caller." }); return; }
    try {
      const input = await readJsonBody(request, 4096);
      let data;
      if (input.kind === "prepare") data = await reboots.prepare(input, request.caipeIdentity);
      else if (input.kind === "confirm") data = await reboots.confirm(input, request.caipeIdentity);
      else throw new Error("Unknown instance reboot request.");
      sendJson(response, 200, { success: true, data });
    } catch (error) {
      console.warn("[ec2-reboot] Request rejected", { subject: request.caipeIdentity.subject, error: error?.name || "Error" });
      sendJson(response, 400, { success: false, error: error instanceof Error ? error.message.slice(0, 500) : "Instance reboot request failed." });
    }
  } else if (url.pathname === "/api/power-request" && request.method === "POST") {
    await handlePowerRequest(request, response);
  } else if (url.pathname === "/api/workload-priority" && request.method === "POST") {
    await handlePriorityRequest(request, response);
  } else if (url.pathname === "/api/config" && readRequest) {
    sendJson(response, 200, { success: true, data: configuration });
  } else if (url.pathname === "/api/resources" && readRequest) {
    if (!explorer) return sendJson(response, 404, { success: false, error: "Resource Explorer is not configured." });
    let filters;
    try {
      filters = readResourceFilters(url.searchParams);
    } catch (error) {
      return sendJson(response, 400, { success: false, error: error.message });
    }
    try {
      sendJson(response, 200, { success: true, data: await explorer(filters) });
    } catch (error) {
      console.warn("[resource-explorer] Inventory request failed", { error: error?.name || "Error" });
      const invalidPage = filters.cursor && error?.name === "ValidationException";
      const message = invalidPage ? "This index page is unavailable. Apply the filters again to restart the results." : "Resource Explorer could not load this inventory. Check the configured view or retry.";
      sendJson(response, invalidPage ? 400 : 502, { success: false, error: message });
    }
  } else if (url.pathname === "/api/cache-status" && readRequest) {
    sendJson(response, 200, { success: true, data: inventory.cacheStatus() });
  } else if (["/api/inventory", "/api/instance"].includes(url.pathname) && readRequest) {
    try {
      const scope = resolveEc2Scope({ profile: url.searchParams.get("profile") ?? "", region: url.searchParams.get("region") }, configuration);
      const cursor = url.searchParams.get("cursor") || "";
      const instanceId = url.pathname === "/api/instance" ? url.searchParams.get("instanceId") || "" : "";
      if (cursor.length > 8192 || /[\u0000-\u001f]/.test(cursor)) throw new Error("Invalid AWS pagination token.");
      if (url.pathname === "/api/instance" && !/^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/.test(instanceId)) throw new Error("Choose a valid instance ID.");
      const snapshot = await inventory.read(scope, { cursor, instanceId, refresh: url.searchParams.get("refresh") === "1" });
      const data = { ...snapshot, priorityStatus: "disabled" };
      if (priorities) {
        try {
          data.instances = await priorities.list(snapshot.instances);
          data.priorityStatus = "ready";
        } catch (error) {
          console.warn("[ec2-priority] Label read failed", { error: error?.name || "Error" });
          data.priorityStatus = "unavailable";
        }
      }
      sendJson(response, 200, { success: true, data });
    } catch (error) {
      console.error("[ec2] AWS inventory request failed", { profile: url.searchParams.get("profile"), region: url.searchParams.get("region"), error: error instanceof Error ? error.name : "UnknownError" });
      sendJson(response, 400, { success: false, error: error instanceof Error ? error.message.slice(0, 500) : "AWS inventory unavailable." });
    }
  } else if (["/api/anomaly-request", "/api/inventory-request"].includes(url.pathname) && request.method === "POST") {
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 32_768) throw new Error("Request too large.");
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (input?.kind === "priority" && url.pathname === "/api/anomaly-request") {
        sendJson(response, 200, { success: true, data: buildEc2PriorityReview(input, configuration) });
      } else {
        if (input?.kind !== "anomalies") throw new Error("Inventory now uses the AWS SDK. Reload the dashboard.");
        const scope = resolveEc2Scope(input, configuration);
        sendJson(response, 200, { success: true, data: { ...buildEc2AnomalyRequest(input, scope), agentId: configuration.agentId } });
      }
    } catch (error) {
      sendJson(response, 400, { success: false, error: error instanceof Error ? error.message : "Invalid inventory request." });
    }
  } else if ((url.pathname === "/" || url.pathname === "/dashboard") && readRequest) {
    const basePath = resolveAgenticAppRuntimeBasePath(request.headers, configuredBasePath, "ec2");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    const appPath = explorerScope && url.searchParams.get("__grid_app_alias") === "aws-resources"
      ? "/apps/aws-resources" : configuredBasePath;
    response.end(renderEc2Dashboard({ basePath, appPath, compact: resolveAgenticAppSurface(request.headers) === "hosted", configuration: { ...configuration, powerEnabled: powerSettings.enabled, rebootEnabled: rebootSettings.enabled, resourceExplorer: explorerScope && { ...explorerScope, detailRegions: configuration.regions } } }));
  } else {
    sendJson(response, 404, { error: "not_found" });
  }
});

let stopBackgroundRefresh;
server.listen(Number(process.env.EC2_APP_PORT || "3043"), () => {
  console.log(`AWS Resource Dashboard listening on http://localhost:${server.address().port}`);
  if (configuration.backgroundRefreshEnabled) stopBackgroundRefresh = inventory.startBackgroundRefresh({ onRefresh: (status) => console.log("[ec2] Background cache refresh", { completedScopes: status.completedScopes, totalScopes: status.totalScopes, failures: status.failures, nextRefreshAt: status.nextRefreshAt }) });
});
server.on("close", () => {
  stopBackgroundRefresh?.();
  void priorityMongo?.close();
});

async function handlePowerRequest(request, response) {
  const caller = request.caipeIdentity;
  if (!canManageEc2Power(caller, powerSettings)) {
    sendJson(response, 403, { success: false, error: "Grid administrator access is required." });
    return;
  }
  if (!hasJsonContentType(request)) {
    sendJson(response, 415, { success: false, error: "Send a JSON power request." });
    return;
  }
  let input;
  try { input = await readJsonBody(request, 4096); }
  catch {
    sendJson(response, 400, { success: false, error: "Invalid power request." });
    return;
  }
  try {
    let data;
    switch (input.kind) {
      case "capability": data = { profiles: powerSettings.profiles, tagging: powerSettings.tagging }; break;
      case "prepare": data = await power.prepare(input, caller); break;
      case "confirm": data = await power.confirm(input, caller); break;
      case "status": data = await power.status(input, caller); break;
      default: throw new Ec2PowerError("Unknown power request.");
    }
    sendJson(response, 200, { success: true, data });
  } catch (error) {
    // AWS errors can expose IAM and network internals. This endpoint reports verified outcomes.
    console.warn("[ec2-power] Request rejected", { kind: typeof input.kind === "string" ? input.kind.slice(0, 20) : "", error: error?.name || "Error" });
    const knownInput = ["capability", "prepare", "confirm", "status"].includes(input.kind);
    sendJson(response, knownInput ? 409 : 400, {
      success: false, error: error instanceof Ec2PowerError ? error.message : "AWS could not verify this request. Check live state and open the action again.",
    });
  }
}

function hasJsonContentType(request) {
  return request.headers["content-type"]?.split(";")[0].trim().toLowerCase() === "application/json";
}

async function handlePriorityRequest(request, response) {
  const identity = request.caipeIdentity;
  if (!identity?.scopes?.includes("ec2:read") || !priorityEditors.has(identity.subject)) {
    sendJson(response, 403, { success: false, error: "Your app access does not include priority editing." });
    return;
  }
  if (!hasJsonContentType(request)) {
    sendJson(response, 415, { success: false, error: "Send a JSON priority request." });
    return;
  }
  if (!priorities) {
    sendJson(response, 503, { success: false, error: "Shared priority storage is unavailable." });
    return;
  }
  let change;
  try {
    const input = await readJsonBody(request, 4096);
    if (input.kind === "capability") {
      sendJson(response, 200, { success: true });
      return;
    }
    change = parseEc2PriorityChange(input, configuration);
  } catch (error) {
    sendJson(response, 400, { success: false, error: error instanceof SyntaxError ? "Invalid JSON priority request." : error.message });
    return;
  }
  try {
    const { target } = change;
    const scope = resolveEc2Scope(target, configuration);
    const data = await inventory.read(scope, { instanceId: target.instanceId, refresh: true });
    if (data.accountId !== target.accountId || !data.instances.some((row) => row.instanceId === target.instanceId)) {
      sendJson(response, 404, { success: false, error: "The instance could not be verified in this AWS account and region." });
      return;
    }
    const label = await priorities.save({ ...change, subject: identity.subject });
    console.info("[ec2-priority] Shared priority updated", {
      accountId: target.accountId, region: target.region, instanceId: target.instanceId,
      priority: change.priority, decisionId: identity.decisionId,
    });
    sendJson(response, 200, { success: true, data: label });
  } catch (error) {
    if (error instanceof StalePriorityError) {
      sendJson(response, 409, { success: false, error: "The priority changed. Reload the instance and try again." });
      return;
    }
    console.warn("[ec2-priority] Label save failed", { error: error?.name || "Error" });
    sendJson(response, 503, { success: false, error: "Could not verify the instance or save its priority. Try again." });
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request, limit) {
  let bytes = 0; const chunks = [];
  for await (const chunk of request) { bytes += chunk.length; if (bytes > limit) throw new Error("Request too large."); chunks.push(chunk); }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a request object.");
  return value;
}

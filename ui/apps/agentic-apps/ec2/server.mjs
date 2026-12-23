#!/usr/bin/env node

import { handleAppMcpRequest } from "../../_lib/app-mcp-server.mjs";
import { registerDashboardTools } from "./mcp.mjs";
import { noticeHistory } from "./notice-history.mjs";
import { createServer } from "node:http";
import { MongoClient } from "mongodb";
import { correlateInfrastructureSource } from "../../_lib/infrastructure-sources.mjs";
import { readInfrastructureSourceConfiguration } from "../../_lib/infrastructure-source-config.mjs";
import { createRequiredAgenticAppJwtVerifier } from "../../_lib/jwt-verify.mjs";
import { authorizeAgenticAppRuntimeRequest } from "../../_lib/runtime-authorization.mjs";
import { resolveAgenticAppRuntimeBasePath, resolveAgenticAppSurface } from "../../_lib/runtime-base-path.mjs";
import { ec2Configuration, resolveEc2Scope } from "./inventory.mjs";
import { buildEc2AnomalyRequest } from "./anomalies.mjs";
import { createAwsInventoryService, createAwsScopeClients } from "./sdk-inventory.mjs";
import { createFleetScan } from "./fleet-scan.mjs";
import { ownerExclusion, canEditEc2Labels, createEc2LabelStore, EC2_LIFECYCLES, normalizeOwnerEmail, parseEc2LabelBatch, parseOwnerAliasTagKeys, parseOwnerEmailDomains, parseOwnerNotice, parseOwnerReply, parseTeamOwners, resourceKind, resourceOwnerEmail, StaleLabelError } from "./labels.mjs";
import { proposeLabels, WASTE_RULES } from "./waste.mjs";
import { createTeamMembership, parseEditorTeams } from "./teams.mjs";
import { renderCommandCenter } from "./command-center.mjs";
import { ec2ShutdownConfiguration } from "./views/shutdown.mjs";
import { sendWebexDirectMessage, webexBotConfiguration, WebexSendError } from "./webex.mjs";
import { canManageEc2Power, createEc2PowerRequests, ec2PowerConfiguration, Ec2PowerError } from "./power.mjs";
import { EC2_POWER_SCOPE } from "./power-contract.mjs";
import { createEc2RebootRequests, ec2RebootCaller, ec2RebootConfiguration, ec2RebootOwnershipTags, EC2_REBOOT_SCOPE } from "./reboot.mjs";
import { buildEc2PriorityReview, EC2_PRIORITY_WRITE_SCOPE, parseEc2PriorityChange } from "./priority.mjs";
import { createEc2PriorityStore, StalePriorityError } from "./priority-store.mjs";
import { createResourceExplorerInventory, readResourceFilters, resourceExplorerScope } from "./resource-explorer.mjs";
import { createEc2TagLabelStores, createEc2TagWriter, ec2LabelTagConfiguration, labelAccountWritable, labelTagKeys, labelWriteError } from "./tag-labels.mjs";
import { createTeamSettings, validateTeamSettings, canManageTeamSettings, SettingsConflict } from "./team-settings.mjs";
import { ownerMessages } from "./notices.mjs";

const configuration = { ...ec2Configuration(), infrastructureSources: readInfrastructureSourceConfiguration() };
const inventory = createAwsInventoryService(configuration);
const explorerScope = resourceExplorerScope(configuration);
const explorer = explorerScope && createResourceExplorerInventory(configuration, explorerScope);
const priorityMongo = process.env.EC2_PRIORITY_MONGODB_URI
  ? new MongoClient(process.env.EC2_PRIORITY_MONGODB_URI, { serverSelectionTimeoutMS: 3_000, socketTimeoutMS: 5_000 })
  : null;
const labelDatabase = priorityMongo?.db(process.env.EC2_PRIORITY_MONGODB_DATABASE || "ec2_dashboard");
const history = noticeHistory(labelDatabase?.collection("owner_notice_receipts"), configuration.partition);
const fleet = createFleetScan(configuration, { inventory, clientsForScope: createAwsScopeClients(configuration) });
// EC2_LABEL_STORE=tags keeps labels as AWS tags on the resources, so every deployment that scans the
// same accounts shows the same labels. Otherwise labels live in this deployment's database.
const labelTags = ec2LabelTagConfiguration(process.env, configuration);
const tagWriter = labelTags.enabled && labelTags.roleName ? createEc2TagWriter(configuration, labelTags) : null;
// With EC2_LABEL_TAG_ACCOUNTS, accounts without the tag-only role are read-only for labels.
const labelAccountError = (target) => labelTags.enabled && !labelAccountWritable(labelTags, target)
  ? "Labels can't be saved in " + (target.profile || target.accountId) + " yet: the account has no label role." : null;
const labelAccounts = labelTags.enabled && labelTags.accounts ? configuration.accounts.filter((account) => labelAccountWritable(labelTags, account)).map((account) => account.profile) : null;
const tagStores = labelTags.enabled ? createEc2TagLabelStores({ keys: labelTags.keys, ownerKey: labelTags.ownerKey, teamProfiles: labelTags.teamProfiles, writer: tagWriter, fleet }) : null;
const priorities = tagStores ? tagStores.priorities : labelDatabase && createEc2PriorityStore(labelDatabase.collection("workload_priorities"), configuration.partition);
const labels = tagStores ? tagStores.labels : labelDatabase && createEc2LabelStore(labelDatabase.collection("workload_labels"), configuration.partition);
const priorityEditors = new Set((process.env.EC2_PRIORITY_ALLOWED_SUBJECTS || "")
  .split(",").map((subject) => subject.trim()).filter(Boolean));
// Members of these Grid teams may save labels and use Stop/Start where those are enabled.
const editorTeams = parseEditorTeams(process.env.EC2_EDITOR_TEAMS);
if (editorTeams.length && !priorityMongo) throw new Error("EC2_EDITOR_TEAMS requires EC2_PRIORITY_MONGODB_URI to read Grid teams.");
const gridDatabase = editorTeams.length ? priorityMongo.db(process.env.EC2_GRID_MONGODB_DATABASE || "caipe") : null;
const teamMembership = createTeamMembership(gridDatabase, editorTeams);
const settingsTeams = parseEditorTeams(process.env.EC2_TEAM_SETTINGS_TEAMS);
if (settingsTeams.some((slug) => !editorTeams.includes(slug))) {
  throw new Error("EC2_TEAM_SETTINGS_TEAMS must be a subset of EC2_EDITOR_TEAMS.");
}
// Use the signed subject and Grid membership records. A resource Team tag grants no access.
const settingsMembership = settingsTeams.length === editorTeams.length
  ? teamMembership : createTeamMembership(gridDatabase, settingsTeams);
const shutdownSettings = ec2ShutdownConfiguration(process.env);
const ownerEmailDomains = parseOwnerEmailDomains(process.env.EC2_OWNER_EMAIL_DOMAINS);
const defaultTeams = parseTeamOwners(process.env.EC2_TEAM_OWNERS, ownerEmailDomains);
const settingsId = process.env.EC2_TEAM_SETTINGS_ID?.trim();
const teamSettings = labelDatabase && settingsId
  ? createTeamSettings(labelDatabase.collection("team_settings"), settingsId, defaultTeams, ownerEmailDomains) : null;
// Mail-alias tag keys (EC2_OWNER_ALIAS_TAG_KEYS, none by default) hold the owner's alias; "jdoe" becomes jdoe@<first owner email domain>.
const ownerAliasTagKeys = parseOwnerAliasTagKeys(process.env.EC2_OWNER_ALIAS_TAG_KEYS);
// Owner notices are sent as this Webex bot (EC2_WEBEX_BOT_TOKEN, a secret); unset hides the action.
const webexBot = webexBotConfiguration(process.env);
const dashboardUrl = String(process.env.EC2_DASHBOARD_URL || "").trim();
if (dashboardUrl && !/^https:\/\/[^\s"'<>]+$/.test(dashboardUrl)) throw new Error("EC2_DASHBOARD_URL must be an https URL.");
// Label writes are on where the host grants ec2:priority:write (preview). The host signs that
// scope only on the save request, so page loads cannot see it; this flag says the deployment allows writes.
const labelWritesEnabled = process.env.EC2_LABEL_WRITES_ENABLED === "true" && (!labelTags.enabled || Boolean(tagWriter));
if (process.env.EC2_LABEL_WRITES_ENABLED === "true" && !labelWritesEnabled) console.warn("[ec2-labels] Label writes need EC2_LABEL_TAG_ROLE_NAME with EC2_LABEL_STORE=tags; labels stay read-only.");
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
  if (url.pathname === "/mcp") {
    // The Grid runtime proxy verifies the caller and mints an app-scoped read token.
    const identity = request.caipeIdentity;
    const access = authorizeAgenticAppRuntimeRequest({ identity, appId: "ec2", method: request.method, readScope: "ec2:read", invokeScope: "ec2:read" });
    if (!access.ok || !identity?.subject) { sendJson(response, access.status || 403, { error: "dashboard_read_required" }); return; }
    return handleAppMcpRequest(request, response, {
      name: "mcp-ec2-dashboard", maxBodyBytes: 32768,
      registerTools: (server) => registerDashboardTools(server, {
        snapshot: dashboardSnapshot, history, viewer: identity.email, ownerEmailDomains,
        accounts: configuration.accounts, dashboardUrl: dashboardUrl || configuredBasePath,
      }),
    });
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
    sendJson(response, 200, { version: "1.0", appId: "ec2", route: configuredBasePath, title: "AWS Resource Dashboard", agentId: configuration.agentId, mcpServerId: "mcp-ec2-dashboard", domainAnswersRequireMcp: true, suggestedPrompts: ["Which owners have not replied yet?", "Summarize costs by team.", "Which instances have approval to stop?"] });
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
  } else if (url.pathname === "/api/overview" && readRequest) {
    await handleOverview(request, response, url);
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
    const compact = resolveAgenticAppSurface(request.headers) === "hosted";
    // One page: older ?view=classic and ?tab= links open the matching tab in the browser.
    response.end(renderCommandCenter({ basePath, appPath, compact, configuration: {
      accounts: configuration.accounts.map(({ profile, accountId, label }) => ({ profile, accountId, label: label || profile })),
      regions: configuration.regions, agentId: configuration.agentId,
      powerProfiles: powerSettings.enabled ? powerSettings.profiles : [],
      labelsEnabled: Boolean(labels), resourceExplorer: Boolean(explorerScope), shutdown: shutdownSettings,
      ownerEmailDomains, notifications: { webexBot: Boolean(webexBot), dashboardUrl: dashboardUrl || null },
    } }));
  } else {
    sendJson(response, 404, { error: "not_found" });
  }
});

let stopBackgroundRefresh;
let labelTagTimer;
server.listen(Number(process.env.EC2_APP_PORT || "3043"), () => {
  console.log(`AWS Resource Dashboard listening on http://localhost:${server.address().port}`);
  // Labels another deployment saved as tags show up within one refresh, without a full rescan.
  if (labelTags.enabled) {
    const refreshLabels = () => { void fleet.refreshTags(labelTagKeys(labelTags)).then((updated) => { if (updated) console.info("[ec2-label-tags] Label tags refreshed", { updated }); }).finally(() => { labelTagTimer = setTimeout(refreshLabels, labelTags.refreshMs); labelTagTimer.unref?.(); }); };
    labelTagTimer = setTimeout(refreshLabels, labelTags.refreshMs); labelTagTimer.unref?.();
  }
  if (configuration.backgroundRefreshEnabled) {
    stopBackgroundRefresh = inventory.startBackgroundRefresh({
      refresh: () => fleet.scan({ refreshInventory: true }),
      onRefresh: ({ completedScopes, totalScopes, failures, nextRefreshAt }) =>
        console.log("[ec2] Background cache refresh", { completedScopes, totalScopes, failures, nextRefreshAt }),
    });
  }
});
server.on("close", () => {
  stopBackgroundRefresh?.();
  clearTimeout(labelTagTimer);
  void priorityMongo?.close();
});

async function handlePowerRequest(request, response) {
  const teamMember = await teamMembership.isMember(request.caipeIdentity);
  const caller = request.caipeIdentity && { ...request.caipeIdentity, teamMember };
  if (!canManageEc2Power(caller, powerSettings, teamMember)) {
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
      case "status": data = await power.status(input, caller); fleet.applyInstanceState(data, data.state); break;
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
  if (!labelWritesEnabled) {
    sendJson(response, 403, { success: false, error: "Labels are read-only in this environment." });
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
  const editor = canEditEc2Labels(identity, priorityEditors, await teamMembership.isMember(identity));
  let change;
  try {
    const input = await readJsonBody(request, 65_536);
    // Owners may take their own instances off the shutdown plan; every other change needs an editor.
    if (input.kind === "owner-reply" || input.kind === "keep-online") {
      await ownerReply(input, identity, editor, response);
      return;
    }
    if (!editor) {
      sendJson(response, 403, { success: false, error: "Your app access does not include priority editing." });
      return;
    }
    if (input.kind === "team-settings") {
      if (!canManageTeamSettings(identity, await settingsMembership.isMember(identity))) {
        sendJson(response, 403, { success: false, error: "You do not have permission to change team settings." });
        return;
      }
      if (!teamSettings) {
        sendJson(response, 503, { success: false, error: "Team settings storage is unavailable." });
        return;
      }
      const settings = validateTeamSettings(input, ownerEmailDomains);
      try {
        const data = await teamSettings.save(settings, identity.subject);
        console.info("[ec2-team-settings] Saved", { subject: identity.subject, decisionId: identity.decisionId, revision: data.revision, count: data.teamOwners.length });
        sendJson(response, 200, { success: true, data });
      } catch (error) {
        const stale = error instanceof SettingsConflict;
        if (!stale) console.warn("[ec2-team-settings] Save failed", { error: error.name });
        sendJson(response, stale ? 409 : 503, { success: false, error: stale
          ? "Team settings changed. Reload and try again." : "Team settings could not be saved. Try again later." });
      }
      return;
    }
    if (input.kind === "owner-notice") {
      await sendOwnerNotice(input, identity, response);
      return;
    }
    if (input.kind === "capability") {
      sendJson(response, 200, { success: true, data: { labels: Boolean(labels) } });
      return;
    }
    if (input.kind === "labels") {
      await saveLabelBatch(input, identity, response);
      return;
    }
    change = parseEc2PriorityChange(input, configuration);
  } catch (error) {
    sendJson(response, 400, { success: false, error: error instanceof SyntaxError ? "Invalid JSON priority request." : error.message });
    return;
  }
  if (labelAccountError(change.target)) { sendJson(response, 403, { success: false, error: labelAccountError(change.target) }); return; }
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
    sendJson(response, 503, { success: false, error: labelWriteError(error) === "Could not save these labels. Try again." ? "Could not verify the instance or save its priority. Try again." : labelWriteError(error) });
  }
}

/**
 * Owner answers from the links in shutdown notices: "stop" (OK to stop) or "keep" (keep online).
 * The caller's signed Grid email must match the instance's owner email (saved email, owner label,
 * mail-alias tag or owner tag); editors may answer for anyone. "keep" relabels a Non-essential
 * instance Essential so it leaves the plan; "stop" leaves it in the plan, marked confirmed.
 */
async function ownerReply(input, identity, editor, response) {
  if (!labels) { sendJson(response, 503, { success: false, error: "Shared label storage is unavailable." }); return; }
  const email = normalizeOwnerEmail(identity?.email);
  if (!email && !editor) { sendJson(response, 403, { success: false, error: "Your Grid sign-in has no email address, so ownership cannot be checked." }); return; }
  let request;
  try { request = parseOwnerReply(input, configuration); }
  catch (error) { sendJson(response, 400, { success: false, error: error.message }); return; }
  const results = [];
  for (const { target, decision } of request.replies) {
    const result = { accountId: target.accountId, region: target.region, resourceId: target.resourceId, decision };
    const row = fleet.findInstance(target);
    if (!row) { results.push({ ...result, error: "The instance is not in the latest scan of this account and region." }); continue; }
    if (labelAccountError(target)) { results.push({ ...result, error: labelAccountError(target) }); continue; }
    try {
      const [withPriority] = await priorities.list([row]);
      const [withLabels] = await labels.list([{ ...row, resourceId: target.resourceId }]);
      const owner = resourceOwnerEmail(withLabels.workloadLabels, row, configuration.ownerTagKeys, ownerEmailDomains, ownerAliasTagKeys, configuration.ownerExcludeGlobs);
      if (!editor && owner !== email) { results.push({ ...result, error: owner ? "Only the owner, " + owner + ", or an editor can answer for this instance." : "This instance has no owner email. Ask an editor." }); continue; }
      const current = withPriority.workloadPriority;
      if (current?.value !== "non-essential") { results.push({ ...result, unchanged: true, priority: current ?? null }); continue; }
      if (decision === "keep") result.priority = await priorities.save({ target: { ...target, instanceId: target.resourceId }, priority: "essential", revision: current.revision, subject: identity.subject });
      result.ownerReply = await labels.recordReply({ target, decision, by: email || identity.subject, reason: request.reason, subject: identity.subject });
    } catch (error) {
      if (!(error instanceof StalePriorityError)) console.warn("[ec2-owner-reply] Save failed", { error: error?.name || "Error" });
      result.error = error instanceof StalePriorityError ? "Someone else changed this instance. Reload and try again." : labelWriteError(error).replace("Could not save these labels.", "Could not save this answer.");
    }
    results.push(result);
  }
  const saved = results.filter((item) => item.ownerReply);
  console.info("[ec2-owner-reply] Shutdown answers saved", { subject: identity.subject, decisionId: identity.decisionId, editor, stop: saved.filter((item) => item.decision === "stop").length, keep: saved.filter((item) => item.decision === "keep").length, failed: results.filter((item) => item.error).length });
  sendJson(response, 200, { success: true, data: { results } });
}

/**
 * Recheck ownership against the scan before sending a single review per owner.
 * Plan membership affects notice tracking only. Sending never records an owner decision.
 */
async function sendOwnerNotice(input, identity, response) {
  if (!labels || !webexBot) { sendJson(response, 503, { success: false, error: "Owner notices are not configured here." }); return; }
  let request;
  try { request = parseOwnerNotice(input, configuration, ownerEmailDomains); }
  catch (error) { sendJson(response, 400, { success: false, error: error.message }); return; }
  const rows = [];
  const results = [];
  const TYPE_LABEL = { instance: "EC2 instance", volume: "EBS volume", address: "Elastic IP" };
  for (const target of request.targets) {
    const result = { accountId: target.accountId, region: target.region, resourceId: target.resourceId };
    const row = fleet.findResource(target);
    if (!row) { results.push({ ...result, error: "It is not in the latest scan of this account and region." }); continue; }
    if (labelAccountError(target)) { results.push({ ...result, error: labelAccountError(target) }); continue; }
    try {
      const kind = resourceKind(target.resourceId);
      const [withPriority] = kind === "instance" ? await priorities.list([row]) : [row];
      const [withLabels] = await labels.list([{ ...withPriority, resourceId: target.resourceId }]);
      const owner = resourceOwnerEmail(withLabels.workloadLabels, row, configuration.ownerTagKeys, ownerEmailDomains, ownerAliasTagKeys, configuration.ownerExcludeGlobs);
      if (owner !== request.email) { results.push({ ...result, error: owner ? "Its owner is " + owner + "." : "It has no owner email." }); continue; }
      // A reply or another operator's notice may have arrived since batch review.
      if (withLabels.workloadLabels?.ownerReply || (withLabels.workloadLabels?.notice && input.includeNotified !== true)) {
        results.push({ ...result, error: "This resource already has an owner reply or notice. Refresh before reviewing again." });
        continue;
      }
      const priority = withPriority.workloadPriority?.value || null;
      const inPlan = kind === "instance" && priority === "non-essential" && row.state === "running";
      const name = kind === "instance" ? row.name : row.name || row.publicIp || null;
      const state = kind === "instance" ? row.state : kind === "volume" ? row.state : row.associated ? "associated" : "unassociated";
      rows.push({ resourceId: target.resourceId, name, profile: row.profile, region: row.region, typeLabel: TYPE_LABEL[kind], instanceType: row.instanceType || null,
        state, monthly: null, ownerEmail: request.email, target, result: { ...result, inPlan } });
    } catch (error) {
      console.warn("[ec2-owner-notice] Label read failed", { error: error?.name || "Error" });
      results.push({ ...result, error: "Could not check this resource. Try again." });
    }
  }
  if (!rows.length) { sendJson(response, 400, { success: false, error: "None of these resources can go in a notice to " + request.email + ".", data: { results } }); return; }
  const accountLabels = Object.fromEntries(configuration.accounts.map((account) => [account.profile, account.label || account.profile]));
  const [notice] = ownerMessages(rows, {
    title: shutdownSettings.title, reviewText: shutdownSettings.reviewText,
    dashboardUrl, accountLabels,
  }).notices;
  let messageId;
  try {
    messageId = await sendWebexDirectMessage(webexBot, { toPersonEmail: request.email, markdown: notice.markdown });
  } catch (error) {
    console.warn("[ec2-owner-notice] Send failed", { subject: identity.subject, decisionId: identity.decisionId, error: error instanceof WebexSendError ? error.message : error?.name || "Error" });
    sendJson(response, 502, { success: false, error: error instanceof WebexSendError ? error.message : "Could not send the Webex message. Try again.", data: { results } });
    return;
  }
  const by = normalizeOwnerEmail(identity?.email) || identity.subject;
  const receiptStatus = await history.record({ rows, by, recipient: request.email, messageId });
  for (const { target, result } of rows) {
    if (result.inPlan) {
      try { result.notice = await labels.recordNotice({ target, by, subject: identity.subject }); }
      catch (error) { console.warn("[ec2-owner-notice] Record failed", { error: error?.name || "Error" }); result.error = "Sent, but the notice could not be recorded."; }
    }
    results.push(result);
  }
  console.info("[ec2-owner-notice] Owner notice sent", { subject: identity.subject, decisionId: identity.decisionId, review: rows.length, skipped: request.targets.length - rows.length });
  sendJson(response, 200, { success: true, data: { sent: true, receiptStatus, instances: rows.length, results } });
}

/** Bulk owner, lifecycle and priority labels. Each item succeeds or fails on its own revision. */
async function saveLabelBatch(input, identity, response) {
  if (!labels) { sendJson(response, 503, { success: false, error: "Shared label storage is unavailable." }); return; }
  let changes;
  try { changes = parseEc2LabelBatch(input, configuration, { ownerEmailDomains, teamProfiles: labelTags.teamProfiles, teamClearProfiles: labelTags.teamClearProfiles }); }
  catch (error) { sendJson(response, 400, { success: false, error: error.message }); return; }
  const results = [];
  for (const change of changes) {
    const { target } = change;
    const result = { accountId: target.accountId, region: target.region, resourceId: target.resourceId };
    const row = fleet.findResource(target);
    if (!row) { results.push({ ...result, error: "The resource is not in the latest scan of this account and region." }); continue; }
    if (ownerExclusion(row, configuration.ownerExcludeGlobs) && (change.team !== undefined || change.owner || change.ownerEmail)) {
      results.push({ ...result, error: "Excluded instances cannot be assigned an individual owner." });
      continue;
    }
    if (labelAccountError(target)) { results.push({ ...result, error: labelAccountError(target) }); continue; }
    try {
      if (["team", "owner", "ownerEmail", "lifecycle"].some((field) => Object.hasOwn(change, field))) {
        result.labels = await labels.save({ target, team: change.team, owner: change.owner, ownerEmail: change.ownerEmail, lifecycle: change.lifecycle, revision: change.revision, subject: identity.subject });
      }
      if (Object.hasOwn(change, "priority") && resourceKind(target.resourceId) === "instance") {
        result.priority = await priorities.save({ target: { ...target, instanceId: target.resourceId }, priority: change.priority, revision: change.priorityRevision, subject: identity.subject });
      }
    } catch (error) {
      if (!(error instanceof StaleLabelError || error instanceof StalePriorityError)) console.warn("[ec2-labels] Label save failed", { error: error?.name || "Error" });
      result.error = error instanceof StaleLabelError || error instanceof StalePriorityError ? "Someone else changed these labels. Reload and try again." : labelWriteError(error);
    }
    // Return only dashboard-managed keys from the verified write, including partial saves.
    if (labelTags.enabled && (result.labels || Object.hasOwn(result, "priority"))) {
      const keys = labelTagKeys(labelTags);
      result.labelTags = fleet.findResource(target)?.tags.filter((tag) => keys.includes(tag.key));
    }
    results.push(result);
  }
  console.info("[ec2-labels] Bulk labels saved", { subject: identity.subject, decisionId: identity.decisionId, saved: results.filter((item) => !item.error).length, failed: results.filter((item) => item.error).length });
  sendJson(response, 200, { success: true, data: { results } });
}

// MCP reads this same snapshot without initiating AWS scans or operator actions.
async function dashboardSnapshot() {
  const snapshot = fleet.snapshot();
  const { refreshing: readingInventory, completedScopes, nextRefreshAt } = inventory.cacheStatus();
  if (readingInventory) snapshot.completedScopes = completedScopes;
  let labelStatus = labels ? "ready" : "disabled";
  let { instances, volumes, addresses } = snapshot;
  if (labels) {
    try {
      const ref = (row, resourceId) => ({ ...row, resourceId });
      [instances, volumes, addresses] = await Promise.all([
        priorities.list(instances).then((rows) => labels.list(rows.map((row) => ref(row, row.instanceId)))),
        labels.list(volumes.map((row) => ref(row, row.volumeId))),
        labels.list(addresses.map((row) => ref(row, row.allocationId))),
      ]);
    } catch (error) {
      console.warn("[ec2-labels] Label read failed", { error: error?.name || "Error" });
      labelStatus = "unavailable";
    }
  }
  instances = instances.map((row) => ({
    ...row, ownerExclusion: ownerExclusion(row, configuration.ownerExcludeGlobs),
    infrastructureSource: correlateInfrastructureSource(row, configuration.infrastructureSources),
  }));
  return {
    ...snapshot, readingInventory, nextRefreshAt, instances, volumes, addresses, labelStatus,
    ownerTagKeys: configuration.ownerTagKeys, ownerAliasTagKeys,
    labelTagKeys: labelTags.enabled ? labelTagKeys(labelTags) : null,
    powerProfiles: powerSettings.enabled ? powerSettings.profiles : [],
  };
}

async function handleOverview(request, response, url) {
  const refresh = url.searchParams.get("refresh");
  void fleet.scan({ force: refresh === "1", refreshInventory: refresh === "aws" });
  const data = await dashboardSnapshot();
  let settings = { teamOwners: defaultTeams, suggestInventory: true, revision: 0 };
  let settingsAvailable = Boolean(teamSettings);
  if (teamSettings) {
    try { settings = await teamSettings.load(); }
    catch (error) {
      console.warn("[ec2-team-settings] Read failed", { error: error.name });
      settingsAvailable = false;
      settings = { teamOwners: [], suggestInventory: false, revision: null };
    }
  }
  const teamMember = await teamMembership.isMember(request.caipeIdentity);
  const proposals = proposeLabels(data, configuration.ownerTagKeys);
  sendJson(response, 200, { success: true, data: {
    ...data, proposals, rules: WASTE_RULES, lifecycles: EC2_LIFECYCLES,
    canEditLabels: Boolean(labels && labelWritesEnabled && canEditEc2Labels(request.caipeIdentity, priorityEditors, teamMember)),
    canManagePower: canManageEc2Power(request.caipeIdentity, powerSettings, teamMember, { requireScope: false }),
    labelsWritable: Boolean(labels && labelWritesEnabled),
    teamProfiles: labelTags.teamProfiles, teamClearProfiles: labelTags.teamClearProfiles, teamOwners: settings.teamOwners, suggestInventory: settings.suggestInventory,
    teamSettingsRevision: settings.revision, teamSettingsAvailable: settingsAvailable,
    canManageTeamSettings: settingsAvailable && labelWritesEnabled && canManageTeamSettings(request.caipeIdentity, await settingsMembership.isMember(request.caipeIdentity)),
    labelAccounts,
    // Label editors (admins, listed editors, editor teams), where the bot is set up and notices can be recorded.
    canNotifyOwners: Boolean(webexBot && labels && priorities && labelWritesEnabled && canEditEc2Labels(request.caipeIdentity, priorityEditors, teamMember)),
    canKeepOnline: Boolean(labels && priorities && labelWritesEnabled),
    editorTeams: teamMembership.slugs,
    viewer: { subject: request.caipeIdentity?.subject || null, email: typeof request.caipeIdentity?.email === "string" ? request.caipeIdentity.email : null },
  } });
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

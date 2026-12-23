import { z } from "zod";
import { mcpJson } from "../../_lib/app-mcp-server.mjs";
import { dashboardResources, tagOwner } from "./dashboard-resources.mjs";
import { EC2_LIFECYCLES, normalizeOwnerEmail } from "./labels.mjs";
import { ec2LaunchWizardEvidence } from "./launch-wizard.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";
import { shutdownView } from "./views/shutdown.mjs";
import { resourceScopes, resourceTeams, shutdownStage, workspaceRows, workspaceStateGroups, workspaceStatus } from "./views/workspace.mjs";

const text = z.string().trim().min(1).max(256);
const filters = z.strictObject({
  scope: z.enum(resourceScopes.map(([id]) => id)).optional(),
  query: text.optional(), account: text.optional().describe("Dashboard account profile"),
  accountId: text.optional(), region: text.optional(), team: text.optional(), ownerEmail: text.optional(),
  state: z.enum(["running", "stopped"]).optional(),
  priority: z.enum([...Object.keys(EC2_PRIORITIES), "unclassified", "other"]).optional(),
  lifecycle: z.enum([...Object.keys(EC2_LIFECYCLES), "none"]).optional(),
  launchWizard: z.enum(["any", "tag", "security-group"]).optional(),
  board: z.boolean().optional(), excludeEks: z.boolean().optional(),
  excludeNames: z.array(text).max(20).optional(), excludeKeys: z.array(text).max(100).optional(),
  visibleKeys: z.array(text).max(100).optional().describe("Exact visible dashboard keys, including an empty list"),
  selectedKeys: z.array(text).min(1).max(100).optional().describe("Exact accountId:region:resourceId keys"),
  resourceId: text.optional(), decision: z.enum(["stop", "keep", "pending"]).optional(),
  stage: z.enum(["tagged", "notified", "confirmed", "stopped"]).optional(),
});
const page = z.strictObject({
  filters: filters.optional(),
  offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(25).default(10),
});

function matchingRows(rows, input, { accounts, viewer }) {
  const visible = input.visibleKeys && new Set(input.visibleKeys);
  const selected = input.selectedKeys && new Set(input.selectedKeys);
  const matches = workspaceRows(rows, { ...input, accounts, viewer,
    excludeNames: input.excludeNames?.map((value) => value.toLowerCase()),
    excludeKeys: new Set(input.excludeKeys) });
  return workspaceStateGroups(matches)[input.state || ""].filter((row) =>
    (!visible || visible.has(row.key)) &&
    (!selected || selected.has(row.key)) &&
    (!input.accountId || input.accountId === row.accountId) &&
    (!input.region || input.region === row.region) &&
    (!input.resourceId || input.resourceId === row.resourceId) &&
    (!input.stage || input.stage === shutdownStage(row)) &&
    (!input.decision || (input.decision === "pending"
      ? Boolean(row.notice && !row.ownerReply) : row.ownerReply?.decision === input.decision)));
}

function inventoryStatus(data, includeScopes) {
  const scopes = data.scopes.map(({ accountId, profile, region, status, scannedAt, warnings }) =>
    ({ accountId, profile, region, status, scannedAt, warnings: warnings?.length || 0 }));
  const incomplete = scopes.filter((scope) => scope.status !== "ready" || scope.warnings).length;
  return { source: "Dashboard snapshot", completedAt: data.completedAt, nextRefreshAt: data.nextRefreshAt,
    refreshing: Boolean(data.scanning || data.readingInventory || data.refreshing),
    partial: Boolean(incomplete || !scopes.length || !data.completedAt || data.scanning || data.labelStatus !== "ready"),
    labelStatus: data.labelStatus, scopeCount: scopes.length, incompleteScopes: incomplete,
    ...(includeScopes ? { scopes } : {}) };
}

// Return only the workflow fields needed to answer questions. Raw tags, free-form
// reply reasons, AWS errors and unfiltered inventory never enter tool output.
function describe(row, url) {
  const { key, resourceId, name, type, accountId, profile, region, state, instanceType,
    ownerEmail, ownerEmailSource, priority, lifecycle, reviewAt, notice, ownerReply, monthly } = row;
  return { key, resourceId, name, type, accountId, profile, region, state, instanceType,
    teams: [...resourceTeams(row).values()], ownerEmail, ownerEmailSource, priority, lifecycle, reviewAt,
    status: workspaceStatus(row), boardStage: shutdownStage(row),
    notice: notice && { by: notice.by, at: notice.at },
    ownerReply: ownerReply && { decision: ownerReply.decision, by: ownerReply.by, at: ownerReply.at },
    estimatedMonthlyUsd: Number.isFinite(monthly) ? Math.round(monthly * 100) / 100 : null,
    url: url.split(/[?#]/)[0] + (type === "ec2-instance" ? "?q=" : "?view=workspace&scope=all&q=") + encodeURIComponent(resourceId) };
}

function findings(row) {
  return row.findings.map(({ kind, confidence, savingsUsd, evidence }) => ({ kind, confidence, savingsUsd, evidence }));
}

function details(row) {
  const { infrastructureSource: source, usage } = row;
  return { findings: findings(row), owner: row.owner, retrievedAt: row.retrievedAt,
    cpu: usage ? { days: usage.days, avgCpu: usage.avgCpu, peakCpu: usage.peakCpu, maxDailyAvg: usage.maxDailyAvg } : null,
    infrastructure: source && { status: source.status, repository: source.repository, url: source.sourceUrl } };
}

function cost(rows) {
  const priced = rows.filter((row) => Number.isFinite(row.monthly));
  return { resources: rows.length, unpriced: rows.length - priced.length,
    estimatedMonthlyUsd: priced.length ? Math.round(priced.reduce((sum, row) => sum + row.monthly, 0) * 100) / 100 : null,
    basis: "On-demand reference estimates for priced resources only. Actual charges and savings are unknown." };
}

export function registerDashboardTools(server, options) {
  function register(name, description, inputSchema, run) {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } },
      async (input) => {
        try {
          const data = await options.snapshot();
          const status = inventoryStatus(data, name === "get_inventory_status");
          if (!run) return mcpJson(status);
          if (input.filters?.scope === "mine" && !options.viewer) {
            return { isError: true, content: [{ type: "text", text: "My Resources requires an authenticated email address." }] };
          }
          const rows = dashboardResources(data, options, (value) => normalizeOwnerEmail(value, options.ownerEmailDomains),
            ec2LaunchWizardEvidence, tagOwner);
          const results = matchingRows(rows, input.filters || {}, options);
          return mcpJson({ inventory: status, ...await run(results, input, data) });
        } catch (error) {
          console.warn("[ec2-mcp] Dashboard lookup failed", { tool: name, error: error.name });
          return { isError: true, content: [{ type: "text", text: "Dashboard data unavailable. Do not infer an empty result." }] };
        }
      });
  }

  function list(rows, { offset, limit }, extra = () => ({})) {
    return { total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null,
      resources: rows.slice(offset, offset + limit).map((row) => ({ ...describe(row, options.dashboardUrl), ...extra(row) })) };
  }

  register("get_inventory_status", "Check cached scan freshness, label access and incomplete account regions.", z.strictObject({}));
  const listResults = (rows, input) => list(rows, input);
  register("search_resources", "Search the dashboard with workspace filters. Follow nextOffset for more matches.", page, listResults);
  register("get_resource_details", "Look up an exact resource ID, owner, workflow, utilization and infrastructure evidence.",
    z.strictObject({ filters: filters.required({ resourceId: true }) }), (rows) =>
      rows.length > 1 ? { ambiguous: true, ...list(rows, { offset: 0, limit: 10 }) }
        : list(rows, { offset: 0, limit: 1 }, details));
  register("get_team_resources", "List resources tagged with an exact team name.",
    page.extend({ filters: filters.required({ team: true }) }), listResults);
  register("get_cost_summary", "Sum on-demand monthly estimates over all matches including unpriced counts.",
    z.strictObject({ filters: filters.optional() }), cost);
  register("get_waste_findings", "Review dashboard waste signals and potential savings. These do not authorize shutdown.", page,
    (rows, input) => list(rows.filter((row) => row.findings.length), input, (row) => ({ findings: findings(row) })));
  register("get_shutdown_plan", "Review non-essential instances, approvals and estimated costs using dashboard plan rules.", page,
    (rows, input, data) => {
      const plan = shutdownView.lib.shutdownPlan(rows, data.powerProfiles);
      return { totals: plan.totals, ...list(plan.rows, input, (row) => ({ plan: row.plan, reply: row.reply })) };
    });
  register("get_owner_responses", "List recorded shutdown decisions, including keep-online overrides. No Webex chat access.", page,
    (rows, input) => list(rows.filter((row) => row.ownerReply), input));
  register("get_notification_history", "Get latest dashboard notice markers and up to 50 Webex acceptance receipts for the result page. Filter by resourceId for one VM.", page,
    async (rows, input) => {
      const result = list(rows, input);
      return { ...result, history: await options.history.latest(result.resources.map((row) => row.key)),
        evidence: "Receipts indicate Webex API acceptance only. Notice.by identifies the initiating operator. A missing record cannot rule out a send. Current owner may differ from recipient." };
    });
}

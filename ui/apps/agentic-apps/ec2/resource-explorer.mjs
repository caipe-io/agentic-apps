import { ListResourcesCommand, ResourceExplorer2Client, SearchCommand } from "@aws-sdk/client-resource-explorer-2";
import { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile } from "@aws-sdk/credential-providers";
import { createAwsScopeCredentials } from "../../_lib/aws-scope-credentials.mjs";
import { ownerExclusion } from "./labels.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";

const REGION = /^[a-z]{2}(?:-[a-z0-9]+){1,3}-[0-9]+$/;
const SERVICE = /^[a-z][a-z0-9-]{0,39}$/;
const INSTANCE = /^instance\/(i-[a-f0-9]{8}(?:[a-f0-9]{9})?)$/;
const FILTER_KEYS = new Set(["query", "service", "region", "priority", "cursor"]);

export function resourceExplorerScope(configuration, env = process.env) {
  const profile = env.AWS_RESOURCE_EXPLORER_PROFILE?.trim();
  const region = env.AWS_RESOURCE_EXPLORER_REGION?.trim();
  if (!profile && !region) return null;
  const account = configuration.accounts.find((candidate) => candidate.profile === profile);
  if (!/^\d{12}$/.test(account?.accountId ?? "") || !REGION.test(region ?? "")) {
    throw new Error("Resource Explorer requires a configured AWS account profile and index region.");
  }
  return { profile, accountId: account.accountId, region };
}

export function readResourceFilters(params) {
  for (const key of params.keys()) {
    if (!FILTER_KEYS.has(key) || params.getAll(key).length !== 1) throw new Error("Invalid resource filters.");
  }
  const query = (params.get("query") ?? "").trim();
  const service = (params.get("service") ?? "").trim().toLowerCase();
  const region = (params.get("region") ?? "").trim().toLowerCase();
  const priority = params.get("priority") ?? "";
  const cursor = params.get("cursor") ?? "";
  if (query && (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(query) || query.length > 80)) {
    throw new Error("Search with up to 80 letters, numbers, spaces, dots, underscores, or hyphens.");
  }
  if ((service && !SERVICE.test(service)) || (region && region !== "global" && !REGION.test(region)) ||
      (priority && !Object.hasOwn(EC2_PRIORITIES, priority))) throw new Error("Choose a valid service, region, and priority.");
  if (cursor.length > 2048 || /[\u0000-\u001f\u007f]/.test(cursor)) throw new Error("Invalid inventory page token.");
  return { query, service, region, priority, cursor };
}

function ownerFromTags(tags, ownerTagKeys) {
  const keys = (ownerTagKeys || []).map((key) => key.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const value = tags.find((tag) => typeof tag?.Key === "string" && typeof tag.Value === "string" &&
    keys.includes(tag.Key.toLowerCase().replace(/[^a-z0-9]/g, "")) && tag.Value.trim())?.Value.trim();
  return value ? value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 256) : null;
}

function normalizeResource(resource, scope, configuration) {
  if (resource.OwningAccountId !== scope.accountId || typeof resource.Arn !== "string" ||
      resource.Arn.length > 2048 || /[\u0000-\u001f\u007f]/.test(resource.Arn)) return null;
  const arn = resource.Arn.match(/^arn:([^:]+):([^:]+):([^:]*):([^:]*):(.+)$/);
  if (!arn || arn[1] !== configuration.partition || (arn[4] && arn[4] !== scope.accountId)) return null;
  const region = resource.Region === "global" || REGION.test(resource.Region ?? "") ? resource.Region : null;
  const service = SERVICE.test(resource.Service ?? "") ? resource.Service : arn[2];
  const descriptor = typeof resource.ResourceType === "string" ? resource.ResourceType.slice(0, 120) : service;
  const data = resource.Properties?.find((property) => property.Name === "tags")?.Data;
  const tags = Array.isArray(data) ? data : [];
  const foundName = tags.find((tag) => tag?.Key === "Name" && typeof tag.Value === "string")?.Value.trim();
  const tagValue = tags.find((tag) => tag?.Key === "Priority")?.Value;
  const priority = Object.values(EC2_PRIORITIES).find((value) => value === tagValue) ?? null;
  const instanceId = service === "ec2" ? arn[5].match(INSTANCE)?.[1] : null;
  const instance = arn[3] === region && configuration.regions.includes(region) ? instanceId ?? null : null;
  const excluded = instanceId && ownerExclusion({
    instanceId, name: foundName, tags: tags.map((tag) => ({ key: tag?.Key, value: tag?.Value })),
  }, configuration.ownerExcludeGlobs);
  return {
    arn: resource.Arn, name: (foundName || arn[5]).slice(0, 256), service, type: descriptor,
    region, priority, tagsReported: Array.isArray(data), instanceId: instance,
    // Only the owner tag is exposed (for the All resources view); other tag values stay private.
    owner: excluded || (service === "eks" && arn[5].startsWith("cluster/")) ? null : ownerFromTags(tags, configuration.ownerTagKeys),
    indexedAt: Number.isFinite(resource.LastReportedAt?.getTime?.()) ? resource.LastReportedAt.toISOString() : null,
  };
}

export function createResourceExplorerInventory(configuration, scope, { client } = {}) {
  client ??= new ResourceExplorer2Client({
    region: scope.region, maxAttempts: 2,
    credentials: createAwsScopeCredentials(configuration, { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile }, {
      sessionName: "caipe-resource-inventory", region: scope.region,
    })(scope),
  });

  return async function listResources(filters) {
    const clauses = ["accountid:" + scope.accountId];
    if (filters.service) clauses.push("service:" + filters.service);
    if (filters.region) clauses.push("region:" + filters.region);
    if (filters.priority) clauses.push('tag:"Priority=' + EC2_PRIORITIES[filters.priority] + '"');
    const input = { MaxResults: 50, NextToken: filters.cursor || undefined };
    const command = filters.query
      ? new SearchCommand({ ...input, QueryString: clauses.join(" ") + ' "' + filters.query + '"' })
      : new ListResourcesCommand({ ...input, Filters: { FilterString: clauses.join(" ") } });
    const result = await client.send(command, { abortSignal: AbortSignal.timeout(10_000) });
    const source = result.Resources ?? [];
    const resources = source.map((row) => normalizeResource(row, scope, configuration)).filter(Boolean);
    return {
      resources, scope, omitted: source.length - resources.length,
      nextToken: result.NextToken || null, limited: result.Count?.Complete === false,
    };
  };
}

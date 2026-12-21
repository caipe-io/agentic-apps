import { EC2_PRIORITIES } from "../priority.mjs";

// "All resources": the AWS Resource Explorer inventory across every resource type.
// Server filters (sent to /api/resources): query, service, region, priority, cursor.
// Client filters (applied to the rows already loaded): resource type, account, tag.

const priorityOptions = Object.entries(EC2_PRIORITIES)
  .map(([value, label]) => `<option value="${value}">${label}</option>`).join("");

/** Build the /api/resources query string, mirroring the server's readResourceFilters checks. */
function buildExplorerParams(filters, cursor) {
  const input = filters || {};
  let query = String(input.query ?? "").trim();
  // A pasted ARN cannot be searched as-is; search its resource ID instead.
  if (/^arn:/i.test(query)) query = query.split(/[/:]/).filter(Boolean).pop() || "";
  const service = String(input.service ?? "").trim().toLowerCase();
  const region = String(input.region ?? "").trim().toLowerCase();
  const priority = String(input.priority ?? "").trim();
  const page = String(cursor ?? "");
  if (query && (query.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(query))) {
    return { error: "Search with up to 80 letters, numbers, spaces, dots, underscores, or hyphens." };
  }
  if (service && !/^[a-z][a-z0-9-]{0,39}$/.test(service)) return { error: "Enter a service such as ec2, s3, or rds." };
  if (region && region !== "global" && !/^[a-z]{2}(?:-[a-z0-9]+){1,3}-[0-9]+$/.test(region)) {
    return { error: "Enter a region such as us-east-1, or global." };
  }
  if (priority && !/^[a-z][a-z-]{0,39}$/.test(priority)) return { error: "Choose a valid priority tag." };
  if (page.length > 2048 || /[\u0000-\u001f\u007f]/.test(page)) return { error: "Invalid inventory page token." };
  const params = new URLSearchParams();
  if (query) params.set("query", query);
  if (service) params.set("service", service);
  if (region) params.set("region", region);
  if (priority) params.set("priority", priority);
  if (page) params.set("cursor", page);
  return { query: params.toString(), applied: { query, service, region, priority } };
}

/** Validate one /api/resources response (envelope or data) into display rows. Throws on a malformed page. */
function normalizeExplorerPage(body) {
  const data = body && typeof body === "object" && body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body;
  if (!data || !Array.isArray(data.resources)) throw new Error("Resource Explorer returned an unexpected inventory page.");
  const scope = data.scope && /^\d{12}$/.test(String(data.scope.accountId ?? ""))
    ? { profile: String(data.scope.profile ?? ""), accountId: String(data.scope.accountId), region: String(data.scope.region ?? "") } : null;
  const text = (value, max) => typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim().slice(0, max) : "";
  const readTags = (raw) => {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.entries(raw).map(([Key, Value]) => ({ Key, Value })) : [];
    const tags = [];
    for (const tag of list) {
      const key = text(tag?.Key ?? tag?.key, 128);
      const value = typeof (tag?.Value ?? tag?.value) === "string" ? text(tag.Value ?? tag.value, 256) : "";
      if (key && tags.length < 50) tags.push({ key, value });
    }
    return tags;
  };
  const rows = [];
  for (const row of data.resources.slice(0, 1000)) {
    const arn = text(row?.arn, 2048);
    const match = arn.match(/^arn:([^:]+):([^:]+):([^:]*):([^:]*):(.+)$/);
    if (!match) continue;
    const resourcePart = match[5];
    const resourceId = resourcePart.split(/[/:]/).filter(Boolean).pop() || resourcePart;
    const service = text(row.service, 40).toLowerCase() || match[2];
    const region = text(row.region, 32) || match[3] || null;
    const accountId = /^\d{12}$/.test(match[4]) ? match[4] : scope?.accountId || null;
    const local = service === "ec2" ? resourcePart.match(/^(instance|volume|elastic-ip)\/([A-Za-z0-9-]+)$/) : null;
    const tags = readTags(row.tags);
    const priority = text(row.priority, 40) || null;
    rows.push({
      arn, resourceId, name: text(row.name, 256) || resourceId, service, type: text(row.type, 120) || service,
      region, accountId, priority, tags, tagsReported: row.tagsReported === true || Array.isArray(row.tags),
      localKind: local ? { instance: "ec2-instance", volume: "ebs-volume", "elastic-ip": "elastic-ip" }[local[1]] : null,
      indexedAt: text(row.indexedAt, 40) || null,
    });
  }
  return {
    rows, scope, nextToken: text(data.nextToken, 2048) || null, limited: data.limited === true,
    omitted: Number.isInteger(data.omitted) && data.omitted > 0 ? data.omitted : 0,
  };
}

/** Shared-detail key (accountId:region:resourceId) for EC2 instances, EBS volumes and Elastic IPs; otherwise null. */
function explorerLocalKey(row) {
  if (!row || !row.localKind || !row.accountId || !row.region || !row.resourceId) return null;
  return row.accountId + ":" + row.region + ":" + row.resourceId;
}

/** Append a page to the loaded rows, skipping ARNs already present. */
function mergeExplorerRows(existing, incoming) {
  const seen = new Set((existing || []).map((row) => row.arn));
  const merged = [...(existing || [])];
  for (const row of incoming || []) {
    if (!seen.has(row.arn)) { seen.add(row.arn); merged.push(row); }
  }
  return merged;
}

/** The first non-empty owner tag, matching keys case- and punctuation-insensitively. */
function ownerFromTags(tags, ownerKeys) {
  const norm = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const keys = (ownerKeys && ownerKeys.length ? ownerKeys : ["Owner", "ResourceOwner", "User", "Username", "CreatedBy", "Email"]).map(norm);
  for (const key of keys) {
    const tag = (tags || []).find((candidate) => norm(candidate.key) === key && String(candidate.value ?? "").trim());
    if (tag) return String(tag.value).trim();
  }
  return null;
}

/** Up to `limit` tags worth showing in a table cell (no Name, owner, or aws: system tags) plus how many were left out. */
function keyTags(tags, ownerKeys, limit) {
  const norm = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const hidden = new Set(["name", ...(ownerKeys && ownerKeys.length ? ownerKeys : ["Owner", "ResourceOwner", "User", "Username", "CreatedBy", "Email"]).map(norm)]);
  const useful = (tags || []).filter((tag) => !hidden.has(norm(tag.key)) && !/^aws:/i.test(tag.key));
  const max = Number.isInteger(limit) && limit >= 0 ? limit : 3;
  return { shown: useful.slice(0, max), more: Math.max(0, useful.length - max) };
}

/** "key" or "key=value" (case-insensitive; value may be partial). Empty text means no tag filter. */
function parseTagFilter(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const at = raw.indexOf("=");
  if (at < 0) return { key: raw.toLowerCase(), value: null };
  return { key: raw.slice(0, at).trim().toLowerCase(), value: raw.slice(at + 1).trim().toLowerCase() };
}

/** Client-side filters over loaded rows: exact resource type, account ID, and a key / key=value tag match (Priority included). */
function filterExplorerRows(rows, filters) {
  const { type = "", accountId = "", tag = "" } = filters || {};
  const raw = String(tag ?? "").trim();
  const at = raw.indexOf("=");
  const wantKey = (at < 0 ? raw : raw.slice(0, at)).trim().toLowerCase();
  const wantValue = at < 0 ? null : raw.slice(at + 1).trim().toLowerCase();
  return (rows || []).filter((row) => {
    if (type && row.type !== type) return false;
    if (accountId && row.accountId !== accountId) return false;
    if (!raw) return true;
    const tags = [...(row.tags || []), ...(row.priority ? [{ key: "Priority", value: row.priority }] : [])];
    return tags.some((candidate) => {
      const key = String(candidate.key ?? "").toLowerCase();
      const value = String(candidate.value ?? "").toLowerCase();
      if (wantValue === null) return key.includes(wantKey) || value.includes(wantKey);
      return (!wantKey || key === wantKey) && value.includes(wantValue);
    });
  });
}

/** Count rows per service, largest first, then alphabetically. */
function summarizeByService(rows) {
  const counts = new Map();
  for (const row of rows || []) counts.set(row.service || "unknown", (counts.get(row.service || "unknown") || 0) + 1);
  return [...counts].map(([service, count]) => ({ service, count }))
    .sort((a, b) => b.count - a.count || a.service.localeCompare(b.service));
}

const STYLES = `
#view-explorer .explorer-filters,#view-explorer .explorer-refine{display:flex;flex-wrap:wrap;gap:8px;align-items:end}
#view-explorer .explorer-refine{margin-top:10px;padding-top:10px;border-top:1px dashed var(--line)}
#view-explorer .explorer-filters label,#view-explorer .explorer-refine label{display:grid;gap:3px;font-size:12px;color:var(--muted);min-width:0}
#view-explorer .explorer-filters input,#view-explorer .explorer-filters select,#view-explorer .explorer-refine input,#view-explorer .explorer-refine select{color:var(--text);font-size:13px;min-width:0}
#view-explorer .explorer-grow{flex:1 1 240px}
#view-explorer .explorer-hint{flex-basis:100%;margin:0}
#view-explorer .explorer-off{margin:4px 16px 16px}
#view-explorer .explorer-feedback{display:grid;gap:8px;margin-top:12px}
#view-explorer .explorer-summary{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
#view-explorer .explorer-summary button{font-size:12px;font-weight:500;padding:3px 10px;border-radius:99px;background:var(--surface);color:var(--muted)}
#view-explorer .explorer-summary button b{color:var(--text);font-variant-numeric:tabular-nums}
#view-explorer .explorer-summary button[aria-pressed=true]{color:var(--accent-ink);background:var(--accent-wash);border-color:var(--accent)}
#view-explorer .explorer-scroll{overflow:auto;container-type:inline-size;max-height:70dvh;margin-top:12px;border:1px solid var(--line);border-radius:12px}
#view-explorer .explorer-scroll[aria-busy=true]{opacity:.6}
#view-explorer .explorer-table th,#view-explorer .explorer-table td{font-size:13px;vertical-align:top}
#view-explorer .explorer-table th:first-child{width:auto;min-width:220px}
#view-explorer .explorer-name{display:grid;gap:2px;overflow-wrap:anywhere}
#view-explorer .explorer-name strong{font-weight:650}
#view-explorer .explorer-id{font:12px ui-monospace,monospace;color:var(--faint);overflow-wrap:anywhere}
#view-explorer .explorer-name summary{cursor:pointer;font-size:12px;color:var(--muted);width:max-content}
#view-explorer .explorer-name code{font-size:11px;overflow-wrap:anywhere;color:var(--muted)}
#view-explorer .explorer-tags{display:flex;flex-wrap:wrap;gap:4px}
#view-explorer .explorer-tags .badge{max-width:220px;overflow:hidden;text-overflow:ellipsis}
#view-explorer .explorer-actions button{font-size:12px;padding:5px 9px}
#view-explorer .explorer-empty{padding:28px;text-align:center;color:var(--muted)}
#view-explorer .explorer-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-top:12px}
`;

const MARKUP = `<div class="card">
  <div class="card-head"><div><h2 id="explorer-title">All resources</h2><p id="explorer-scope">Every resource type indexed by AWS Resource Explorer.</p></div></div>
  <p id="explorer-off" class="notice small explorer-off" hidden>Resource Explorer is not configured for this deployment.</p>
  <div id="explorer-on" class="card-body">
    <form id="explorer-filters" class="explorer-filters" role="search" aria-label="Filter AWS resources">
      <label class="explorer-grow">Name or resource ID<input id="explorer-q" type="search" maxlength="2048" placeholder="Search indexed resources" autocomplete="off" spellcheck="false"></label>
      <label>Service<input id="explorer-service" list="explorer-services" maxlength="40" placeholder="All services" autocomplete="off" spellcheck="false"></label>
      <datalist id="explorer-services"><option value="ec2"><option value="s3"><option value="rds"><option value="eks"><option value="lambda"><option value="elasticloadbalancing"><option value="iam"><option value="dynamodb"><option value="ecs"></datalist>
      <label>Region<input id="explorer-region" list="explorer-regions" maxlength="32" placeholder="All indexed regions" autocomplete="off" spellcheck="false"></label>
      <datalist id="explorer-regions"><option value="global"></datalist>
      <label>Priority tag<select id="explorer-priority"><option value="">All priorities</option>${priorityOptions}</select></label>
      <button class="primary" type="submit" id="explorer-apply">Search index</button>
      <button type="button" id="explorer-reset">Clear</button>
    </form>
    <div class="explorer-refine" role="group" aria-labelledby="explorer-refine-label">
      <p id="explorer-refine-label" class="small muted explorer-hint">Narrow the loaded results</p>
      <label>Resource type<select id="explorer-type" data-url-open><option value="">All types</option></select></label>
      <label>Account<select id="explorer-account"><option value="">All accounts</option></select></label>
      <label>Tag<input id="explorer-tag" type="search" maxlength="200" placeholder="key or key=value" autocomplete="off" spellcheck="false"></label>
    </div>
    <div class="explorer-feedback">
      <p id="explorer-status" class="small muted" role="status" aria-live="polite"></p>
      <p id="explorer-error" class="notice small" role="alert" hidden></p>
    </div>
    <ul id="explorer-summary" class="explorer-summary" aria-label="Loaded resources by service"></ul>
    <div id="explorer-results" class="explorer-scroll" role="region" aria-labelledby="explorer-caption" tabindex="0" hidden>
      <table class="explorer-table">
        <caption id="explorer-caption" class="sr-only">AWS resources reported by Resource Explorer</caption>
        <thead><tr><th scope="col">Resource</th><th scope="col">Type</th><th scope="col">Service</th><th scope="col">Account</th><th scope="col">Region</th><th scope="col">Owner</th><th scope="col">Key tags</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody id="explorer-rows"></tbody>
      </table>
    </div>
    <p id="explorer-empty" class="explorer-empty" hidden></p>
    <div class="explorer-foot"><p id="explorer-count" class="small muted"></p><button type="button" id="explorer-more" hidden>Load more</button></div>
  </div>
</div>`;

export const explorerView = {
  id: "explorer",
  label: "Resource Explorer",
  styles: STYLES,
  markup: MARKUP,
  lib: {
    buildExplorerParams, normalizeExplorerPage, explorerLocalKey, mergeExplorerRows,
    ownerFromTags, keyTags, parseTagFilter, filterExplorerRows, summarizeByService,
  },
  init: function initExplorerView(ctx) {
    const { h, lib, root } = ctx;
    const $ = (id) => root.querySelector("#" + id);
    const configuration = (ctx.boot && ctx.boot.configuration) || {};
    const accounts = Array.isArray(configuration.accounts) ? configuration.accounts : [];
    const accountLabel = (accountId) => {
      const account = accounts.find((candidate) => candidate.accountId === accountId);
      return account ? account.label || account.profile || accountId : accountId || "Unknown";
    };
    if (!configuration.resourceExplorer) {
      $("explorer-on").hidden = true;
      $("explorer-off").hidden = false;
      $("explorer-scope").textContent = "AWS Resource Explorer inventory across every resource type.";
      return;
    }

    const state = { applied: { query: "", service: "", region: "", priority: "" }, rows: [], nextToken: null, scope: null,
      limited: false, omitted: 0, loaded: false, loading: false, seq: 0, error: "" };
    const status = $("explorer-status");
    const errorBox = $("explorer-error");
    const results = $("explorer-results");
    const more = $("explorer-more");

    for (const region of configuration.regions || []) addChoice("explorer-regions", region);
    for (const account of accounts) {
      if (account.accountId) $("explorer-account").append(h("option", { value: account.accountId, text: (account.label || account.profile || account.accountId) + " · " + account.accountId }));
    }

    function addChoice(listId, value) {
      const list = $(listId);
      if (value && !Array.from(list.options).some((option) => option.value === value)) list.append(h("option", { value }));
    }
    function ownerKeys() {
      const keys = ctx.data() && ctx.data().ownerTagKeys;
      return Array.isArray(keys) && keys.length ? keys : null;
    }
    function localIndex() {
      const map = new Map();
      for (const resource of ctx.resources() || []) map.set(resource.key, resource);
      return map;
    }
    // Explorer rows carry tags only when the server reports them; EC2 rows that match the live
    // inventory borrow its owner and tags.
    function enrich(rows) {
      const local = localIndex();
      const keys = ownerKeys();
      return rows.map((row) => {
        const key = lib.explorerLocalKey(row);
        const match = key ? local.get(key) : null;
        const tags = row.tags.length ? row.tags : match ? (match.tags || []).map((tag) => ({ key: tag.key, value: tag.value })) : [];
        return { ...row, tags, localMatch: match ? match.key : null, owner: match?.ownerExclusion ? null : match?.owner || row.owner || lib.ownerFromTags(tags, keys) };
      });
    }
    const profileOf = (accountId) => (accounts.find((account) => account.accountId === accountId) || {}).profile || null;
    function readClientFilters() {
      return { type: $("explorer-type").value, accountId: $("explorer-account").value, tag: $("explorer-tag").value };
    }
    function syncTypeOptions(rows) {
      const select = $("explorer-type");
      const current = select.value;
      const types = [...new Set(rows.map((row) => row.type))].sort((a, b) => a.localeCompare(b));
      if (current && !types.includes(current)) types.unshift(current);
      select.replaceChildren(h("option", { value: "", text: "All types" }), ...types.map((type) => h("option", { value: type, text: type })));
      select.value = current;
    }

    function renderRow(row, keys) {
      const tags = lib.keyTags(row.tags, keys, 3);
      const showId = row.name !== row.resourceId;
      const tagBadges = [
        row.priority ? h("span", { class: "badge", "data-priority": row.priority.toLowerCase(), text: "Priority: " + row.priority }) : null,
        ...tags.shown.map((tag) => h("span", { class: "badge", title: tag.key + "=" + tag.value, text: tag.value ? tag.key + ": " + tag.value : tag.key })),
        tags.more ? h("span", { class: "badge empty", text: "+" + tags.more }) : null,
      ].filter(Boolean);
      const label = row.name || row.resourceId;
      return h("tr", {},
        h("th", { scope: "row" }, h("div", { class: "explorer-name" },
          h("strong", { text: label }),
          showId ? h("span", { class: "explorer-id", text: row.resourceId }) : null,
          h("details", {}, h("summary", { text: "ARN" }), h("code", { text: row.arn })))),
        h("td", { "data-label": "Type", text: row.type }),
        h("td", { "data-label": "Service" }, h("span", { class: "badge", text: row.service })),
        h("td", { "data-label": "Account" }, h("div", { class: "explorer-name" }, profileOf(row.accountId) && ctx.accountBadge ? ctx.accountBadge(profileOf(row.accountId)) : h("span", { text: accountLabel(row.accountId) }), row.accountId ? h("span", { class: "explorer-id", text: row.accountId }) : null)),
        h("td", { "data-label": "Region", text: row.region || "Unknown" }),
        h("td", { "data-label": "Owner", class: row.owner ? null : "muted" }, h("div", { class: "explorer-name" }, h("span", { text: row.owner || (row.tagsReported || row.localMatch ? "No owner tag" : "—") }),
          row.localMatch && ctx.ownerBadge ? ctx.ownerBadge((ctx.resources().find((resource) => resource.key === row.localMatch) || {}).ownerEmail || null) : null)),
        h("td", { "data-label": "Tags" }, tagBadges.length ? h("div", { class: "explorer-tags" }, ...tagBadges) : h("span", { class: "muted", text: row.tagsReported || row.localMatch ? "No tags" : "—" })),
        h("td", { class: "explorer-actions" }, row.localMatch
          ? h("button", { type: "button", "aria-label": "Open details for " + label, text: "Open details", onclick: () => ctx.openResource(row.localMatch) })
          : null));
    }

    function render() {
      const keys = ownerKeys();
      const enriched = enrich(state.rows);
      syncTypeOptions(enriched);
      for (const row of enriched) { addChoice("explorer-services", row.service); addChoice("explorer-regions", row.region); }
      const visible = lib.filterExplorerRows(enriched, readClientFilters());
      const summary = lib.summarizeByService(visible);
      $("explorer-summary").replaceChildren(...summary.map((entry) => h("li", {}, h("button", {
        type: "button", "aria-pressed": String(state.applied.service === entry.service),
        "aria-label": entry.count + " " + entry.service + (state.applied.service === entry.service ? ", showing only this service. Activate to show all services." : ". Activate to search only this service."),
        onclick: () => { $("explorer-service").value = state.applied.service === entry.service ? "" : entry.service; apply(); },
      }, entry.service + " ", h("b", { text: String(entry.count) })))));
      $("explorer-rows").replaceChildren(...visible.map((row) => renderRow(row, keys)));
      results.hidden = !visible.length;
      const empty = $("explorer-empty");
      empty.hidden = !state.loaded || visible.length > 0 || state.loading;
      empty.textContent = state.rows.length
        ? "None of the " + state.rows.length + " loaded resources match the type, account, or tag filter." + (state.nextToken ? " Load more to search further." : "")
        : "No indexed resources match these filters.";
      $("explorer-count").textContent = state.loaded
        ? "Showing " + visible.length + " of " + state.rows.length + " loaded" + (state.nextToken ? " · more indexed results available" : "")
        : "";
      more.hidden = !state.nextToken;
      more.disabled = state.loading;
    }

    async function load(append) {
      const seq = ++state.seq;
      const built = lib.buildExplorerParams(state.applied, append ? state.nextToken : "");
      if (built.error) { showError(built.error); return; }
      state.loading = true;
      errorBox.hidden = true;
      status.textContent = append ? "Loading more resources from the AWS Resource Explorer index…" : "Reading the AWS Resource Explorer index…";
      results.setAttribute("aria-busy", "true");
      more.disabled = true;
      try {
        const body = await ctx.getJson("/api/resources" + (built.query ? "?" + built.query : ""));
        if (seq !== state.seq) return;
        const page = lib.normalizeExplorerPage(body);
        state.rows = append ? lib.mergeExplorerRows(state.rows, page.rows) : page.rows;
        state.nextToken = page.nextToken;
        state.limited = page.limited;
        state.omitted = page.omitted;
        state.scope = page.scope || state.scope;
        state.loaded = true;
        if (state.scope) {
          $("explorer-scope").textContent = "Resource Explorer index for " + accountLabel(state.scope.accountId) + " (" + state.scope.accountId + ")" +
            (state.scope.region ? " in " + state.scope.region : "") + ". Every resource type, not just EC2.";
        }
        status.textContent = (page.rows.length ? page.rows.length + " resources on this page" : "No resources on this page") + "." +
          (state.limited ? " AWS limits text search to 1,000 matches; refine the search to see more specific results." : "") +
          (state.omitted ? " Some index records could not be verified in the configured account." : "");
      } catch (error) {
        if (seq !== state.seq) return;
        showError(error && error.message ? error.message : "Resource Explorer inventory unavailable.");
        status.textContent = state.loaded ? "Showing the last results that loaded." : "Resource coverage is unavailable.";
      } finally {
        if (seq === state.seq) {
          state.loading = false;
          results.removeAttribute("aria-busy");
          render();
        }
      }
    }
    function showError(message) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    }
    function apply() {
      const filters = { query: $("explorer-q").value, service: $("explorer-service").value, region: $("explorer-region").value, priority: $("explorer-priority").value };
      const built = lib.buildExplorerParams(filters, "");
      if (built.error) { showError(built.error); status.textContent = "Fix the filter and search again."; return; }
      state.applied = built.applied;
      state.rows = [];
      state.nextToken = null;
      state.loaded = false;
      void load(false);
      ctx.queryChanged?.();
    }

    $("explorer-filters").addEventListener("submit", (event) => { event.preventDefault(); apply(); });
    $("explorer-reset").addEventListener("click", () => {
      $("explorer-filters").reset();
      $("explorer-type").value = "";
      $("explorer-account").value = "";
      $("explorer-tag").value = "";
      apply();
    });
    const refine = () => { render(); ctx.queryChanged?.(); };
    $("explorer-type").addEventListener("change", refine);
    $("explorer-account").addEventListener("change", refine);
    $("explorer-tag").addEventListener("input", refine);
    // The header's Notify on Webex covers listed rows that match a scanned EC2 resource (those have owners the page knows).
    ctx.notifyTargets?.(() => state.rows.map((row) => enrich([row])[0].localMatch).filter(Boolean));
    ctx.bindQuery?.({ q: "explorer-q", service: "explorer-service", region: "explorer-region", priority: "explorer-priority", type: "explorer-type", account: "explorer-account", tag: "explorer-tag" }, apply);
    more.addEventListener("click", () => { if (state.nextToken && !state.loading) void load(true); });

    ctx.onShow(() => { if (!state.loaded && !state.loading) void load(false); });
    // Re-render so "Open details" and borrowed owners/tags follow the latest EC2 inventory.
    ctx.onData(() => { if (state.loaded) render(); });
  },
};

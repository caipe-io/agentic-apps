// Address-bar state for the dashboard. Every function here is sent to the browser with
// toString(), so each one stays self-contained (no imports, no module constants).

/** Classic ?tab= values and the tab that replaced each one. */
export const LEGACY_TABS = { resources: "explorer", analytics: "costs", overview: "costs", costs: "costs", anomalies: "investigations", gpu: "gpu", shutdown: "shutdown", search: "overview", instances: "overview" };

/**
 * Read the tab and its filters from a location.
 * New links use the query (?view=gpu&q=a100). Older links still open the right place:
 * #view= and #q= from earlier builds, and ?tab=, ?instanceId= and ?search= from the classic page.
 * `hash` is what stays in the fragment once view and q move to the query, such as an owner reply link.
 */
export function readDashboardLocation(search, hash, legacyTabs) {
  const query = new URLSearchParams(search || "");
  const link = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  // Webex Open links predate scoped searches. Never reinterpret a tab, filter or reply.
  const id = query.get("q")?.trim();
  const unscoped = [...query.keys()].every((key) => key === "q" || key.startsWith("__grid_") || key.startsWith("utm_"));
  if (id && !link.size && unscoped && query.getAll("q").length === 1 && /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/i.test(id)) {
    const noticeId = id.toLowerCase();
    return { view: "workspace", params: new URLSearchParams({ scope: "all", q: noticeId }), noticeId, overviewQuery: null, hash: "" };
  }
  const RESERVED = ["view", "tab", "instanceId", "search"];
  const view = query.get("view") || link.get("view") || (legacyTabs || {})[query.get("tab")] ||
    (query.has("q") || link.has("q") || query.has("instanceId") || query.has("search") ? "overview" : "workspace");
  const params = new URLSearchParams();
  for (const [key, value] of query) if (!RESERVED.includes(key)) params.append(key, value);
  const legacy = link.get("q") || query.get("instanceId") || query.get("search") || "";
  // Overview search; null leaves the Overview search as it is while another tab is open.
  const overviewQuery = view === "overview" ? (params.get("q") || legacy) : (legacy || null);
  link.delete("view"); link.delete("q");
  const rest = link.toString();
  return { view, params, overviewQuery, hash: rest ? "#" + rest : "" };
}

/** The query string for a tab and its filters; A bare link opens My Resources. Keep old unscoped search links on Overview. */
export function dashboardSearch(view, params) {
  const out = new URLSearchParams();
  const entries = Array.from(params || []);
  const shortSearch = view === "overview" && entries.some(([key, value]) => key === "q" && value && !/^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/i.test(value));
  if (view && !(view === "workspace" && !entries.length) && !shortSearch) out.set("view", view);
  for (const [key, value] of entries) if (key !== "view" && value !== "" && value !== null && value !== undefined) out.append(key, String(value).slice(0, 500));
  return out.toString();
}

/** Filter values that differ from their defaults; `fields` maps a URL key to an element id. */
export function readQueryFields(find, fields) {
  const params = new URLSearchParams();
  for (const [key, id] of Object.entries(fields)) {
    const element = find(id);
    if (!element) continue;
    if (element.type === "checkbox") { if (element.checked !== element.defaultChecked) params.set(key, element.checked ? "1" : "0"); continue; }
    if (element.tagName === "SELECT") {
      const options = Array.from(element.options);
      const fallback = (options.find((option) => option.defaultSelected) || options[0] || { value: "" }).value;
      if (element.value !== fallback) params.set(key, element.value);
      continue;
    }
    const value = String(element.value || "").trim();
    if (value) params.set(key, value);
  }
  return params;
}

/**
 * Put URL values back into the filter elements; a missing key restores the default.
 * A select takes only a value it offers, unless it has data-url-open (its options load later),
 * in which case `addOption(element, value)` adds one.
 */
export function writeQueryFields(find, fields, params, addOption) {
  for (const [key, id] of Object.entries(fields)) {
    const element = find(id);
    if (!element) continue;
    const value = params.get(key);
    if (element.type === "checkbox") { element.checked = value === null ? element.defaultChecked : value === "1"; continue; }
    if (element.tagName === "SELECT") {
      const options = Array.from(element.options);
      const fallback = (options.find((option) => option.defaultSelected) || options[0] || { value: "" }).value;
      if (value === null || value === "") element.value = fallback;
      else if (options.some((option) => option.value === value)) element.value = value;
      else if (element.dataset && element.dataset.urlOpen !== undefined && addOption) { addOption(element, value); element.value = value; }
      else element.value = fallback;
      continue;
    }
    const limit = element.maxLength > 0 ? element.maxLength : 500;
    element.value = value === null ? "" : value.slice(0, limit);
  }
}

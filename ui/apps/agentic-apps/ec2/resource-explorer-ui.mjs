export function renderResourceExplorerPanel(priorities) {
  const options = Object.entries(priorities).map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  return `<section id="resourcesPanel" role="tabpanel" aria-labelledby="resourcesTab" hidden>
    <section class="panel resource-filters">
      <div class="row"><div><h2>All resources</h2><p id="resourceScope" class="small muted"></p></div></div>
      <form id="resourceFilters" class="controls" role="search" aria-label="Filter AWS resources">
        <label class="grow">Name or resource ID<input id="resourceQuery" type="search" maxlength="80" placeholder="Search indexed resources"></label>
        <label>Service<input id="resourceService" list="resourceServices" maxlength="40" placeholder="All services" autocomplete="off"></label>
        <datalist id="resourceServices"><option value="ec2"><option value="s3"><option value="rds"><option value="eks"><option value="lambda"><option value="elasticloadbalancing"><option value="iam"></datalist>
        <label>Region<input id="resourceRegion" list="resourceRegions" maxlength="32" placeholder="All indexed regions" autocomplete="off"></label>
        <datalist id="resourceRegions"><option value="global"></datalist>
        <label>Priority tag<select id="resourcePriority"><option value="">All priorities</option>${options}</select></label>
        <button class="primary" type="submit">Apply filters</button>
        <button id="resourceReset" type="button">Clear</button>
      </form>
    </section>
    <p id="resourceStatus" class="notice small" role="status" aria-live="polite"></p>
    <p id="resourceError" class="notice small" role="alert" hidden></p>
    <section class="panel" id="resourceResults" aria-label="Resource inventory" hidden>
      <div class="table-scroll resource-table" role="region" aria-label="Indexed AWS resources" tabindex="0">
        <table><caption class="sr-only">AWS resources reported by Resource Explorer</caption>
          <thead><tr><th scope="col">Resource</th><th scope="col">Type</th><th scope="col">Region</th><th scope="col">Priority tag</th><th scope="col">Last indexed</th></tr></thead>
          <tbody id="resourceRows"></tbody>
        </table>
      </div>
      <nav class="row pagination" aria-label="Resource inventory pages"><span id="resourcePage" class="small muted"></span><div class="actions"><button id="resourcePrevious" type="button" disabled>Previous</button><button id="resourceNext" type="button" disabled>Next</button></div></nav>
    </section>
  </section>`;
}

/** Serialized into the dashboard. Every indexed value is inserted as text. */
export function initializeResourceExplorer({ appPath, route, readJson, scope, commit }) {
  const byId = (id) => document.getElementById(id);
  const fields = [
    ["query", "resourceQuery", "resourceQ"], ["service", "resourceService", "resourceService"],
    ["region", "resourceRegion", "resourceRegion"], ["priority", "resourcePriority", "resourcePriority"],
  ];
  const status = byId("resourceStatus");
  const errorMessage = byId("resourceError");
  const results = byId("resourceResults");
  const previous = byId("resourcePrevious");
  const next = byId("resourceNext");
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let applied = new URLSearchParams();
  let pages = [""];
  let page = 0;
  let nextToken = null;
  let controller;
  let loaded = false;

  byId("resourceScope").textContent = scope.profile + " · AWS account " + scope.accountId +
    " · Resource Explorer index in " + scope.region;
  for (const region of scope.detailRegions) addChoice("resourceRegions", region);

  function addChoice(list, value) {
    const target = byId(list);
    if (value && !Array.from(target.options).some((option) => option.value === value)) {
      const option = document.createElement("option");
      option.value = value;
      target.append(option);
    }
  }
  function cell(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }
  function renderRow(row) {
    const tr = document.createElement("tr");
    const name = cell("th", "");
    name.scope = "row";
    const details = document.createElement("details");
    details.append(cell("summary", row.name), cell("code", row.arn));
    name.append(details);
    if (row.instanceId) {
      const link = cell("a", "Open EC2 details");
      const url = new URL(appPath, location.origin);
      url.search = new URLSearchParams({ tab: "instances", profile: scope.profile, region: row.region, instanceId: row.instanceId });
      link.href = url.href;
      name.append(link);
    }
    const indexed = row.indexedAt ? Date.parse(row.indexedAt) : NaN;
    tr.append(name, cell("td", row.type), cell("td", row.region ?? "Unknown"),
      cell("td", row.priority ?? (row.tagsReported ? "Unclassified" : "Unavailable")),
      cell("td", Number.isFinite(indexed) ? dateFormat.format(indexed) : "Unknown"));
    addChoice("resourceServices", row.service);
    addChoice("resourceRegions", row.region);
    return tr;
  }
  async function load(targetPage) {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    errorMessage.hidden = true;
    status.textContent = "Reading the AWS Resource Explorer index…";
    results.setAttribute("aria-busy", "true");
    previous.disabled = true;
    next.disabled = true;
    const params = new URLSearchParams(applied);
    if (pages[targetPage]) params.set("cursor", pages[targetPage]);
    try {
      const response = await fetch(route("/api/resources") + "?" + params, { credentials: "same-origin", signal: request.signal });
      const { data } = await readJson(response, "Resource Explorer inventory unavailable.");
      if (request.signal.aborted) return;
      if (data.scope.accountId !== scope.accountId || data.scope.region !== scope.region ||
          !Array.isArray(data.resources) || data.resources.length > 50) throw new Error("The index returned an unexpected inventory scope.");
      page = targetPage;
      nextToken = data.nextToken;
      pages = pages.slice(0, page + 1);
      loaded = true;
      byId("resourceRows").replaceChildren(...data.resources.map(renderRow));
      results.hidden = !data.resources.length && !page && !nextToken;
      byId("resourcePage").textContent = "Page " + (page + 1);
      status.textContent = (data.resources.length ? data.resources.length + " resources on this page" : "No resources on this page") +
        (nextToken ? " · more indexed results available" : "") + "." +
        (data.limited ? " AWS limits text search to 1,000 matches. Refine your search to see more specific results." : "") +
        (data.omitted ? " Some index records could not be verified in the configured account." : "");
    } catch (error) {
      if (request.signal.aborted) return;
      errorMessage.textContent = error.message;
      errorMessage.hidden = false;
      status.textContent = loaded ? "Showing the last successful page." : "Resource coverage is unavailable.";
    } finally {
      if (!request.signal.aborted) {
        results.removeAttribute("aria-busy");
        previous.disabled = page === 0;
        next.disabled = !nextToken;
      }
    }
  }
  function startQuery(params) {
    applied = params;
    page = 0;
    pages = [""];
    nextToken = null;
    loaded = false;
    results.hidden = true;
  }
  function applyForm() {
    const params = new URLSearchParams();
    for (const [key, id] of fields) {
      const value = byId(id).value.trim();
      if (value) params.set(key, value);
    }
    startQuery(params);
    commit();
    void load(0);
  }

  byId("resourceFilters").addEventListener("submit", (event) => { event.preventDefault(); applyForm(); });
  byId("resourceReset").addEventListener("click", () => {
    byId("resourceFilters").reset();
    applyForm();
  });
  previous.addEventListener("click", () => { if (page > 0) void load(page - 1); });
  next.addEventListener("click", () => {
    if (!nextToken) return;
    pages[page + 1] = nextToken;
    void load(page + 1);
  });

  return {
    restore(params) {
      const search = new URLSearchParams();
      for (const [key, id, urlKey] of fields) {
        const value = params.get(urlKey) ?? "";
        byId(id).value = value;
        if (byId(id).value) search.set(key, byId(id).value);
      }
      startQuery(search);
    },
    write(params) {
      for (const [key, , urlKey] of fields) {
        if (applied.has(key)) params.set(urlKey, applied.get(key));
      }
    },
    show() { if (!loaded) void load(0); },
    hide() { controller?.abort(); results.removeAttribute("aria-busy"); previous.disabled = page === 0; next.disabled = !nextToken; },
  };
}

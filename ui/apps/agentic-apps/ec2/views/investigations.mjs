import { validateEc2AnomalyResponse } from "../anomalies.mjs";

/**
 * Investigations tab: review-signal candidates from the latest scan, agent investigations through
 * the host conversation client (AWS MCP + CloudWatch evidence), per-scope progress and validated reports.
 * The server builds the prompt and plan at /api/anomaly-request; the browser validates the reply.
 */

/** Validates the review settings with the same bounds as buildEc2AnomalyRequest on the server. */
function parseInvestigationThresholds(values) {
  const raw = values || {};
  const minText = String(raw.minMonthlyUsd ?? "").trim();
  const daysText = String(raw.stoppedAgeDays ?? "").trim();
  const minMonthlyUsd = Number(minText);
  const stoppedAgeDays = Number(daysText);
  if (!minText || !Number.isFinite(minMonthlyUsd) || minMonthlyUsd < 0 || minMonthlyUsd > 1_000_000) {
    return { ok: false, field: "minMonthlyUsd", error: "Monthly reference cost must be a number from 0 to 1,000,000." };
  }
  if (!daysText || !Number.isInteger(stoppedAgeDays) || stoppedAgeDays < 1 || stoppedAgeDays > 3650) {
    return { ok: false, field: "stoppedAgeDays", error: "Stopped launch age must be a whole number of days from 1 to 3650." };
  }
  const requiredTags = [...new Set(String(raw.requiredTags ?? "").split(",").map((value) => value.trim()).filter(Boolean))];
  if (requiredTags.length > 16 || requiredTags.some((key) => key.length > 128)) {
    return { ok: false, field: "requiredTags", error: "Use at most 16 required tag keys, each at most 128 characters." };
  }
  return { ok: true, thresholds: { minMonthlyUsd, stoppedAgeDays, requiredTags } };
}

/**
 * Snapshot review signals for EC2 instances in the normalized resource list. Mirrors
 * buildEc2AnomalySignals: rules are navigation context for the agent, not conclusions.
 */
function selectInvestigationCandidates(resources, thresholds, options) {
  const { now = Date.now(), rule = "all" } = options || {};
  const ID = /^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/;
  const all = [];
  const coverage = { instances: 0, unknownPrices: 0, unknownLaunchAge: 0, incompleteTags: 0 };
  for (const resource of resources || []) {
    if (!resource || resource.type !== "ec2-instance" || resource.state === "terminated" || !ID.test(resource.resourceId || "")) continue;
    coverage.instances += 1;
    const running = resource.state === "running";
    const stopped = resource.state === "stopped";
    const monthlyUsd = running && Number.isFinite(resource.monthly) ? resource.monthly : null;
    const launched = resource.launchTime ? Date.parse(resource.launchTime) : NaN;
    const launchAgeDays = Number.isFinite(launched) ? Math.floor((now - launched) / 86_400_000) : null;
    const tags = Array.isArray(resource.tags) ? resource.tags : [];
    const tagsComplete = !Number.isInteger(resource.tagCount) || resource.tagCount === tags.length;
    const keys = new Set(tags.map((tag) => tag && tag.key));
    const missingTags = tagsComplete ? thresholds.requiredTags.filter((key) => !keys.has(key)) : [];
    const rules = [];
    if (running && monthlyUsd === null) coverage.unknownPrices += 1;
    if (monthlyUsd !== null && monthlyUsd >= thresholds.minMonthlyUsd) rules.push("high_reference_cost");
    if (stopped && launchAgeDays === null) coverage.unknownLaunchAge += 1;
    if (stopped && launchAgeDays !== null && launchAgeDays >= thresholds.stoppedAgeDays) rules.push("aged_stopped");
    if (!tagsComplete) coverage.incompleteTags += 1;
    else if (tags.length === 0) rules.push("untagged");
    else if (missingTags.length) rules.push("missing_required_tags");
    if (!rules.length) continue;
    const usage = resource.usage && Number.isFinite(resource.usage.avgCpu)
      ? { days: resource.usage.days ?? null, avgCpu: resource.usage.avgCpu, peakCpu: Number.isFinite(resource.usage.peakCpu) ? resource.usage.peakCpu : null } : null;
    all.push({
      key: resource.key || resource.accountId + ":" + resource.region + ":" + resource.resourceId,
      instanceId: resource.resourceId, accountId: resource.accountId || null, profile: resource.profile ?? "", region: resource.region,
      name: resource.name || null, instanceType: resource.instanceType || null, state: resource.state || "unknown",
      monthlyUsd, launchAgeDays, missingTags, rules,
      waste: (Array.isArray(resource.findings) ? resource.findings : []).map((finding) => ({ kind: String(finding.kind || ""), title: String(finding.title || finding.kind || "") })).filter((item) => item.kind),
      usage,
    });
  }
  all.sort((a, b) => (b.monthlyUsd ?? -1) - (a.monthlyUsd ?? -1) || a.key.localeCompare(b.key));
  const counts = { high_reference_cost: 0, aged_stopped: 0, untagged: 0, missing_required_tags: 0 };
  for (const candidate of all) for (const name of candidate.rules) counts[name] += 1;
  const candidates = rule === "all" ? all : all.filter((candidate) => candidate.rules.includes(rule));
  return { candidates, total: all.length, counts, coverage };
}

/** Plain-language observations for one candidate; snapshot facts only. */
function describeInvestigationSignal(candidate, thresholds) {
  const money = (value) => "$" + Math.round(value).toLocaleString("en-US");
  const notes = [];
  if (candidate.rules.includes("high_reference_cost")) notes.push("Current on-demand equivalent " + money(candidate.monthlyUsd) + "/month meets the " + money(thresholds.minMonthlyUsd) + " review threshold. This is not measured billed spend.");
  if (candidate.rules.includes("aged_stopped")) notes.push("Stopped; launched " + candidate.launchAgeDays + " days ago. Time spent stopped and attached-storage charges are not established.");
  if (candidate.rules.includes("untagged")) notes.push("The complete tag list is empty.");
  if (candidate.rules.includes("missing_required_tags")) notes.push("Missing required tags: " + candidate.missingTags.join(", ") + ".");
  if (candidate.usage) notes.push("Scan CPU: average " + candidate.usage.avgCpu + "%" + (candidate.usage.peakCpu === null ? "" : ", peak " + candidate.usage.peakCpu + "%") + (candidate.usage.days ? " over " + candidate.usage.days + " days" : "") + ".");
  return notes;
}

/**
 * Groups the selected candidates into one agent request per account profile and region.
 * Returns { scopes, total } or { error } when the selection is empty or too large.
 */
function groupInvestigationScopes(candidates, selectedKeys, max) {
  const limit = Number.isInteger(max) && max > 0 ? max : 5;
  const wanted = new Set(selectedKeys || []);
  const picked = (candidates || []).filter((candidate) => wanted.has(candidate.key));
  if (!picked.length) return { error: "Select at least one instance to investigate." };
  if (picked.length > limit) return { error: "Select at most " + limit + " instances per investigation." };
  const scopes = new Map();
  for (const candidate of picked) {
    const id = candidate.profile + ":" + candidate.region;
    if (!scopes.has(id)) scopes.set(id, { id, profile: candidate.profile, region: candidate.region, accountId: candidate.accountId, keys: [], candidates: [] });
    const scope = scopes.get(id);
    scope.keys.push(candidate.key);
    scope.candidates.push({ instanceId: candidate.instanceId, rules: [...new Set(candidate.rules)].slice(0, 3) });
  }
  return { scopes: [...scopes.values()], total: picked.length };
}

/**
 * Display model for a report that already passed validateEc2AnomalyResponse. Strings stay
 * untrusted text; `names` maps accountId:region:instanceId to a known resource name.
 */
function shapeInvestigationReport(report, names) {
  const lookup = names || {};
  const round = (value) => Math.round(value * 10) / 10;
  const findings = (report.findings || []).map((finding) => {
    const key = report.accountId + ":" + report.region + ":" + finding.instanceId;
    const daily = [...(finding.cpuDaily || [])].sort((a, b) => a.date.localeCompare(b.date));
    const days = daily.length;
    return {
      key, instanceId: finding.instanceId, name: lookup[key] || finding.instanceId,
      observations: [...finding.observations], hypotheses: [...finding.hypotheses], nextSteps: [...finding.nextSteps],
      cpu: {
        days,
        average: days ? round(daily.reduce((sum, point) => sum + point.averagePercent, 0) / days) : null,
        maximum: days ? round(Math.max(...daily.map((point) => point.maximumPercent))) : null,
        insufficient: days < 5,
        daily: daily.map((point) => ({ date: point.date, average: round(point.averagePercent), maximum: round(point.maximumPercent) })),
      },
    };
  });
  return {
    requestId: report.requestId, status: report.status, accountId: report.accountId, profile: report.profile, region: report.region,
    window: { start: report.startDate, endExclusive: report.endExclusive },
    summary: report.summary, warnings: [...(report.warnings || [])], findings,
    evidence: (report.evidence || []).map((entry) => ({ tool: entry.tool, profile: entry.profile, region: entry.region, command: entry.command })),
  };
}

/** One status sentence for the run; `running`, counts and `mock` come from the view state. */
function investigationRunSummary({ running = false, reviewed = 0, requested = 0, completedScopes = 0, totalScopes = 0, errors = 0, canceled = false, mock = false } = {}) {
  const prefix = mock ? "Mock investigation · " : "";
  if (canceled) return prefix + "Investigation canceled after " + completedScopes + " of " + totalScopes + " account regions. Validated reports so far are kept below.";
  if (running) return prefix + "Investigating " + requested + " instance(s): " + completedScopes + " of " + totalScopes + " account regions done.";
  const tail = errors ? " " + errors + " account region(s) returned no validated report." : "";
  return prefix + "Agent reviewed " + reviewed + " of " + requested + " requested instance(s) across " + totalScopes + " account region(s)." + tail;
}

const styles = `
#view-investigations{display:grid;gap:16px}
#view-investigations .inv-card{padding:18px 20px;display:grid;gap:12px}
#view-investigations h2,#view-investigations h3,#view-investigations h4,#view-investigations h5{margin:0}
#view-investigations h2{font-size:18px}
#view-investigations h3{font-size:15px}
#view-investigations h4{font-size:14px}
#view-investigations h5{font-size:13px;margin-top:6px;color:var(--muted);font-weight:600}
#view-investigations p{margin:0}
#view-investigations .inv-controls{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:end}
#view-investigations .inv-controls label{display:grid;gap:4px;font-size:12px;color:var(--muted)}
#view-investigations .inv-controls .inv-grow{flex:1 1 220px}
#view-investigations .inv-controls input,#view-investigations .inv-controls select{color:var(--text);min-width:0}
#view-investigations .inv-controls input[type=number]{width:9em}
#view-investigations [aria-invalid=true]{border-color:var(--crit)}
#view-investigations .inv-error-text{color:var(--crit)}
#view-investigations .inv-fieldset{border:1px solid var(--line);border-radius:var(--radius);padding:10px 12px 12px;margin:0;display:grid;gap:10px;min-width:0}
#view-investigations .inv-fieldset legend{padding:0 6px;font-weight:600;font-size:13px}
#view-investigations .inv-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#view-investigations .inv-list{list-style:none;margin:0;padding:0;display:grid;gap:8px;max-height:min(60vh,640px);overflow:auto}
#view-investigations .inv-candidate{display:grid;grid-template-columns:auto 1fr auto;gap:4px 12px;align-items:start;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
#view-investigations .inv-candidate[data-selected]{border-color:var(--accent);background:var(--accent-wash)}
#view-investigations .inv-candidate input[type=checkbox]{margin:3px 0 0;width:16px;height:16px;accent-color:var(--accent)}
#view-investigations .inv-candidate label{display:grid;gap:2px;cursor:pointer;min-width:0}
#view-investigations .inv-name{font-weight:600;overflow-wrap:anywhere}
#view-investigations .inv-meta{grid-column:2/4;display:grid;gap:6px}
#view-investigations .inv-badges{display:flex;flex-wrap:wrap;gap:6px}
#view-investigations .inv-notes{margin:0;padding-left:18px;display:grid;gap:2px}
#view-investigations .inv-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#view-investigations .inv-scopes{list-style:none;margin:0;padding:0;display:grid;gap:6px}
#view-investigations .inv-scope{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;align-items:center;padding:8px 10px;border:1px solid var(--line);border-radius:10px}
#view-investigations .inv-dot{width:10px;height:10px;border-radius:50%;background:var(--c0)}
#view-investigations .inv-scope[data-phase=done] .inv-dot{background:var(--good)}
#view-investigations .inv-scope[data-phase=error] .inv-dot{background:var(--crit)}
#view-investigations .inv-scope[data-phase=canceled] .inv-dot{background:var(--warn)}
#view-investigations .inv-scope[data-active] .inv-dot{background:var(--accent);box-shadow:0 0 0 3px var(--accent-wash)}
#view-investigations .inv-scope .inv-detail{grid-column:2;overflow-wrap:anywhere}
#view-investigations progress{width:100%;height:8px;accent-color:var(--accent)}
#view-investigations .inv-errors{display:grid;gap:6px}
#view-investigations .inv-errors p{padding:8px 10px;border-left:3px solid var(--crit);background:var(--raised);border-radius:6px;overflow-wrap:anywhere}
#view-investigations .inv-report{border-top:1px solid var(--line);padding-top:14px;display:grid;gap:8px}
#view-investigations .inv-report:first-child{border-top:0;padding-top:0}
#view-investigations .inv-report-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#view-investigations .inv-report .badge[data-status=complete]{color:var(--text);background:color-mix(in oklab,var(--good) 18%,var(--surface))}
#view-investigations .inv-report .badge[data-status=partial]{color:var(--text);background:color-mix(in oklab,var(--warn) 20%,var(--surface))}
#view-investigations .inv-finding{border:1px solid var(--line);border-radius:10px;padding:10px 12px;display:grid;gap:6px;background:var(--raised)}
#view-investigations .inv-link{justify-self:start;padding:0;border:0;background:none;font-weight:650;font-size:14px;color:var(--accent-ink);text-align:left;white-space:normal;overflow-wrap:anywhere;text-decoration:underline;text-underline-offset:3px}
#view-investigations .inv-link:hover{background:none;color:var(--text)}
#view-investigations .inv-text{overflow-wrap:anywhere;white-space:pre-wrap}
#view-investigations .inv-lists ul{margin:2px 0 0;padding-left:18px;display:grid;gap:2px}
#view-investigations details summary{cursor:pointer;font-size:12px;color:var(--muted)}
#view-investigations table{border-collapse:collapse;font-size:12px;margin-top:6px;font-variant-numeric:tabular-nums}
#view-investigations th,#view-investigations td{padding:4px 10px;border-bottom:1px solid var(--line);text-align:right}
#view-investigations th:first-child,#view-investigations td:first-child{text-align:left}
#view-investigations caption{text-align:left;font-size:12px;color:var(--muted);padding-bottom:4px}
#view-investigations pre{margin:6px 0 0;padding:8px 10px;background:var(--track);border-radius:8px;font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere}
#view-investigations button:focus-visible,#view-investigations input:focus-visible,#view-investigations select:focus-visible,#view-investigations summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`;

const markup = `
<section class="card inv-card" aria-labelledby="investigations-title">
  <div>
    <h2 id="investigations-title">Investigations</h2>
    <p class="small muted">Pick instances with review signals and ask the EC2 agent to verify them with read-only AWS MCP and seven completed UTC days of CloudWatch CPU evidence. Signals are snapshot rules, not measured billing spikes or proof of idle capacity.</p>
  </div>
  <form id="investigations-form" class="inv-controls" aria-describedby="investigations-form-error">
    <label>Show signals<select id="investigations-rule">
      <option value="all">All signals</option>
      <option value="high_reference_cost">High estimated cost</option>
      <option value="untagged">Without tags</option>
      <option value="missing_required_tags">Missing required tags</option>
      <option value="aged_stopped">Older stopped instances</option>
    </select></label>
    <label>Monthly reference cost ≥ USD<input id="investigations-min-monthly" type="number" inputmode="decimal" min="0" max="1000000" step="any" value="500" required></label>
    <label>Stopped launch age ≥ days<input id="investigations-stopped-days" type="number" inputmode="numeric" min="1" max="3650" step="1" value="60" required></label>
    <label class="inv-grow">Required tag keys, comma separated<input id="investigations-required-tags" value="Owner,Environment" maxlength="500" autocomplete="off" spellcheck="false" data-1p-ignore></label>
  </form>
  <p id="investigations-form-error" class="small inv-error-text" role="alert"></p>
  <p id="investigations-summary" class="small muted" role="status" aria-live="polite"></p>
  <fieldset class="inv-fieldset" id="investigations-picker">
    <legend>Instances to investigate · up to 5</legend>
    <div class="inv-toolbar">
      <button type="button" id="investigations-select-top">Select top 5</button>
      <button type="button" class="ghost" id="investigations-clear">Clear selection</button>
      <span id="investigations-selected-count" class="small muted" aria-live="polite"></span>
    </div>
    <ul id="investigations-candidates" class="inv-list" aria-label="Instances with review signals"></ul>
    <button type="button" id="investigations-more" class="ghost" hidden>Show more</button>
  </fieldset>
  <div class="inv-actions">
    <button type="button" class="primary" id="investigations-run" disabled>Run investigation</button>
    <button type="button" id="investigations-cancel" hidden>Cancel investigation</button>
    <span id="investigations-elapsed" class="small muted"></span>
  </div>
  <p class="small muted">Instances in the same account and region share one agent request. The agent is read-only; names, tags and rules are passed as untrusted context. Launch age is measured from launch time, not time spent stopped.</p>
</section>
<section class="card inv-card" id="investigations-progress" aria-labelledby="investigations-progress-title" hidden>
  <h3 id="investigations-progress-title">Progress by account and region</h3>
  <p id="investigations-status" class="small" role="status" aria-live="polite"></p>
  <progress id="investigations-meter" max="1" value="0" aria-labelledby="investigations-progress-title"></progress>
  <ol id="investigations-scopes" class="inv-scopes"></ol>
</section>
<section class="card inv-card" id="investigations-results" aria-labelledby="investigations-results-title" hidden>
  <h3 id="investigations-results-title">Validated reports</h3>
  <p class="small muted">Agent text is shown as written and only after the scope, account, date window, instance IDs and cited commands match the request.</p>
  <div id="investigations-errors" class="inv-errors"></div>
  <div id="investigations-reports"></div>
</section>
`;

function initInvestigationsView(ctx) {
  const { h, lib, root } = ctx;
  const $ = (id) => root.querySelector("#" + id);
  const MAX = 5;
  const PAGE = 40;
  const RULES = { high_reference_cost: "High estimated cost", aged_stopped: "Stopped · older launch", untagged: "Without tags", missing_required_tags: "Missing required tags" };
  const PHASES = {
    queued: "Queued", plan: "Preparing the authorized request", creating_conversation: "Creating an authorized investigation conversation",
    invoking_agent: "Waiting for AWS MCP and CloudWatch evidence", response_received: "Validating the agent investigation",
    done: "Validated report", error: "No validated report", canceled: "Canceled",
  };
  const configuration = (ctx.boot && ctx.boot.configuration) || {};
  const accountLabels = new Map((configuration.accounts || []).map((account) => [account.profile, account.label || account.profile]));
  const scopeLabel = (profile, region) => (accountLabels.get(profile) || profile || "Default credentials") + " / " + region;
  const clip = (value, max) => { const text = String(value ?? ""); return text.length > max ? text.slice(0, max - 1) + "…" : text; };
  const state = {
    thresholds: null, view: null, selected: new Set(), touched: false, shown: PAGE, visible: false, dirty: true,
    controller: null, running: false, canceled: false, scopes: [], reports: [], errors: [], requested: 0, mock: false, startedAt: 0, timer: 0,
  };
  const inputs = { minMonthlyUsd: $("investigations-min-monthly"), stoppedAgeDays: $("investigations-stopped-days"), requiredTags: $("investigations-required-tags") };

  function readThresholds() {
    const parsed = lib.parseInvestigationThresholds({ minMonthlyUsd: inputs.minMonthlyUsd.value, stoppedAgeDays: inputs.stoppedAgeDays.value, requiredTags: inputs.requiredTags.value });
    for (const [field, input] of Object.entries(inputs)) {
      const invalid = !parsed.ok && parsed.field === field;
      input.setCustomValidity(invalid ? parsed.error : "");
      if (invalid) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
    }
    $("investigations-form-error").textContent = parsed.ok ? "" : parsed.error;
    return parsed.ok ? parsed.thresholds : null;
  }

  function resourceNames() {
    const names = {};
    for (const resource of ctx.resources() || []) if (resource && resource.key) names[resource.key] = resource.name || resource.resourceId;
    return names;
  }

  // ---------- Candidates ----------
  function render() {
    if (!state.visible) { state.dirty = true; return; }
    state.dirty = false;
    if (!state.running) state.thresholds = readThresholds();
    const thresholds = state.thresholds;
    const list = $("investigations-candidates");
    if (!thresholds) {
      state.view = null;
      $("investigations-summary").textContent = "Enter valid review settings to list candidates.";
      list.replaceChildren();
      $("investigations-more").hidden = true;
      renderControls();
      return;
    }
    const resources = ctx.resources() || [];
    state.view = lib.selectInvestigationCandidates(resources, thresholds, { now: Date.now(), rule: $("investigations-rule").value });
    const { candidates, counts, coverage, total } = state.view;
    const visibleKeys = new Set(candidates.map((candidate) => candidate.key));
    if (!state.running) {
      for (const key of [...state.selected]) if (!visibleKeys.has(key)) state.selected.delete(key);
      if (!state.touched && !state.selected.size) for (const candidate of candidates.slice(0, MAX)) state.selected.add(candidate.key);
    }
    $("investigations-summary").textContent = !ctx.data()
      ? "Waiting for the first scan…"
      : candidates.length + " shown of " + total + " instance(s) with review signals · " + counts.high_reference_cost + " high estimated cost · " + counts.untagged + " without tags · " + counts.missing_required_tags + " missing required tags · " + counts.aged_stopped + " older stopped. "
        + coverage.instances + " EC2 instances scanned; checks unavailable for " + coverage.unknownPrices + " unpriced running and " + coverage.unknownLaunchAge + " stopped without launch date.";
    const shown = candidates.slice(0, state.shown);
    list.replaceChildren(...(shown.length ? shown.map((candidate) => candidateRow(candidate, thresholds)) : [h("li", { class: "small muted", text: ctx.data() ? "No instances match these review signals. Unpriced instances or incomplete tags can hide signals; no billing or idle-capacity conclusion is implied." : "Candidates appear after the first scan completes." })]));
    $("investigations-more").hidden = candidates.length <= state.shown;
    $("investigations-more").textContent = "Show " + Math.min(PAGE, candidates.length - state.shown) + " more of " + (candidates.length - state.shown);
    renderControls();
  }

  function candidateRow(candidate, thresholds) {
    const checked = state.selected.has(candidate.key);
    const full = state.selected.size >= MAX && !checked;
    const title = candidate.name || candidate.instanceId;
    const box = h("input", {
      type: "checkbox", value: candidate.key, checked: checked || null, disabled: state.running || full || null,
      "aria-describedby": full ? "investigations-selected-count" : null,
      onchange: (event) => {
        state.touched = true;
        if (event.target.checked) { if (state.selected.size < MAX) state.selected.add(candidate.key); else event.target.checked = false; }
        else state.selected.delete(candidate.key);
        render();
        const again = [...$("investigations-candidates").querySelectorAll("input[type=checkbox]")].find((input) => input.value === candidate.key);
        if (again) again.focus();
      },
    });
    return h("li", { class: "inv-candidate", "data-selected": checked || null },
      h("label", {}, box, h("span", { class: "inv-name", text: title }), h("span", { class: "small muted", text: [candidate.instanceId, candidate.instanceType, candidate.state, scopeLabel(candidate.profile, candidate.region)].filter(Boolean).join(" · ") })),
      h("button", { type: "button", class: "ghost small", "aria-label": "Open details for " + title, text: "Details", onclick: () => ctx.openResource(candidate.key) }),
      h("div", { class: "inv-meta" },
        h("div", { class: "inv-badges" }, ...candidate.rules.map((rule) => h("span", { class: "badge", text: RULES[rule] || rule })), ...candidate.waste.map((item) => h("span", { class: "badge", text: "Waste: " + item.title }))),
        h("ul", { class: "inv-notes small" }, ...lib.describeInvestigationSignal(candidate, thresholds).map((note) => h("li", { text: note })))));
  }

  function renderControls() {
    const count = state.selected.size;
    $("investigations-selected-count").textContent = count + " of " + MAX + " selected" + (count >= MAX ? " · limit reached" : "");
    $("investigations-run").disabled = state.running || !state.thresholds || !count;
    $("investigations-run").textContent = count ? "Run investigation on " + count + " instance" + (count === 1 ? "" : "s") : "Run investigation";
    $("investigations-cancel").hidden = !state.running;
    $("investigations-select-top").disabled = state.running || !(state.view && state.view.candidates.length);
    $("investigations-clear").disabled = state.running || !count;
    for (const element of $("investigations-form").elements) element.disabled = state.running;
    $("investigations-picker").setAttribute("aria-busy", String(state.running));
  }

  // ---------- Progress ----------
  function renderProgress() {
    const total = state.scopes.length;
    if (!total) { $("investigations-progress").hidden = true; return; }
    $("investigations-progress").hidden = false;
    const completed = state.scopes.filter((scope) => ["done", "error", "canceled"].includes(scope.phase)).length;
    $("investigations-meter").max = total;
    $("investigations-meter").value = completed;
    $("investigations-meter").setAttribute("aria-valuetext", completed + " of " + total + " account regions done");
    $("investigations-status").textContent = lib.investigationRunSummary({
      running: state.running, canceled: state.canceled, mock: state.mock, requested: state.requested,
      reviewed: state.reports.reduce((sum, report) => sum + report.findings.length, 0),
      completedScopes: completed, totalScopes: total, errors: state.errors.length,
    });
    $("investigations-scopes").replaceChildren(...state.scopes.map((scope) => {
      const active = ["plan", "creating_conversation", "invoking_agent", "response_received"].includes(scope.phase);
      return h("li", { class: "inv-scope", "data-phase": scope.phase, "data-active": active || null },
        h("span", { class: "inv-dot", "aria-hidden": "true" }),
        h("strong", { text: scope.label + " · " + scope.candidates.length + " instance" + (scope.candidates.length === 1 ? "" : "s") }),
        h("span", { class: "inv-detail small muted", text: PHASES[scope.phase] + (scope.note ? " · " + scope.note : "") }));
    }));
  }

  function setPhase(scope, phase, note) {
    scope.phase = phase;
    scope.note = note || "";
    renderProgress();
  }

  function tick() {
    const seconds = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
    $("investigations-elapsed").textContent = state.running ? "Elapsed " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
  }

  // ---------- Results (agent text is untrusted: textContent only) ----------
  function textList(label, values) {
    if (!values || !values.length) return null;
    return h("div", {}, h("h5", { text: label }), h("ul", { class: "small" }, ...values.map((value) => h("li", { class: "inv-text", text: value }))));
  }

  function renderResults() {
    const any = state.reports.length || state.errors.length;
    $("investigations-results").hidden = !any;
    $("investigations-errors").replaceChildren(...state.errors.map((error) => h("p", { class: "small" }, h("strong", { text: error.label + ": " }), h("span", { text: error.message }))));
    $("investigations-reports").replaceChildren(...state.reports.map((report) => {
      const label = scopeLabel(report.profile, report.region);
      return h("article", { class: "inv-report", "aria-label": "Report for " + label },
        h("div", { class: "inv-report-head" }, h("h4", { text: label }), h("span", { class: "badge", "data-status": report.status, text: report.status === "complete" ? "Complete" : "Partial" }), report.mock ? h("span", { class: "badge", text: "Mock" }) : null),
        h("p", { class: "small muted", text: "Account " + report.accountId + " · CPU window " + report.window.start + " to " + report.window.endExclusive + " (end exclusive, UTC)" }),
        h("p", { class: "inv-text", text: report.summary }),
        textList("Limitations", report.warnings),
        ...report.findings.map((finding) => h("section", { class: "inv-finding", "aria-label": "Finding for " + finding.name },
          h("button", { type: "button", class: "inv-link", text: finding.name, "aria-label": "Open details for " + finding.name, onclick: () => ctx.openResource(finding.key) }),
          h("p", { class: "small muted", text: finding.instanceId }),
          h("p", { class: "small", text: finding.cpu.days
            ? "Mean of daily CPU averages " + finding.cpu.average.toFixed(1) + "% · maximum " + finding.cpu.maximum.toFixed(1) + "% · " + finding.cpu.days + "/7 days reported." + (finding.cpu.insufficient ? " Coverage is insufficient for a utilization conclusion." : "")
            : "No CPU samples returned; utilization is unknown." }),
          h("div", { class: "inv-lists" }, textList("Observations", finding.observations), textList("Possible causes · unconfirmed", finding.hypotheses), textList("Recommended checks", finding.nextSteps)),
          finding.cpu.days ? h("details", {}, h("summary", { text: "Daily CPU evidence" }),
            h("table", {}, h("caption", { text: "Daily CPU for " + finding.instanceId }),
              h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Date · UTC" }), h("th", { scope: "col", text: "Average %" }), h("th", { scope: "col", text: "Maximum %" }))),
              h("tbody", {}, ...finding.cpu.daily.map((point) => h("tr", {}, h("th", { scope: "row", text: point.date }), h("td", { text: point.average.toFixed(1) }), h("td", { text: point.maximum.toFixed(1) }))))))
            : null)),
        h("details", {}, h("summary", { text: "Agent-cited AWS MCP evidence (" + report.evidence.length + ")" }),
          ...report.evidence.map((entry) => h("pre", { text: entry.tool + " · " + entry.profile + " · " + entry.region + "\n" + entry.command }))));
    }));
  }

  // ---------- Agent run (host conversation client, same path as priority review) ----------
  async function requestPlan(body, signal) {
    const readJson = globalThis.readAgenticAppJsonResponse;
    if (typeof readJson !== "function") {
      const payload = await ctx.postJson("/api/anomaly-request", body);
      return payload && payload.data ? payload.data : payload;
    }
    const response = await fetch(ctx.route("/api/anomaly-request"), {
      method: "POST", credentials: "same-origin", signal,
      headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body),
    });
    return (await readJson(response, "Could not prepare the investigation.")).data;
  }

  async function investigateScope(scope, thresholds, invoke, signal) {
    setPhase(scope, "plan");
    try {
      const plan = await requestPlan({ kind: "anomalies", thresholds, profile: scope.profile, region: scope.region, candidates: scope.candidates }, signal);
      if (signal.aborted) return;
      const result = await invoke({
        agentId: plan.agentId || configuration.agentId, appId: "ec2", title: "EC2 investigation", message: plan.prompt, signal,
        clientContext: { dashboardKind: "ec2-anomalies", scope: plan.scope, requestId: plan.requestId, range: plan.range, instanceIds: plan.instanceIds, metricCommands: plan.metricCommands, inventoryCommand: plan.command, response_format: plan.responseFormat },
        onProgress: (phase) => { if (!signal.aborted && PHASES[phase]) setPhase(scope, phase); },
      });
      if (signal.aborted) return;
      if (result.structured_output_schema_id && result.structured_output_schema_id !== plan.responseFormat.schema_id) throw new Error("The investigation returned a different response format.");
      const report = lib.validateEc2AnomalyResponse(result.structured_output ?? result.content, plan);
      const shaped = lib.shapeInvestigationReport(report, resourceNames());
      shaped.mock = result.mock === true;
      state.mock = state.mock || shaped.mock;
      state.reports.push(shaped);
      setPhase(scope, "done", shaped.findings.length + " of " + scope.candidates.length + " reviewed" + (shaped.status === "partial" ? " · partial" : ""));
      ctx.activity("Investigator", "validated a " + shaped.status + " report for " + shaped.findings.length + " instance(s) in " + scope.label + ".");
    } catch (error) {
      if (signal.aborted) return;
      const message = clip(error && error.message ? error.message : error, 400);
      state.errors.push({ label: scope.label, message });
      setPhase(scope, "error", clip(message, 160));
      ctx.activity("Investigator", "could not investigate " + scope.label + ": " + clip(message, 160));
    }
    renderResults();
  }

  async function run() {
    if (state.running || !state.view || !state.thresholds) return;
    const grouped = lib.groupInvestigationScopes(state.view.candidates, [...state.selected], MAX);
    if (grouped.error) { ctx.toast(grouped.error); return; }
    const invoke = typeof ctx.invoke === "function" ? ctx.invoke : globalThis.invokeAgenticApp;
    if (typeof invoke !== "function") { ctx.toast("The agent conversation client is not loaded. Reload the dashboard."); return; }
    const controller = new AbortController();
    const signal = controller.signal;
    const thresholds = state.thresholds;
    Object.assign(state, {
      controller, running: true, canceled: false, reports: [], errors: [], mock: false, requested: grouped.total, startedAt: Date.now(),
      scopes: grouped.scopes.map((scope) => ({ ...scope, label: scopeLabel(scope.profile, scope.region), phase: "queued", note: "" })),
    });
    clearInterval(state.timer);
    state.timer = setInterval(tick, 1000);
    tick(); render(); renderProgress(); renderResults();
    $("investigations-progress").scrollIntoView({ block: "nearest", behavior: "smooth" });
    ctx.activity("Investigator", "started investigating " + grouped.total + " instance(s) across " + state.scopes.length + " account region(s).");
    const queue = [...state.scopes];
    const worker = async () => { while (queue.length && !signal.aborted) await investigateScope(queue.shift(), thresholds, invoke, signal); };
    await Promise.all([worker(), worker()]);
    if (signal.aborted || state.controller !== controller) return;
    finish();
    const reviewed = state.reports.reduce((sum, report) => sum + report.findings.length, 0);
    ctx.activity("Investigator", "finished: " + reviewed + " of " + grouped.total + " instance(s) reviewed" + (state.errors.length ? ", " + state.errors.length + " account region(s) without a validated report." : "."));
    ctx.toast(state.errors.length ? "Investigation finished with unavailable evidence." : "Investigation complete.");
  }

  function finish() {
    state.running = false;
    state.controller = null;
    clearInterval(state.timer);
    tick(); render(); renderProgress(); renderResults();
  }

  function cancel() {
    if (!state.running || !state.controller) return;
    state.controller.abort();
    state.canceled = true;
    for (const scope of state.scopes) if (!["done", "error"].includes(scope.phase)) { scope.phase = "canceled"; scope.note = ""; }
    finish();
    ctx.activity("Investigator", "investigation canceled by you.");
    $("investigations-run").focus();
  }

  // ---------- Events ----------
  $("investigations-form").addEventListener("submit", (event) => event.preventDefault());
  $("investigations-form").addEventListener("input", (event) => {
    if (event.target.id === "investigations-rule") return;
    state.shown = PAGE; render();
  });
  $("investigations-rule").addEventListener("change", () => { state.shown = PAGE; render(); ctx.queryChanged?.(); });
  // The header's Notify on Webex covers the selected candidates, or every listed candidate when none is selected.
  ctx.notifyTargets?.(() => state.selected.size ? [...state.selected] : (state.view ? state.view.candidates.map((candidate) => candidate.key) : []));
  ctx.bindQuery?.({ rule: "investigations-rule" }, () => { state.shown = PAGE; render(); });
  $("investigations-select-top").addEventListener("click", () => {
    if (!state.view) return;
    state.touched = true;
    state.selected = new Set(state.view.candidates.slice(0, MAX).map((candidate) => candidate.key));
    render();
  });
  $("investigations-clear").addEventListener("click", () => { state.touched = true; state.selected.clear(); render(); $("investigations-select-top").focus(); });
  $("investigations-more").addEventListener("click", () => { state.shown += PAGE; render(); });
  $("investigations-run").addEventListener("click", () => { void run(); });
  $("investigations-cancel").addEventListener("click", cancel);
  root.addEventListener("keydown", (event) => { if (event.key === "Escape" && state.running) { event.preventDefault(); cancel(); } });

  ctx.onData(() => render());
  ctx.onShow(() => { state.visible = true; render(); });
  renderControls();
}

export const investigationsView = {
  id: "investigations",
  label: "Investigations",
  styles,
  markup,
  lib: {
    parseInvestigationThresholds,
    selectInvestigationCandidates,
    describeInvestigationSignal,
    groupInvestigationScopes,
    shapeInvestigationReport,
    investigationRunSummary,
    validateEc2AnomalyResponse,
  },
  init: initInvestigationsView,
};

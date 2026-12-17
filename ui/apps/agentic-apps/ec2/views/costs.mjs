/**
 * Costs & analytics tab: fleet counts, on-demand cost estimates and waste savings, grouped by
 * account, region, owner, instance family/type, state, priority, lifecycle and hardware.
 * Built only from the shared /api/overview payload (ctx.data / ctx.resources); no extra routes.
 *
 * Every lib function and init are sent to the browser with toString(), so none of them may
 * reference anything outside its own body.
 */

/** Totals for the KPI row. Unknown = resources whose monthly estimate is not a finite number. */
function costSummary(resources) {
  const summary = { total: 0, monthly: 0, hourly: 0, daily: 0, known: 0, unknown: 0, savings: 0, instances: 0, running: 0, runningPriced: 0, stopped: 0, orphaned: 0 };
  for (const resource of resources || []) {
    summary.total += 1;
    if (Number.isFinite(resource.monthly)) { summary.monthly += resource.monthly; summary.known += 1; } else summary.unknown += 1;
    if (Number.isFinite(resource.savings)) summary.savings += resource.savings;
    if (resource.type === "ec2-instance") {
      summary.instances += 1;
      if (resource.state === "running") { summary.running += 1; if (Number.isFinite(resource.monthly)) summary.runningPriced += 1; }
      if (resource.state === "stopped") summary.stopped += 1;
    }
  }
  summary.orphaned = summary.total - summary.instances;
  summary.hourly = summary.monthly / 730;
  summary.daily = summary.hourly * 24;
  return summary;
}

/** The group a resource belongs to for one dimension, or null when the dimension does not apply. */
function dimensionOf(resource, dimension, names) {
  const accounts = (names && names.accounts) || {};
  const lifecycles = (names && names.lifecycles) || { delete: "DELETE", "recheck-6m": "Recheck in 6 months", "check-owner": "Check with owner" };
  const priorities = (names && names.priorities) || { critical: "Critical", essential: "Essential", "non-essential": "Non-essential" };
  const types = { "ec2-instance": "EC2 instances", "ebs-volume": "EBS volumes", "elastic-ip": "Elastic IPs" };
  const instance = resource.type === "ec2-instance";
  const none = (label) => ({ key: "@none", label });
  const capital = (value) => value.charAt(0).toUpperCase() + value.slice(1);
  switch (dimension) {
    case "account": {
      const key = resource.profile || resource.accountId;
      return key ? { key, label: accounts[key] || accounts[resource.accountId] || key } : none("Unknown account");
    }
    case "region": return resource.region ? { key: resource.region, label: resource.region } : none("Unknown region");
    case "owner": return resource.owner ? { key: resource.owner, label: resource.owner } : none("Unowned");
    case "type":
      if (!instance) return null;
      return resource.instanceType ? { key: resource.instanceType, label: resource.instanceType } : none("Unknown type");
    case "family": {
      if (!instance) return null;
      const family = String(resource.instanceType || "").split(".")[0];
      return family ? { key: family, label: family } : none("Unknown family");
    }
    case "state": {
      const state = String(resource.state || "");
      if (!state) return none("Unknown state");
      const labels = { available: "Available (unattached)", unassociated: "Unassociated" };
      return { key: state, label: labels[state] || capital(state) };
    }
    case "priority":
      if (!instance) return null;
      return resource.priority ? { key: resource.priority, label: priorities[resource.priority] || resource.priority } : none("Unclassified");
    case "lifecycle":
      return resource.lifecycle ? { key: resource.lifecycle, label: lifecycles[resource.lifecycle] || resource.lifecycle } : none("No lifecycle");
    case "resourceType": return { key: resource.type, label: types[resource.type] || String(resource.type || "Unknown") };
    case "cpu":
      if (!instance) return null;
      return resource.cpu ? { key: resource.cpu, label: resource.cpu } : none("Unknown architecture");
    case "gpu":
      if (!instance) return null;
      if (resource.gpu === true) return { key: "gpu", label: "GPU" };
      if (resource.gpu === false) return { key: "no-gpu", label: "No GPU" };
      return none("GPU unknown");
    case "platform":
      if (!instance) return null;
      return resource.platform ? { key: resource.platform, label: resource.platform } : none("Unknown OS");
    default: return null;
  }
}

/**
 * Groups items by keyOf(item) -> { key, label } (null skips the item), sums count, cost and
 * savings, sorts by the chosen measure and folds everything past `limit` into one "Other" row.
 */
function aggregate(items, keyOf, options) {
  const measure = (options && options.measure) || "cost";
  const limit = options && Number.isInteger(options.limit) ? options.limit : 8;
  const empty = () => ({ count: 0, known: 0, unknown: 0, monthly: 0, savings: 0 });
  const groups = new Map();
  for (const item of items || []) {
    const group = keyOf(item);
    if (!group) continue;
    const entry = groups.get(group.key) || { key: group.key, label: group.label, ...empty() };
    entry.count += 1;
    if (Number.isFinite(item.monthly)) { entry.known += 1; entry.monthly += item.monthly; } else entry.unknown += 1;
    if (Number.isFinite(item.savings)) entry.savings += item.savings;
    groups.set(group.key, entry);
  }
  const value = (group) => measure === "count" ? group.count : measure === "savings" ? group.savings : group.monthly;
  const add = (sum, group) => ({ ...sum, count: sum.count + group.count, known: sum.known + group.known, unknown: sum.unknown + group.unknown, monthly: sum.monthly + group.monthly, savings: sum.savings + group.savings });
  const all = [...groups.values()].sort((a, b) => value(b) - value(a) || b.count - a.count || String(a.label).localeCompare(String(b.label)));
  const rows = all.slice(0, limit);
  if (all.length > limit) {
    const rest = all.slice(limit);
    rows.push(rest.reduce(add, { key: null, label: "Other (" + rest.length + " more)", other: true, ...empty() }));
  }
  const withValue = rows.map((row) => ({ ...row, value: value(row) }));
  return { rows: withValue, totals: all.reduce(add, empty()), groups: all.length, max: Math.max(0, ...withValue.map((row) => row.value)) };
}

/** Savings by waste rule, from the findings attached to each resource. */
function wasteByRule(resources, rules) {
  const groups = new Map();
  for (const resource of resources || []) {
    for (const finding of resource.findings || []) {
      const kind = finding.kind || "other";
      const entry = groups.get(kind) || { key: kind, label: (rules && rules[kind] && rules[kind].title) || finding.title || kind, count: 0, known: 0, unknown: 0, monthly: 0, savings: 0 };
      entry.count += 1;
      if (Number.isFinite(finding.savingsUsd)) { entry.known += 1; entry.savings += finding.savingsUsd; } else entry.unknown += 1;
      groups.set(kind, entry);
    }
  }
  const rows = [...groups.values()].sort((a, b) => b.savings - a.savings || b.count - a.count || a.label.localeCompare(b.label)).map((row) => ({ ...row, value: row.savings }));
  const totals = rows.reduce((sum, row) => ({ count: sum.count + row.count, known: sum.known + row.known, unknown: sum.unknown + row.unknown, monthly: 0, savings: sum.savings + row.savings }), { count: 0, known: 0, unknown: 0, monthly: 0, savings: 0 });
  return { rows, totals, groups: rows.length, max: Math.max(0, ...rows.map((row) => row.value)) };
}

/** Highest priced resources (monthly estimate above zero), most expensive first. */
function topSpenders(resources, limit) {
  const size = Number.isInteger(limit) ? limit : 10;
  return (resources || []).filter((resource) => Number.isFinite(resource.monthly) && resource.monthly > 0)
    .sort((a, b) => b.monthly - a.monthly || String(a.name || a.resourceId).localeCompare(String(b.name || b.resourceId)) || String(a.key).localeCompare(String(b.key)))
    .slice(0, size);
}

/** Adds the CPU architecture category (x86, Graviton, ...) from raw instance metadata. */
function attachCpu(resources, instances) {
  const categories = new Map();
  for (const row of instances || []) {
    const architecture = String(row.architecture || "").toLowerCase();
    const manufacturer = String(row.cpuManufacturer || "").trim().toLowerCase();
    let category = architecture ? "Other architecture" : "Unknown architecture";
    if (architecture.startsWith("x86") || architecture === "i386") category = "x86";
    else if (architecture.startsWith("arm")) category = ["aws", "amazon web services"].includes(manufacturer) ? "Graviton" : manufacturer ? "Other Arm" : "Arm · manufacturer unknown";
    categories.set(row.accountId + ":" + row.region + ":" + row.instanceId, category);
  }
  return (resources || []).map((resource) => resource.type === "ec2-instance" ? { ...resource, cpu: categories.get(resource.key) || "Unknown architecture" } : resource);
}

/**
 * Overview search text for a clicked group, using only syntax the Overview parser understands:
 * account profile, region name, "owned by x" / "no owner", state words, priority words,
 * "lifecycle delete|recheck|check with owner" / "no lifecycle", resource type words, waste flags
 * and plain text (instance type, family prefix, platform). Returns null when nothing fits.
 */
function searchFor(dimension, key, options) {
  if (key === null || key === undefined) return null;
  const value = String(key);
  const prefix = options && options.instancesOnly ? "instances " : "";
  const query = (() => {
    switch (dimension) {
      case "account": return value === "@none" ? null : prefix + value;
      case "region": return value === "@none" ? null : prefix + value;
      case "owner":
        if (value === "@none") return prefix + "no owner";
        return prefix + (/^[\w.@+-]/.test(value) ? "owned by " + value : value);
      case "type": return value === "@none" ? null : "instances " + value;
      case "family": return value === "@none" ? null : "instances " + value + ".";
      case "state":
        if (["running", "stopped", "pending", "stopping"].includes(value)) return value;
        if (value === "available") return "unattached volumes";
        if (value === "unassociated") return "elastic ips";
        return value === "@none" ? null : "instances";
      case "priority":
        if (value === "@none") return "no priority";
        return ["critical", "essential", "non-essential"].includes(value) ? value : null;
      case "lifecycle": {
        const map = { "@none": "no lifecycle", delete: "lifecycle delete", "recheck-6m": "lifecycle recheck", "check-owner": "lifecycle check with owner" };
        return map[value] ? prefix + map[value] : null;
      }
      case "resourceType": return { "ec2-instance": "instances", "ebs-volume": "volumes", "elastic-ip": "elastic ips" }[value] || null;
      case "gpu": return value === "gpu" ? "gpu" : null;
      case "platform": return value === "@none" ? null : "instances " + value;
      case "waste": return { idle: "idle", oversized: "oversized", "stopped-long": "stopped over 30 days", "unattached-volume": "unattached volumes", "idle-address": "elastic ips" }[value] || null;
      default: return null;
    }
  })();
  return query ? query.slice(0, 200) : null;
}

/** USD with a fixed number of decimals, or an em dash for unknown values. */
function usd(value, digits) {
  if (!Number.isFinite(value)) return "—";
  const places = Number.isInteger(digits) ? digits : 0;
  return "$" + value.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
}

/** Text shown at the right of a bar: the measure, plus how many estimates are unknown. */
function valueText(row, measure) {
  const dollars = (value) => "$" + Math.round(value).toLocaleString("en-US");
  if (measure === "count") return { main: row.count.toLocaleString("en-US"), note: "" };
  if (measure === "savings") return { main: row.known || !row.unknown ? dollars(row.savings) : "Unknown", note: row.unknown ? "+" + row.unknown + " unknown" : "" };
  return { main: row.known ? dollars(row.monthly) : "Unpriced", note: row.unknown ? "+" + row.unknown + " unpriced" : "" };
}

/** One sentence describing a bar, used for its tooltip and accessible name. */
function describeRow(row, measure, totals) {
  const dollars = (value) => "$" + Math.round(value).toLocaleString("en-US");
  const share = (part, whole) => whole > 0 ? Math.round((part / whole) * 1000) / 10 + "%" : "0%";
  const plural = (count, word) => count.toLocaleString("en-US") + " " + word + (count === 1 ? "" : "s");
  const total = totals || { count: 0, monthly: 0, savings: 0 };
  if (measure === "savings") {
    return row.label + ": " + dollars(row.savings) + " per month savings, " + share(row.savings, total.savings) + " of savings, " + plural(row.count, "finding") + (row.unknown ? ", " + row.unknown + " with unknown savings" : "");
  }
  const cost = row.known ? dollars(row.monthly) + " per month" : "unpriced";
  const unknown = row.unknown && row.known ? ", " + row.unknown + " unpriced" : "";
  if (measure === "count") return row.label + ": " + plural(row.count, "resource") + ", " + share(row.count, total.count) + " of resources, " + cost + unknown;
  return row.label + ": " + cost + unknown + ", " + share(row.monthly, total.monthly) + " of known cost, " + plural(row.count, "resource");
}

const styles = `
#view-costs{--costs-cost:var(--c1);--costs-save:var(--c2);--costs-count:color-mix(in oklab,var(--muted) 72%,var(--surface))}
#view-costs .costs-wrap{display:grid;gap:16px;padding-block:4px 24px}
#view-costs .costs-head{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between}
#view-costs .costs-head h2{font-size:18px}
#view-costs .costs-head p{margin-top:2px}
#view-costs .costs-controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
#view-costs .costs-seg{display:inline-flex;gap:2px;padding:3px;border:1px solid var(--line);border-radius:11px;background:var(--surface)}
#view-costs .costs-seg button{border:0;background:transparent;color:var(--muted);padding:5px 11px;border-radius:8px;font-size:13px}
#view-costs .costs-seg button:hover{color:var(--text);background:var(--raised)}
#view-costs .costs-seg button[aria-pressed=true]{background:var(--raised);color:var(--text);box-shadow:inset 0 0 0 1px var(--line-2)}
#view-costs .costs-key{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:12px}
#view-costs .costs-swatch{width:10px;height:10px;border-radius:3px;background:var(--costs-cost)}
#view-costs .costs-note{color:var(--muted);font-size:12px;max-width:110ch}
#view-costs .costs-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px}
#view-costs .costs-kpi{display:grid;gap:2px;padding:14px 16px;align-content:start}
#view-costs .costs-kpi span{color:var(--muted);font-size:12px}
#view-costs .costs-kpi strong{font-size:24px;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
#view-costs .costs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:12px}
#view-costs .costs-card{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;align-content:start;min-width:0;padding:14px 16px}
#view-costs .costs-card h3{font-size:14px}
#view-costs .costs-card-head p{color:var(--muted);font-size:12px}
#view-costs .costs-bars{display:grid;gap:2px}
#view-costs .costs-bar{display:grid;grid-template-columns:minmax(0,9.5rem) minmax(0,1fr) auto;align-items:center;gap:10px;width:100%;margin:0;padding:4px 6px;border:0;border-radius:6px;background:transparent;color:var(--text);font:inherit;font-size:12px;font-weight:400;text-align:left;white-space:normal;box-shadow:none}
#view-costs button.costs-bar{cursor:pointer}
#view-costs button.costs-bar:hover,#view-costs button.costs-bar:focus-visible{background:var(--raised)}
#view-costs .costs-lab{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
#view-costs .costs-track{display:block;height:10px;border-radius:3px;background:var(--track);overflow:hidden}
#view-costs .costs-fill{display:block;height:100%;border-radius:3px}
#view-costs .costs-val{min-width:4.75rem;text-align:right;white-space:nowrap;color:var(--text);font-variant-numeric:tabular-nums}
#view-costs .costs-val small{display:block;color:var(--muted);font-size:11px;line-height:1.2}
#view-costs .costs-empty{color:var(--muted);font-size:12px;padding:6px 0}
#view-costs details summary{cursor:pointer;color:var(--muted);font-size:12px;width:max-content}
#view-costs details[open] summary{margin-bottom:6px}
#view-costs .costs-table-wrap{overflow-x:auto}
#view-costs table{width:100%;border-collapse:collapse;font-size:12px}
#view-costs th,#view-costs td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
#view-costs th{color:var(--muted);font-weight:500}
#view-costs tfoot td{font-weight:600}
#view-costs .costs-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
#view-costs .costs-link{display:inline;margin:0;padding:0;border:0;background:transparent;color:var(--accent-ink,var(--accent));font-weight:600;text-align:left;white-space:normal;cursor:pointer}
#view-costs .costs-link:hover{text-decoration:underline;background:transparent}
#view-costs .costs-sub{display:block;color:var(--muted);font-size:11px}
#view-costs .costs-tip{position:fixed;z-index:60;pointer-events:none;max-width:300px;padding:6px 9px;font-size:12px;color:var(--text);background:var(--raised);border:1px solid var(--line-2);border-radius:8px;box-shadow:0 8px 24px rgb(0 0 0/.25)}
@media (max-width:520px){#view-costs .costs-bar{grid-template-columns:minmax(0,6.5rem) minmax(0,1fr) auto}#view-costs .costs-kpi strong{font-size:20px}}
`;

const markup = `<div class="costs-wrap">
  <header class="costs-head">
    <div><h2 id="costs-title">Costs &amp; analytics</h2><p id="costs-freshness" class="small muted" role="status" aria-live="polite">Waiting for the first fleet scan…</p></div>
    <div class="costs-controls">
      <div class="costs-seg" role="group" aria-label="Bar measure" id="costs-measure">
        <button type="button" data-measure="cost" aria-pressed="true">Monthly cost</button>
        <button type="button" data-measure="count" aria-pressed="false">Resource count</button>
      </div>
      <div class="costs-seg" role="group" aria-label="Resources included" id="costs-scope">
        <button type="button" data-scope="all" aria-pressed="true">All resources</button>
        <button type="button" data-scope="ec2" aria-pressed="false">EC2 instances</button>
      </div>
      <span class="costs-key" id="costs-key"><i class="costs-swatch" id="costs-swatch" aria-hidden="true"></i><span id="costs-key-text">Estimated USD / month</span></span>
    </div>
  </header>
  <p class="costs-note">On-demand list-price estimates, not billed spend. Running instances are modeled at 730 hours a month and stopped instances at $0 compute; EBS volume and Elastic IP estimates use us-east-1 list prices. Attached storage, data transfer, Spot, Reserved Instances, Savings Plans and licenses are excluded. Click a bar to search Overview for that group.</p>
  <div id="costs-kpis" class="costs-kpis" aria-label="Cost summary"></div>
  <section class="card costs-card" aria-labelledby="costs-waste-title">
    <div class="costs-card-head"><h3 id="costs-waste-title">Waste savings by rule · USD / month</h3><p>Open findings from 14 days of CloudWatch CPU, EBS state and Elastic IP association.</p></div>
    <div id="costs-waste" class="costs-bars"></div>
    <details><summary>Show as table</summary><div class="costs-table-wrap" id="costs-waste-table"></div></details>
  </section>
  <div id="costs-grid" class="costs-grid"></div>
  <section class="card costs-card" aria-labelledby="costs-top-title">
    <div class="costs-card-head"><h3 id="costs-top-title">Top spenders</h3><p>Ten highest monthly estimates in this view. Open one to see details and actions.</p></div>
    <div class="costs-table-wrap" id="costs-top"></div>
  </section>
  <div id="costs-tip" class="costs-tip" role="tooltip" hidden></div>
</div>`;

function initCostsView(ctx) {
  const { h, lib, root } = ctx;
  const $ = (id) => root.querySelector("#" + id);
  const configuration = (ctx.boot && ctx.boot.configuration) || {};
  const accountNames = {};
  for (const account of configuration.accounts || []) {
    accountNames[account.profile] = account.label || account.profile;
    if (account.accountId) accountNames[account.accountId] = account.label || account.profile;
  }
  const COLORS = { cost: "var(--costs-cost)", count: "var(--costs-count)", savings: "var(--costs-save)" };
  const KEY_TEXT = { cost: "Estimated USD / month", count: "Resources" };
  const CARDS = [
    ["account", "By account", "Every scanned account."],
    ["region", "By region", "Every scanned region."],
    ["owner", "By owner", "Owner label, else a configured owner tag."],
    ["family", "By instance family", "EC2 instances."],
    ["type", "By instance type", "EC2 instances."],
    ["state", "By state", "Instance state; volumes and Elastic IPs show their own state."],
    ["priority", "By priority", "EC2 instances; workload priority labels."],
    ["lifecycle", "By lifecycle", "Lifecycle labels."],
    ["resourceType", "By resource type", "Instances, unattached EBS volumes and unassociated Elastic IPs."],
    ["cpu", "By CPU architecture", "EC2 instances. Graviton needs AWS processor metadata."],
    ["gpu", "By GPU presence", "EC2 instances. Unknown GPU metadata is not counted as no GPU."],
    ["platform", "By operating system", "EC2 instances, from the platform AWS reports."],
  ];
  const state = { measure: "cost", scope: "all", dirty: true };
  const tip = $("costs-tip");

  function showTip(text, x, y) {
    tip.textContent = text;
    tip.hidden = false;
    const width = tip.offsetWidth; const height = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, x + 14)) + "px";
    tip.style.top = Math.max(8, Math.min(window.innerHeight - height - 8, y + 14)) + "px";
  }
  function hideTip() { tip.hidden = true; }
  function attachTip(node, text) {
    node.addEventListener("pointermove", (event) => showTip(text, event.clientX, event.clientY));
    node.addEventListener("pointerleave", hideTip);
    node.addEventListener("focus", () => { const box = node.getBoundingClientRect(); showTip(text, box.left + box.width / 3, box.bottom - 6); });
    node.addEventListener("blur", hideTip);
  }
  root.addEventListener("keydown", (event) => { if (event.key === "Escape") hideTip(); });

  const grid = $("costs-grid");
  for (const [dimension, title, subtitle] of CARDS) {
    grid.append(h("section", { class: "card costs-card", "aria-labelledby": "costs-title-" + dimension },
      h("div", { class: "costs-card-head" }, h("h3", { id: "costs-title-" + dimension, text: title }), h("p", { text: subtitle })),
      h("div", { id: "costs-bars-" + dimension, class: "costs-bars" }),
      h("details", {}, h("summary", { text: "Show as table" }), h("div", { class: "costs-table-wrap", id: "costs-table-" + dimension }))));
  }

  function renderBars(container, aggregation, measure, dimension) {
    if (!aggregation.rows.length) {
      container.replaceChildren(h("p", { class: "costs-empty", text: "No matching resources in this view." }));
      return;
    }
    container.replaceChildren(...aggregation.rows.map((row) => {
      const query = row.other ? null : lib.searchFor(dimension, row.key, { instancesOnly: state.scope === "ec2" });
      const description = lib.describeRow(row, measure, aggregation.totals);
      const text = lib.valueText(row, measure);
      const width = aggregation.max > 0 && row.value > 0 ? Math.max(0.75, (row.value / aggregation.max) * 100) : 0;
      const node = h(query ? "button" : "div", {
        class: "costs-bar" + (row.other ? " costs-other" : ""),
        type: query ? "button" : null,
        role: query ? null : "img",
        "aria-label": description + (query ? ". Search Overview for " + query : ""),
        onclick: query ? () => { hideTip(); ctx.search(query); } : null,
      },
      h("span", { class: "costs-lab", text: row.label }),
      h("span", { class: "costs-track", "aria-hidden": "true" }, h("span", { class: "costs-fill", style: "width:" + width + "%;background:" + COLORS[measure] })),
      h("span", { class: "costs-val", "aria-hidden": "true" }, h("strong", { text: text.main }), ...(text.note ? [h("small", { text: text.note })] : [])));
      attachTip(node, description + (query ? " · Click to search" : ""));
      return node;
    }));
  }

  function renderTable(container, aggregation, measure, groupHeading) {
    if (!aggregation.rows.length) { container.replaceChildren(h("p", { class: "costs-empty", text: "No data." })); return; }
    const head = measure === "savings"
      ? [groupHeading, "Findings", "Unknown savings", "Savings USD / month"]
      : [groupHeading, "Resources", "Priced", "Unpriced", "Est. USD / month", "Savings USD / month"];
    const cells = (row) => measure === "savings"
      ? [row.label, row.count.toLocaleString("en-US"), row.unknown.toLocaleString("en-US"), lib.usd(row.savings, 0)]
      : [row.label, row.count.toLocaleString("en-US"), row.known.toLocaleString("en-US"), row.unknown.toLocaleString("en-US"), row.known ? lib.usd(row.monthly, 0) : "Unpriced", lib.usd(row.savings, 0)];
    const totals = { ...aggregation.totals, label: "Total" };
    const tr = (values, tag) => h("tr", {}, ...values.map((value, index) => h(index === 0 && tag === "td" ? "th" : tag, { class: index ? "costs-num" : null, scope: index === 0 && tag === "td" ? "row" : tag === "th" ? "col" : null, text: value })));
    container.replaceChildren(h("table", {},
      h("thead", {}, tr(head, "th")),
      h("tbody", {}, ...aggregation.rows.map((row) => tr(cells(row), "td"))),
      h("tfoot", {}, tr(cells(totals), "td"))));
  }

  function kpi(label, value, sub) {
    return h("article", { class: "card costs-kpi" }, h("span", { text: label }), h("strong", { text: value }), h("small", { class: "muted", text: sub }));
  }

  function renderTop(rows) {
    const container = $("costs-top");
    if (!rows.length) { container.replaceChildren(h("p", { class: "costs-empty", text: "No priced resources in this view." })); return; }
    const types = { "ec2-instance": "EC2 instance", "ebs-volume": "EBS volume", "elastic-ip": "Elastic IP" };
    const head = ["Resource", "Account / region", "Size", "Owner", "USD / hour", "USD / month", "Savings / month"];
    container.replaceChildren(h("table", {},
      h("thead", {}, h("tr", {}, ...head.map((label, index) => h("th", { scope: "col", class: index > 3 ? "costs-num" : null, text: label })))),
      h("tbody", {}, ...rows.map((resource) => h("tr", {},
        h("td", {}, h("button", { type: "button", class: "costs-link", text: resource.name || resource.resourceId, onclick: () => ctx.openResource(resource.key) }),
          h("span", { class: "costs-sub", text: types[resource.type] + " · " + resource.resourceId })),
        h("td", { text: (accountNames[resource.profile] || resource.profile || resource.accountId) + " / " + resource.region }),
        h("td", { text: resource.instanceType || (resource.sizeGiB ? resource.sizeGiB + " GiB " + (resource.volumeType || "") : "—") }),
        h("td", { text: resource.owner || "Unowned" }),
        h("td", { class: "costs-num", text: lib.usd(resource.monthly / 730, 3) }),
        h("td", { class: "costs-num", text: lib.usd(resource.monthly, 0) }),
        h("td", { class: "costs-num", text: resource.savings ? lib.usd(resource.savings, 0) : "—" }))))));
  }

  function renderFreshness(raw) {
    if (!raw) { $("costs-freshness").textContent = "Waiting for the first fleet scan…"; return; }
    const parts = [];
    if (raw.completedAt) parts.push("Fleet scan finished " + new Date(raw.completedAt).toLocaleString());
    if (raw.scanning) parts.push("scanning now");
    const scopes = raw.scopes || [];
    const incomplete = scopes.filter((scope) => scope.status === "error" || scope.status === "stale").length;
    if (scopes.length) parts.push(scopes.length + " account/region scopes" + (incomplete ? ", " + incomplete + " incomplete" : ""));
    if (raw.labelStatus === "unavailable") parts.push("labels unavailable, owners from tags only");
    $("costs-freshness").textContent = parts.join(" · ") || "No fleet scan yet.";
  }

  function render() {
    state.dirty = false;
    hideTip();
    const raw = ctx.data();
    renderFreshness(raw);
    for (const button of root.querySelectorAll("[data-measure]")) button.setAttribute("aria-pressed", String(button.dataset.measure === state.measure));
    for (const button of root.querySelectorAll("[data-scope]")) button.setAttribute("aria-pressed", String(button.dataset.scope === state.scope));
    $("costs-swatch").style.background = COLORS[state.measure];
    $("costs-key-text").textContent = KEY_TEXT[state.measure];
    const all = lib.attachCpu(ctx.resources() || [], (raw && raw.instances) || []);
    const rows = state.scope === "ec2" ? all.filter((resource) => resource.type === "ec2-instance") : all;
    const summary = lib.costSummary(rows);
    const known = summary.known > 0 || summary.total === 0;
    $("costs-kpis").replaceChildren(
      kpi("Estimated monthly", known ? lib.usd(summary.monthly, 0) : "—", summary.unknown ? "Known estimates only; " + summary.unknown + " unpriced" : "All resources priced"),
      kpi("Per hour · per day", known ? lib.usd(summary.hourly, 2) : "—", known ? lib.usd(summary.daily, 0) + " per day at 24 h" : "No priced resources"),
      kpi("Running instances priced", summary.runningPriced.toLocaleString("en-US") + " / " + summary.running.toLocaleString("en-US"), summary.running ? Math.round((summary.runningPriced / summary.running) * 100) + "% have an on-demand rate" : "No running instances"),
      kpi("Recoverable waste", lib.usd(summary.savings, 0), summary.monthly > 0 ? Math.round((summary.savings / Math.max(summary.monthly, summary.savings)) * 100) + "% of estimated spend" : "From open findings"),
      kpi("Resources in view", summary.total.toLocaleString("en-US"), summary.running + " running · " + summary.stopped + " stopped · " + summary.orphaned + " volumes and IPs"));
    const names = { accounts: accountNames, lifecycles: (raw && raw.lifecycles) || undefined };
    for (const [dimension, title] of CARDS) {
      const aggregation = lib.aggregate(rows, (resource) => lib.dimensionOf(resource, dimension, names), { measure: state.measure, limit: 8 });
      renderBars($("costs-bars-" + dimension), aggregation, state.measure, dimension);
      renderTable($("costs-table-" + dimension), aggregation, state.measure, title.replace(/^By /, "").replace(/^./, (c) => c.toUpperCase()));
    }
    const waste = lib.wasteByRule(rows, (raw && raw.rules) || {});
    renderBars($("costs-waste"), waste, "savings", "waste");
    renderTable($("costs-waste-table"), waste, "savings", "Rule");
    renderTop(lib.topSpenders(rows, 10));
    if (!raw) for (const id of ["costs-waste", ...CARDS.map(([dimension]) => "costs-bars-" + dimension)]) $(id).replaceChildren(h("p", { class: "costs-empty", text: "Loading the fleet scan…" }));
    else if (!all.length && raw.scanning) for (const id of ["costs-waste", ...CARDS.map(([dimension]) => "costs-bars-" + dimension)]) $(id).replaceChildren(h("p", { class: "costs-empty", text: "The inventory agent is scanning accounts and regions…" }));
  }

  for (const button of root.querySelectorAll("[data-measure]")) button.addEventListener("click", () => { state.measure = button.dataset.measure; render(); });
  for (const button of root.querySelectorAll("[data-scope]")) button.addEventListener("click", () => { state.scope = button.dataset.scope; render(); });
  ctx.onData(() => { if (root.hidden) state.dirty = true; else render(); });
  ctx.onShow(() => { if (state.dirty) render(); });
  if (!root.hidden) render();
}

export const costsView = {
  id: "costs",
  label: "Costs & analytics",
  styles,
  markup,
  lib: { costSummary, dimensionOf, aggregate, wasteByRule, topSpenders, attachCpu, searchFor, usd, valueText, describeRow },
  init: initCostsView,
};

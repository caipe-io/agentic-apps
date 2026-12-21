// These helpers are serialized with the view. Use the resolved owner email, including tag aliases.
export function workspaceRows(resources, { scope, viewer, account, priority, query, accounts = [] }) {
  const email = String(viewer || "").trim().toLowerCase();
  const names = new Map(accounts.map((item) => [item.profile, item.label]));
  const needle = String(query || "").trim().toLowerCase();
  return resources.filter((row) => {
    const instance = row.type === "ec2-instance";
    const group = instance ? row.priority || "unclassified" : "other";
    if (scope === "mine" && (!email || row.ownerEmail?.trim().toLowerCase() !== email)) return false;
    if (scope === "missing" && row.ownerEmail) return false;
    if (["critical", "non-essential", "unclassified"].includes(scope) && group !== scope) return false;
    if (priority && group !== priority) return false;
    if (account && row.profile !== account) return false;
    return !needle || [row.name, row.resourceId, row.profile, names.get(row.profile), row.accountId,
      row.region, row.owner, row.ownerEmail, row.instanceType, row.type].some((value) => value?.toLowerCase().includes(needle));
  });
}

export function workspaceStatus(row) {
  if (row.ownerReply?.decision === "keep") return "Keep online requested";
  if (row.type !== "ec2-instance" || row.priority !== "non-essential" || row.state !== "running") return row.state;
  if (row.ownerReply?.decision === "stop") return "OK to stop";
  if (!row.ownerEmail) return "Missing email";
  return row.notice ? "Awaiting reply" : "To notify";
}

export function workspaceChanges(rows, priority, canEdit) {
  return rows.filter((row) => row.type === "ec2-instance" && canEdit(row) && row.priority !== priority &&
    !(priority === "non-essential" && (row.priority === "critical" || row.ownerReply?.decision === "keep")))
    .map((row) => ({ row, priority }));
}

const scopes = [
  ["mine", "My Resources", "M16 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0"],
  ["critical", "Critical Resources", "M12 2 3 6v6q0 6 9 10 9-4 9-10V6Z M8 12l3 3 5-6"],
  ["non-essential", "Non-essential", "M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11Z"],
  ["all", "All Resources", "M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5"],
  ["unclassified", "Unclassified", "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9 9a3 3 0 1 1 4 3q-1 .5-1 2 M12 17h.01"],
  ["missing", "Missing email", "M20 11V5H3v14h11 M3 5l9 7 8-7 M19 14v3 M19 20h.01"],
];
const icon = (path) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

export const workspaceView = {
  id: "workspace",
  label: "Workspace",
  lib: { workspaceRows, workspaceStatus, workspaceChanges },
  markup: `
  <nav aria-label="Resource views" class="ws-nav">
    <p class="ws-kicker">Workspace</p>
    ${scopes.map(([id, title, path]) => `${id === "unclassified" ? '<p class="ws-kicker">Needs attention</p>' : ""}
      <button type="button" data-scope="${id}">${icon(path)}${title}<span></span></button>`).join("")}
  </nav>
  <div class="ws-main">
    <label class="ws-picker">View <select id="workspace-scope">
      ${scopes.map(([id, title]) => `<option value="${id}">${title}</option>`).join("")}
    </select></label>
    <div class="ws-row">
      <div class="ws-fill"><h1 id="workspace-title">My Resources</h1><p class="muted" id="workspace-note"></p></div>
      <div class="ws-switch" role="group" aria-label="Layout">
        <button data-layout="table">${icon("M3 4h18v16H3z M3 9h18 M3 14h18 M10 9v11")}Table</button>
        <button data-layout="board">${icon("M3 4h18v16H3z M9 4v16 M15 4v16")}Board</button>
      </div>
      <select id="workspace-layout" aria-label="Layout" hidden><option value="table">Table</option><option value="board">Board</option></select>
      <button id="workspace-notify" class="primary" hidden>${icon("M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z")}<span>Notify via Webex</span></button>
    </div>
    <section id="workspace-summary" aria-label="Resource summary" hidden></section>
    <div class="ws-row">
      <input type="search" id="workspace-search" aria-label="Search workspace" placeholder="Search resources or owners" maxlength="200">
      <select id="workspace-account" aria-label="Account"><option value="">All accounts</option></select>
      <select id="workspace-priority" aria-label="Filter by priority"><option value="">All priorities</option></select>
      <button class="ghost" id="workspace-reset" hidden>Reset filters</button>
      <label class="ws-all"><input type="checkbox" id="workspace-all"> Select all <span id="workspace-total"></span></label>
    </div>
    <div class="ws-row" id="workspace-bulk" hidden>
      <strong id="workspace-selected" role="status"></strong>
      <button id="workspace-clear" class="ghost">Clear</button>
      <select id="workspace-assign" aria-label="Set priority for selected instances"><option value="">Set priority…</option></select>
      <button id="workspace-message">Notify selected</button>
    </div>
    <p id="workspace-feedback" role="status" hidden></p>
    <div id="workspace-results" aria-live="off"><p class="muted">Loading resources…</p></div>
    <button id="workspace-more" hidden>Show more</button>
  </div>`,
  init: function initWorkspace(ctx) {
    const { h, lib, root } = ctx;
    const el = (name) => root.querySelector("#workspace-" + name);
    const { accounts, shutdown } = ctx.boot.configuration;
    const scope = el("scope"), layout = el("layout"), search = el("search");
    const account = el("account"), priority = el("priority"), assign = el("assign");
    const selected = new Set();
    const scopes = [...root.querySelectorAll("[data-scope]")];
    const groups = new Map([["unclassified", "Unclassified"], ["critical", "Critical"], ["essential", "Essential"],
      ["non-essential", "Non-essential"], ["other", "Volumes & IPs"]]);
    const colors = ["var(--warn)", "var(--crit)", "var(--c1)", "var(--accent)", "var(--c0)"];
    const page = 60;
    let limit = page, rows = [], saving = false;
    for (const item of accounts) account.append(new Option(item.label || item.profile, item.profile));
    for (const [value, label] of groups) {
      priority.append(new Option(label, value));
      if (!["other", "unclassified"].includes(value)) assign.append(new Option(label, value));
    }
    const groupOf = (r) => r.type === "ec2-instance" ? r.priority || "unclassified" : "other";
    const money = (list) => {
      const priced = list.filter((row) => Number.isFinite(row.monthly));
      return priced.length ? ctx.money(priced.reduce((sum, row) => sum + row.monthly, 0)) : "—";
    };
    const current = () => selected.size ? rows.filter((row) => selected.has(row.key)) : rows;
    const targets = () => current().map((r) => r.key);
    const feedback = (text) => { el("feedback").textContent = text; el("feedback").hidden = !text; };
    const button = (text, onclick) => h("button", { type: "button", text, onclick });
    const note = (text) => h("span", { class: "small muted", text });
    function summary() {
      const section = el("summary");
      section.hidden = !rows.length;
      if (!rows.length) return;
      const plan = rows.filter((r) => r.priority === "non-essential" && r.state === "running");
      const outreach = scope.value === "non-essential";
      const bucket = (r) => outreach ? lib.workspaceStatus(r) : groupOf(r);
      const totals = new Map();
      for (const row of rows) totals.set(bucket(row), (totals.get(bucket(row)) || 0) + 1);
      let edge = 0;
      const stops = [], legend = h("div", { class: "ws-legend" });
      const categories = outreach ? [...totals.keys()] : [...groups.keys()];
      categories.forEach((key, i) => {
        const count = totals.get(key);
        if (!count) return;
        const start = edge, color = colors[i % colors.length];
        edge += 100 * count / rows.length;
        stops.push(color + " " + start + "% " + edge + "%");
        legend.append(h("div", {}, h("i", { style: "background:" + color }), outreach ? key : groups.get(key), h("b", { text: count })));
      });
      const owners = new Set(plan.filter((r) => lib.workspaceStatus(r) === "To notify" && ctx.canEditResource(r)).map((r) => r.ownerEmail));
      const approved = plan.filter((r) => r.ownerReply?.decision === "stop").length;
      const accountCount = new Set(rows.map((r) => r.profile)).size;
      const unpriced = rows.filter((r) => !Number.isFinite(r.monthly)).length;
      const critical = scope.value === "critical";
      section.replaceChildren(
        h("div", { class: "ws-breakdown" }, h("div", { class: "ws-ring", style: "background:conic-gradient(" + stops.join(",") + ")" },
          h("strong", { text: rows.length })), legend),
        h("div", {}, note(critical ? "Running instances" : outreach ? "Owners to notify" : "Shutdown candidates"),
          h("strong", { text: critical ? rows.filter((r) => r.state === "running").length : outreach ? owners.size : plan.length }),
          note(critical ? "Outside the shutdown plan" : approved + " approved · " + (plan.length - approved) + " pending approval")),
        h("div", {}, note("Estimated monthly cost"), h("strong", { text: money(rows) }),
          note(unpriced ? unpriced + " without pricing" : accountCount + (accountCount === 1 ? " account" : " accounts"))));
    }
    function selection() {
      const size = selected.size;
      el("all").checked = size > 0 && size === rows.length;
      el("all").indeterminate = size > 0 && size < rows.length;
      el("all").disabled = !rows.length || saving;
      el("total").textContent = "(" + rows.length + ")";
      el("bulk").hidden = !size;
      el("selected").textContent = size + " selected";
      assign.hidden = !ctx.canEditLabels();
      assign.disabled = saving || !current().some((r) => r.type === "ec2-instance" && ctx.canEditResource(r));
      el("notify").hidden = !!size || !ctx.canReviewNotices();
      el("notify").disabled = !rows.length;
      el("message").hidden = !ctx.canReviewNotices();
      el("message").textContent = ctx.canNotifyOwners() ? "Notify selected" : "Preview Webex";
      el("notify").querySelector("span").textContent = ctx.canNotifyOwners() ? "Notify via Webex" : "Preview Webex";
    }
    function fields(row) {
      const name = row.name || row.resourceId;
      const check = h("input", { type: "checkbox", checked: selected.has(row.key), disabled: saving,
        "aria-label": "Select " + name, onchange: () => {
          if (check.checked) selected.add(row.key); else selected.delete(row.key);
          selection();
        } });
      const open = button(name, () => ctx.openResource(row.key));
      open.title = row.resourceId;
      open.className = "ws-name";
      const status = lib.workspaceStatus(row);
      const info = h("div", { class: "ws-info" }, open, ctx.accountBadge(row.profile, { region: row.region }),
        h("span", { class: "small", text: (row.instanceType || (row.type === "ec2-instance" ? "Instance" : row.type === "ebs-volume" ? "Volume" : "IP")) + " · " + status }),
        !ctx.canEditResource(row) ? note(ctx.labelReadOnlyReason(row)) : null);
      const keep = row.ownerReply?.decision === "keep";
      const badge = ctx.priorityBadge(row);
      if (keep && badge?.tagName === "SELECT" && row.priority !== "non-essential") {
        badge.querySelector('[value="non-essential"]').disabled = true;
        badge.title = "Keep online requested. Open resource details to review the reply.";
      }
      return [check, info, badge || note("Not applicable"), ctx.lifecycleBadge(row),
        ctx.ownerEmailEditor(row) || note("Missing email"), h("strong", { class: "num", text: ctx.money(row.monthly) })];
    }
    function table(items) {
      const labels = ["Select", "Resource", "Priority", "Lifecycle", "Owner email", "Cost / mo"];
      return h("table", { "aria-label": scope.selectedOptions[0].textContent },
        h("thead", {}, h("tr", {}, labels.map((text) => h("th", { scope: "col" }, text === "Select" ? h("span", { class: "sr-only", text }) : text)))),
        h("tbody", {}, items.map((row) => h("tr", {}, fields(row).map((cell, i) => h("td", { "data-label": labels[i], class: i === 4 ? "ws-owner" : null }, cell))))));
    }
    function board() {
      const columns = [];
      for (const [id, name] of groups) {
        const items = rows.filter((r) => groupOf(r) === id);
        if (!items.length) continue;
        const cards = items.slice(0, limit).map((row) => {
          const [check, info, badge, life, email, cost] = fields(row);
          return h("article", {}, h("div", { class: "ws-row" }, info, check), email, h("div", { class: "ws-row" }, badge, life), cost);
        });
        columns.push(h("section", {}, h("div", { class: "ws-row" }, h("h3", { text: name + " · " + items.length }),
          note(money(items) + " / mo")), cards));
      }
      return h("div", { class: "ws-board" }, columns);
    }
    function render() {
      if (root.hidden || !ctx.data()) return;
      const viewer = ctx.data().viewer?.email;
      const resources = ctx.resources();
      for (const item of scopes) {
        const id = item.dataset.scope;
        item.setAttribute("aria-pressed", String(scope.value === id));
        item.querySelector("span").textContent = lib.workspaceRows(resources, { scope: id, viewer }).length;
      }
      for (const item of root.querySelectorAll("[data-layout]")) item.setAttribute("aria-pressed", String(item.dataset.layout === layout.value));
      el("title").textContent = scope.selectedOptions[0].textContent;
      el("note").textContent = {
        mine: viewer ? "Resources linked to " + viewer + " across AWS accounts." : "No signed-in email available. Choose All Resources to browse inventory.",
        critical: "Critical instances stay online during shutdown.",
        "non-essential": "Only running instances enter the shutdown plan." + (shutdown?.stopDate ? " Target date " + shutdown.stopDate + "." : ""),
        unclassified: "Choose a priority for instances without one.",
        missing: "Add an owner email to enable Webex notices.",
        all: "EC2 instances, EBS volumes and unassociated Elastic IPs.",
      }[scope.value];
      rows = lib.workspaceRows(resources, { viewer, accounts, scope: scope.value, account: account.value, priority: priority.value, query: search.value });
      const keys = new Set(rows.map((r) => r.key));
      for (const key of selected) if (!keys.has(key)) selected.delete(key);
      summary();
      selection();
      const cards = layout.value === "board";
      el("more").hidden = cards ? ![...groups.keys()].some((g) => rows.filter((r) => groupOf(r) === g).length > limit) : rows.length <= limit;
      el("reset").hidden = !account.value && !priority.value && !search.value;
      el("results").replaceChildren(rows.length ? (cards ? board() : table(rows.slice(0, limit))) :
        h("div", { class: "empty-state" }, ctx.data().scanning ? "Scanning accounts…" : "No matching resources. ",
          button("View all resources", () => switchScope("all"))));
    }
    function update() {
      limit = page;
      selected.clear();
      feedback("");
      render();
      ctx.queryChanged();
    }
    function switchScope(value) {
      scope.value = value;
      account.value = priority.value = search.value = "";
      update();
    }
    for (const item of scopes) item.onclick = () => switchScope(item.dataset.scope);
    for (const item of root.querySelectorAll("[data-layout]")) item.onclick = () => {
      layout.value = item.dataset.layout;
      render();
      ctx.queryChanged();
    };
    scope.onchange = () => switchScope(scope.value);
    search.oninput = account.onchange = priority.onchange = update;
    el("reset").onclick = () => switchScope(scope.value);
    el("all").onchange = () => {
      selected.clear();
      if (el("all").checked) for (const r of rows) selected.add(r.key);
      render();
    };
    el("clear").onclick = () => { selected.clear(); render(); };
    el("more").onclick = () => { limit += page; render(); };
    el("notify").onclick = el("message").onclick = () => ctx.notify(targets(), {
      scope: selected.size ? selected.size + " selected resources" : el("title").textContent + " · " + rows.length + " resources",
    });
    assign.onchange = async () => {
      const value = assign.value;
      assign.value = "";
      if (!value || saving) return;
      const changes = lib.workspaceChanges(current(), value, ctx.canEditResource);
      const skipped = selected.size - changes.length;
      if (!changes.length) { feedback("No eligible changes. Check priority, resource type, account access and Keep online replies."); return; }
      saving = true;
      feedback("Saving priority on " + changes.length + " instances…");
      render();
      try {
        const results = await ctx.savePriorities(changes);
        const failures = results.filter((item) => item.error);
        results.forEach((item, index) => { if (!item.error) selected.delete(changes[index].row.key); });
        feedback((results.length - failures.length) + " saved · " + skipped + " unchanged" +
          (failures.length ? " · " + failures.length + " failed. " + failures[0].error : ""));
      } finally { saving = false; render(); }
    };
    ctx.bindQuery({ scope: "workspace-scope", layout: "workspace-layout", q: "workspace-search", account: "workspace-account", priority: "workspace-priority" }, () => {
      selected.clear(); limit = page; feedback(""); render();
    });
    ctx.notifyTargets(targets);
    ctx.onShow(render);
    ctx.onData(render);
    ctx.onLabels(render);
  },
  styles: `
#view-workspace{display:grid;grid-template-columns:204px minmax(0,1fr);gap:24px;align-items:start}
#view-workspace .ws-nav{display:grid;gap:4px;position:sticky;top:124px}
#view-workspace .ws-nav button,#view-workspace .ws-switch button{font-size:13px;background:none;border-color:transparent;color:var(--muted);padding:9px}
#view-workspace .ws-nav button{justify-content:flex-start;gap:8px}
#view-workspace .ws-nav span{margin-inline-start:auto;font-size:12px;font-variant-numeric:tabular-nums}
#view-workspace .ws-kicker{text-transform:uppercase;letter-spacing:1.1px;font-weight:650;font-size:11px;color:var(--muted);padding:10px}
#view-workspace .ws-nav button[aria-pressed=true],#view-workspace .ws-switch button[aria-pressed=true],#view-workspace .ws-nav button:hover,#view-workspace .ws-switch button:hover{background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace .ws-main{display:grid;gap:16px;min-width:0;container-type:inline-size}
#view-workspace .ws-picker{display:none}
#view-workspace .ws-row,#view-workspace .ws-all{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
#view-workspace .ws-fill{flex:1 1 265px}
#view-workspace h1{font-size:clamp(24px,3vw,32px);letter-spacing:-.04em;line-height:1.25;margin-bottom:5px}
#view-workspace .ws-switch{display:flex;padding:3px;background:var(--surface);border:1px solid var(--line);border-radius:11px}
#view-workspace .ws-switch button{padding:6px 10px}
#view-workspace :is(select,input){max-width:100%;min-width:0;font-size:13px}
#view-workspace #workspace-search{flex:1 1 210px;max-width:350px}
#view-workspace .ws-all{font-size:13px;margin-inline-start:auto}
#view-workspace #workspace-bulk,#view-workspace #workspace-feedback{background:var(--accent-wash);padding:10px 14px;border-radius:10px;font-size:13px}
#view-workspace #workspace-clear{margin-inline-end:auto}
#view-workspace #workspace-message{color:var(--accent-ink)}
#view-workspace #workspace-summary{display:grid;grid-template-columns:1.3fr 1fr 1fr;background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px 0}
#view-workspace #workspace-summary>div{display:grid;align-content:center;gap:5px;padding-inline:clamp(12px,1.6vw,28px)}
#view-workspace #workspace-summary>div+div{border-left:1px solid var(--line)}
#view-workspace #workspace-summary strong{font-size:26px;font-variant-numeric:tabular-nums;line-height:1.25}
#view-workspace #workspace-summary .ws-breakdown{display:flex;align-items:center;gap:18px}
#view-workspace .ws-ring{width:76px;aspect-ratio:1;display:grid;place-items:center;border-radius:50%;flex:none}
#view-workspace #workspace-summary .ws-ring strong{background:var(--surface);border-radius:50%;width:60px;aspect-ratio:1;display:grid;place-items:center;font-size:19px}
#view-workspace .ws-legend{flex:auto;font-size:12px;color:var(--muted);display:grid;gap:3px}
#view-workspace .ws-legend div{display:flex;align-items:center;gap:6px}
#view-workspace .ws-legend i{width:7px;height:7px;border-radius:50%;flex:none}
#view-workspace .ws-legend b{margin-inline-start:auto;color:var(--text)}
#view-workspace #workspace-results{min-width:0}
#view-workspace table{background:var(--surface);width:100%;border:1px solid var(--line);border-radius:14px;border-collapse:separate;border-spacing:0;overflow:hidden}
#view-workspace :is(th,td){padding:11px 9px;text-align:start;vertical-align:middle;font-size:13px;white-space:normal;overflow-wrap:anywhere}
#view-workspace th{background:var(--raised);color:var(--muted);font-size:12px}
#view-workspace td{border-top:1px solid var(--line);border-bottom:0}
#view-workspace :is(td,th):last-child{text-align:end;padding-right:14px}
#view-workspace .ws-owner{width:23%;min-width:150px}
#view-workspace .ws-info{display:grid;grid-template-columns:minmax(0,1fr);gap:3px;justify-items:start;min-width:0;flex:1;overflow-wrap:anywhere}
#view-workspace .ws-name{white-space:normal;overflow-wrap:anywhere;text-align:start;border:0;padding:0;background:none;font-weight:650}
#view-workspace .ws-info .acct{white-space:normal;overflow-wrap:anywhere}
#view-workspace .ws-info .acct>i{flex:none}
#view-workspace .badge[data-priority=essential]{background-color:color-mix(in oklab,var(--c1) 15%,var(--surface));color:light-dark(#2056ad,#adcfff)}
#view-workspace .ws-name:hover{color:var(--accent-ink);text-decoration:underline}
#view-workspace .ws-info .small{color:var(--muted)}
#view-workspace .ws-board{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:12px;align-items:start}
#view-workspace .ws-board section{display:grid;gap:10px;padding:10px;min-width:0;background:var(--track);border-radius:14px}
#view-workspace .ws-board section>.ws-row{justify-content:space-between}
#view-workspace .ws-board h3{font-size:14px}
#view-workspace .ws-board article{display:grid;gap:12px;padding:14px;background:var(--surface);border-radius:10px;border:1px solid var(--line);min-width:0}
#view-workspace .ws-board article strong{text-align:end}
#view-workspace :is(tr,article):has(input:checked){background:var(--accent-wash)}
#view-workspace .ws-board article :is(.ws-info,.life,.email-edit,.ws-row){max-width:100%;min-width:0}
#view-workspace .ws-board article>div:first-child{align-items:start}
#view-workspace .ws-board article>div:first-child input{flex:none}
#view-workspace .ws-board article .ws-name{font-size:14px}
#view-workspace .ws-board article>strong{border-top:1px solid var(--line);padding-top:8px}
#view-workspace input[type=checkbox]{cursor:pointer}
@media(max-width:1130px){
 #view-workspace{display:block}
 #view-workspace .ws-nav{display:none}
 #view-workspace .ws-picker{display:flex;gap:12px;align-items:center;font-weight:600}
 #view-workspace .ws-picker select{color:var(--accent-ink);background:var(--accent-wash)}
}
@container (width < 860px){
 #view-workspace #workspace-summary{grid-template-columns:1.4fr 1fr}
 #view-workspace #workspace-summary>div:last-child{display:none}
 #view-workspace table,#view-workspace tbody{display:block;background:none;border:0}
 #view-workspace thead{display:none}
 #view-workspace tbody tr{display:grid;grid-template-columns:1fr 1fr;gap:10px;position:relative;background:var(--surface);border:1px solid var(--line);padding:15px;border-radius:12px;margin-bottom:12px}
 #view-workspace tbody td{display:block;padding:0;border:none;min-width:0;width:auto}
 #view-workspace tbody td.ws-owner{width:100%;min-width:0}
 #view-workspace tbody td:first-child{position:absolute;right:16px;top:16px}
 #view-workspace tbody td:nth-child(2){grid-column:1/-1;padding-right:25px}
 #view-workspace tbody td[data-label]::before{content:none}
 #view-workspace tbody td:nth-child(n+3)::before{content:attr(data-label);display:block;font-size:12px;color:var(--muted);margin-bottom:3px}
}
@container (width < 540px){
 #view-workspace #workspace-summary{grid-template-columns:1fr}
 #view-workspace #workspace-summary>div+div{display:none}
 #view-workspace tbody tr{grid-template-columns:1fr}
 #view-workspace .ws-fill{flex-basis:100%}
 #view-workspace .ws-all{margin:0}
 #view-workspace #workspace-search{flex-basis:100%}
 #view-workspace .ws-main input:not([type=checkbox]),#view-workspace select{font-size:16px}
}
`,
};

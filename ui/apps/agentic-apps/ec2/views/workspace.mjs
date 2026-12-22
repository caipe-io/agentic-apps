import { matchesInstanceName, parseInstanceGlobs } from "../instance-globs.mjs";

// These helpers are serialized together with the view.
export function teamKey(value) {
  return String(value ?? "").trim().normalize("NFC").toLowerCase();
}

export function resourceTeams(resource) {
  const teams = new Map();
  for (const { key, value } of resource.tags || []) {
    if (teamKey(key) !== "team") continue;
    const name = String(value ?? "").trim();
    if (name && !teams.has(teamKey(name))) teams.set(teamKey(name), name);
  }
  return teams;
}

export function workspaceTeams(resources) {
  const teams = new Map();
  for (const row of resources) {
    for (const [key, name] of resourceTeams(row)) {
      const team = teams.get(key);
      if (team) team.count += 1;
      else teams.set(key, { key, name, count: 1 });
    }
  }
  return [...teams.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function workspaceRows(resources, { scope, viewer, account, priority, team, query, excludeNames = [], accounts = [] }) {
  const email = String(viewer || "").trim().toLowerCase();
  const names = new Map(accounts.map((item) => [item.profile, item.label]));
  const teamFilter = teamKey(team);
  const terms = teamKey(query).split(/\s+/).filter(Boolean);
  return resources.filter((row) => {
    const instance = row.type === "ec2-instance";
    if (instance && matchesInstanceName(row.name, excludeNames)) return false;
    const group = instance ? row.priority || "unclassified" : "other";
    if (scope === "mine" && (row.ownerExclusion || !email || row.ownerEmail?.trim().toLowerCase() !== email)) return false;
    if (scope === "missing" && (row.ownerExclusion || row.ownerEmail)) return false;
    if (["critical", "non-essential", "unclassified"].includes(scope) && group !== scope) return false;
    if (priority && group !== priority) return false;
    if (account && row.profile !== account) return false;
    if (scope === "teams" || teamFilter || terms.length) {
      const teams = resourceTeams(row);
      if (scope === "teams" && !teams.size) return false;
      if (teamFilter && !teams.has(teamFilter)) return false;
      const fields = [row.name, row.resourceId, row.profile, names.get(row.profile), row.accountId,
        row.region, row.owner, row.ownerEmail, row.instanceType, row.type, ...teams.keys()].map(teamKey);
      return terms.every((term) => fields.some((value) => value.includes(term)));
    }
    return true;
  });
}

export function workspaceStatus(row) {
  if (row.ownerReply?.decision === "keep") return "Keep online requested";
  if (row.type !== "ec2-instance" || row.priority !== "non-essential" || row.state !== "running") return row.state;
  if (row.ownerReply?.decision === "stop") return "OK to stop";
  if (row.ownerExclusion) return row.ownerExclusion;
  if (!row.ownerEmail) return "Missing email";
  return row.notice ? "Awaiting reply" : "To notify";
}

export function shutdownStage(row) {
  if (row.type !== "ec2-instance" || row.priority !== "non-essential" || row.ownerReply?.decision === "keep") return null;
  if (row.state === "stopped") return "stopped";
  if (!["running", "stopping", "pending"].includes(row.state)) return null;
  if (row.ownerReply?.decision === "stop") return "confirmed";
  return row.notice ? "notified" : "tagged";
}

export function workspaceChanges(rows, priority, canEdit) {
  return rows.filter((row) => row.type === "ec2-instance" && canEdit(row) && row.priority !== priority &&
    !(priority === "non-essential" && (row.priority === "critical" || row.ownerReply?.decision === "keep")))
    .map((row) => ({ row, priority }));
}

export const resourceScopes = [
  ["mine", "My Resources"],
  ["all", "All Resources"],
  ["teams", "Teams"],
  ["critical", "Critical Resources"],
  ["non-essential", "Non-essential"],
  ["unclassified", "Unclassified"],
  ["missing", "Missing email"],
];
const icon = (path) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

export const workspaceView = {
  id: "workspace",
  label: "Workspace",
  lib: { matchesInstanceName, parseInstanceGlobs, workspaceRows, workspaceStatus, workspaceChanges, shutdownStage, resourceTeams, workspaceTeams, teamKey },
  markup: `
  <select id="workspace-scope" aria-label="Resource view" hidden>
    ${resourceScopes.map(([id, title]) => `<option value="${id}">${title}</option>`).join("")}
  </select>
  <div class="ws-main">
    <div class="ws-row">
      <div class="ws-fill"><h1 id="workspace-title">My Resources</h1><p class="muted" id="workspace-note"></p></div>
      <div class="ws-switch" role="group" aria-label="Layout">
        <button data-layout="table">${icon("M3 4h18v16H3z M3 9h18 M3 14h18 M10 9v11")}Table</button>
        <button data-layout="board">${icon("M3 4h18v16H3z M9 4v16 M15 4v16")}Shutdown board</button>
      </div>
      <select id="workspace-layout" aria-label="Layout" hidden><option value="table">Table</option><option value="board">Board</option></select>
      <button id="workspace-notify" class="primary" hidden>${icon("M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z")}<span>Notify via Webex</span></button>
    </div>
    <section id="workspace-summary" aria-label="Resource summary" hidden></section>
    <div class="ws-row">
      <input type="search" id="workspace-search" aria-label="Search workspace" placeholder="Search resources, owners or teams" maxlength="200">
      <select id="workspace-account" aria-label="Account" hidden><option value="">All accounts</option></select>
      <select id="workspace-team" aria-label="Team" data-url-open hidden><option value="">All teams</option></select>
      <select id="workspace-priority" aria-label="Filter by priority" hidden><option value="">All priorities</option></select>
      <button type="button" id="workspace-filter-toggle" aria-expanded="false" aria-controls="workspace-filters">Filters</button>
      <label class="ws-all"><input type="checkbox" id="workspace-all"> Select all <span id="workspace-total"></span></label>
    </div>
    <div class="ws-row" id="workspace-active-filters" aria-label="Applied filters" hidden></div>
    <div id="workspace-filters" class="ws-filters" hidden>
      <div id="workspace-filter-options"></div>
      <form id="workspace-exclusions">
        <label for="workspace-globs">Exclude instance names</label>
        <div class="ws-row">
          <input id="workspace-globs" type="text" placeholder="*-bastion, example-?" aria-describedby="workspace-glob-help" autocomplete="off">
          <button type="submit">Apply exclusions</button>
        </div>
        <p id="workspace-glob-help" class="small muted">Separate patterns with commas. * matches any text and ? matches one character. Hides matching VMs from this browser’s workspace and its Webex batches only.</p>
        <span id="workspace-glob-status" class="small" role="status"></span>
      </form>
      <button class="ghost" id="workspace-reset" hidden>Reset filters</button>
    </div>
    <div class="ws-row ws-team-links" id="workspace-team-links" role="group" aria-label="Browse teams" hidden></div>
    <div class="ws-row" id="workspace-bulk" hidden>
      <strong id="workspace-selected" role="status"></strong>
      <button id="workspace-clear" class="ghost">Clear</button>
      <select id="workspace-assign" aria-label="Set priority for selected instances" hidden><option value="">Set priority…</option></select>
      <button type="button" id="workspace-assign-button" aria-haspopup="dialog">Set priority</button>
      <button id="workspace-message">Notify selected</button>
    </div>
    <p id="workspace-feedback" role="status" hidden></p>
    <div id="workspace-stage-jumps" class="ws-stage-jumps" role="group" aria-label="Jump to a board column" hidden></div>
    <div id="workspace-results" aria-live="off"><p class="muted">Loading resources…</p></div>
    <button id="workspace-more" hidden>Show more</button>
  </div>
  <dialog id="workspace-choice" class="modal narrow" aria-labelledby="workspace-choice-title">
    <div class="d-head"><h2 id="workspace-choice-title"></h2><form method="dialog"><button>Cancel</button></form></div>
    <div class="d-body ws-choice-list" id="workspace-choice-list"></div>
  </dialog>`,
  init: function initWorkspace(ctx) {
    const { h, lib, root } = ctx;
    const el = (name) => root.querySelector("#workspace-" + name);
    const { accounts, shutdown } = ctx.boot.configuration;
    const scope = el("scope"), layout = el("layout"), search = el("search");
    const account = el("account"), priority = el("priority"), assign = el("assign"), team = el("team");
    let teams = [];
    let filterText = "";
    let excludeNames = [], storageKey;
    const globs = el("globs"), globStatus = el("glob-status");
    function loadExclusions() {
      const viewer = ctx.data()?.viewer;
      const identity = viewer?.subject || viewer?.email;
      const key = identity ? JSON.stringify(["ec2-exclusions", ctx.boot.basePath, identity]) : null;
      if (storageKey === key) return;
      storageKey = key;
      excludeNames = [];
      try {
        if (key) excludeNames = lib.parseInstanceGlobs(localStorage.getItem(key) || "");
      } catch {
        globStatus.textContent = "Could not load saved exclusions in this browser.";
      }
      globs.value = excludeNames.join(", ");
    }
    function saveExclusions(patterns) {
      excludeNames = patterns;
      globs.value = patterns.join(", ");
      globStatus.textContent = "";
      try {
        if (!storageKey) globStatus.textContent = "Exclusions apply to this tab until reload.";
        else if (patterns.length) localStorage.setItem(storageKey, globs.value);
        else localStorage.removeItem(storageKey);
      } catch {
        globStatus.textContent = "Browser storage unavailable. Changes apply until reload.";
      }
    }
    el("exclusions").onsubmit = (event) => {
      event.preventDefault();
      try {
        saveExclusions(lib.parseInstanceGlobs(globs.value));
      } catch (error) {
        globStatus.textContent = error.message;
        return;
      }
      update();
    };
    const selected = new Set();
    const groups = new Map([["unclassified", "Unclassified"], ["critical", "Critical"], ["essential", "Essential"],
      ["non-essential", "Non-essential"], ["other", "Volumes & IPs"]]);
    const colors = ["var(--warn)", "var(--crit)", "var(--c1)", "var(--accent)", "var(--c0)"];
    const stages = [
      { id: "tagged", title: "Tagged", description: "Non-essential · needs notice", empty: "No instances need a first notice." },
      { id: "notified", title: "Notified", description: "Waiting for confirmation", empty: "No replies pending." },
      { id: "confirmed", title: "Ready to stop", description: "Owner said OK to stop", empty: "No instances have owner approval." },
      { id: "stopped", title: "Stopped", description: "EC2 state confirmed", empty: "No stopped instances in this view." },
    ];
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
    const noticeRows = () => layout.value === "board" ? current().filter((r) => r.state === "running") : current();
    const targets = () => noticeRows().map((r) => r.key);
    const feedback = (text) => { el("feedback").textContent = text; el("feedback").hidden = !text; };
    const button = (text, onclick) => h("button", { type: "button", text, onclick });
    const note = (text) => h("span", { class: "small muted", text });
    const filterFields = [["Account", account], ["Team", team], ["Priority", priority]];
    const filterToggle = el("filter-toggle");
    function renderFilters() {
      const visible = filterFields.filter(([, input]) => input !== priority || layout.value !== "board");
      const current = visible.filter(([, input]) => input.value);
      const filters = el("active-filters");
      const count = current.length + excludeNames.length;
      filters.hidden = !count;
      filters.replaceChildren(...current.map(([label, input]) => h("button", {
        type: "button", class: "ws-filter-pill", "aria-label": "Remove " + label.toLowerCase() + " filter " + input.selectedOptions[0].textContent,
        onclick: () => { input.value = ""; update(); filterToggle.focus(); },
      }, input.selectedOptions[0].textContent, h("span", { "aria-hidden": "true", text: "×" }))));
      for (const pattern of excludeNames) {
        filters.append(h("button", {
          type: "button", class: "ws-filter-pill", "aria-label": "Remove exclusion " + pattern,
          onclick: () => { saveExclusions(excludeNames.filter((value) => value !== pattern)); update(); filterToggle.focus(); },
        }, "Exclude " + pattern, h("span", { "aria-hidden": "true", text: "×" })));
      }
      filterToggle.textContent = count ? "Filters (" + count + ")" : "Filters";
      el("reset").hidden = !count && !search.value;
      if (el("filters").hidden) return;

      const options = el("filter-options");
      const previous = document.activeElement?.dataset;
      options.replaceChildren(...visible.map(([label, input]) => {
        const list = h("div", { class: "ws-filter-values" });
        const choose = (option) => {
          const labelText = option.textContent;
          return h("button", {
            type: "button", text: labelText, "aria-pressed": String(option.value === input.value),
            "data-filter": input.id, "data-value": option.value,
            onclick: () => { input.value = option.value; update(); },
          });
        };
        const choices = [...input.options];
        const fill = () => list.replaceChildren(...choices.filter((option) =>
          input !== team || !option.value || option.value === input.value ||
          lib.teamKey(option.textContent).includes(lib.teamKey(filterText))).map(choose));
        fill();
        const find = input === team && choices.length > 12 ? h("input", {
          type: "search", "aria-label": "Find a team", placeholder: "Find a team", value: filterText,
          oninput: (event) => { filterText = event.target.value; fill(); },
        }) : null;
        return h("fieldset", {}, h("legend", { text: label }), find, list);
      }));
      if (previous?.filter) {
        [...options.querySelectorAll("button")].find((control) =>
          control.dataset.filter === previous.filter && control.dataset.value === previous.value)?.focus({ preventScroll: true });
      }
    }
    filterToggle.onclick = () => {
      el("filters").hidden = !el("filters").hidden;
      filterToggle.setAttribute("aria-expanded", String(!el("filters").hidden));
      renderFilters();
      renderTeamLinks();
    };
    function openChoices(title, select) {
      if (select.hasAttribute("aria-busy") || select.disabled) return;
      const dialog = el("choice");
      el("choice-title").textContent = title;
      el("choice-list").replaceChildren(...[...select.options].filter((option) => !option.disabled && (select !== assign || option.value))
        .map((option) => h("button", { type: "button", class: "ws-choice", "aria-pressed": String(select.value === option.value),
          onclick: () => {
            dialog.close();
            if (select.value === option.value) return;
            select.value = option.value;
            select.dispatchEvent(new Event("change"));
          } }, option.textContent, select.value === option.value ? note("Current") : null)));
      dialog.showModal();
      (el("choice-list").querySelector('[aria-pressed="true"]') || el("choice-list").firstElementChild)?.focus();
    }
    function editBadge(node, label, name) {
      const select = node?.matches("select") ? node : node?.querySelector("select");
      if (!select) return node;
      const edit = h("button", { type: "button", class: "ws-edit-label", "aria-label": "Edit " + label.toLowerCase() + " for " + name,
        "aria-description": "Current value: " + select.selectedOptions[0].textContent, "aria-haspopup": "dialog",
        onclick: () => openChoices(label + " for " + name, select) },
        select.selectedOptions[0].textContent, h("span", { class: "ws-edit-hint", "aria-hidden": "true", text: "Edit" }));
      const key = select.dataset.editKey;
      if (key) { edit.dataset.editKey = key; delete select.dataset.editKey; }
      select.hidden = true;
      if (node === select) return h("div", { class: "ws-label-field" }, edit, select);
      select.before(edit);
      return node;
    }
    el("assign-button").onclick = () => openChoices("Set priority for selected instances", assign);
    function summary() {
      const section = el("summary");
      section.hidden = !rows.length || layout.value === "board";
      if (section.hidden) return;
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
      el("assign-button").hidden = !ctx.canEditLabels();
      assign.disabled = saving || !current().some((r) => r.type === "ec2-instance" && ctx.canEditResource(r));
      el("assign-button").disabled = assign.disabled;
      el("notify").hidden = !!size || !ctx.canReviewNotices();
      el("notify").disabled = !noticeRows().length;
      el("message").hidden = !ctx.canReviewNotices();
      el("message").disabled = !noticeRows().length;
      el("message").textContent = ctx.canNotifyOwners() ? "Notify selected" : "Preview Webex";
      el("notify").querySelector("span").textContent = ctx.canNotifyOwners() ? "Notify via Webex" : "Preview Webex";
    }
    function showTeam(key) {
      if ([...team.options].some((option) => option.value === key)) {
        team.value = key;
        update();
      }
    }
    function renderTeamLinks() {
      const links = el("team-links");
      links.hidden = !el("filters").hidden || scope.value !== "teams" || layout.value === "board" ||
        Boolean(team.value || account.value || priority.value || search.value) || !teams.length || teams.length > 8;
      if (links.hidden) return;
      links.replaceChildren(...teams.map(({ key, name, count }) =>
        h("button", { type: "button", onclick: () => {
          showTeam(key);
          filterToggle.focus();
        } }, name, h("span", { class: "ws-stage-count", text: count }))));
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
      const instance = row.type === "ec2-instance";
      const kind = row.instanceType || (instance ? "Instance" : row.type === "ebs-volume" ? "Volume" : "IP");
      const secondary = instance && status === row.state ? "" : " · " + status;
      const tagged = [...lib.resourceTeams(row)].map(([key, name]) =>
        h("button", { type: "button", class: "ws-team-tag", text: name, title: "Filter by team " + name,
          "aria-label": "Filter by team " + name, onclick: () => {
            showTeam(key);
            filterToggle.focus();
          } }));
      const info = h("div", { class: "ws-info" }, open, ctx.accountBadge(row.profile, { region: row.region }),
        h("div", { class: "ws-resource-state" }, instance ? ctx.stateBadge(row) : null,
          h("span", { class: "small", text: kind + secondary })),
        tagged.length ? h("div", { class: "ws-tags", "aria-label": "Team tags" }, tagged) : null,
        !ctx.canEditResource(row) ? note(ctx.labelReadOnlyReason(row)) : null);
      const keep = row.ownerReply?.decision === "keep";
      const badge = ctx.priorityBadge(row);
      if (keep && badge?.tagName === "SELECT" && row.priority !== "non-essential") {
        badge.querySelector('[value="non-essential"]').disabled = true;
        badge.title = "Keep online requested. Open resource details to review the reply.";
      }
      return [check, info, editBadge(badge, "Priority", name) || note("Not applicable"), editBadge(ctx.lifecycleBadge(row), "Lifecycle", name),
        ctx.ownerEmailEditor(row) || note("Missing email"), h("strong", { class: "num", text: ctx.money(row.monthly) })];
    }
    function table(items) {
      const labels = ["Select", "Resource", "Priority", "Lifecycle", "Owner email", "Cost / mo"];
      return h("table", { "aria-label": scope.selectedOptions[0].textContent },
        h("thead", {}, h("tr", {}, labels.map((text) => h("th", { scope: "col" }, text === "Select" ? h("span", { class: "sr-only", text }) : text)))),
        h("tbody", {}, items.map((row) => h("tr", {}, fields(row).map((cell, i) => h("td", { "data-label": labels[i], class: i === 4 ? "ws-owner" : null }, cell))))));
    }
    function board(lanes) {
      const columns = stages.map(({ id, title, description, empty }) => {
        const items = lanes.get(id);
        const heading = "workspace-stage-" + id;
        const cards = items.slice(0, limit).map((row) => {
          const [check, info, badge, life, email, cost] = fields(row);
          return h("li", {}, h("article", {},
            h("div", { class: "ws-row" }, info, check),
            email,
            h("div", { class: "ws-row" }, badge, life),
            h("div", { class: "ws-card-cost" }, note("Est. monthly cost"), cost)));
        });
        return h("section", { "data-stage": id, "aria-labelledby": heading },
          h("div", { class: "ws-stage-heading" },
            h("h2", { id: heading, text: title, tabindex: "-1" }),
            h("span", { class: "ws-stage-count", text: items.length, "aria-hidden": "true" }),
            h("span", { class: "sr-only", text: items.length + " instances" }),
            h("p", { text: description })),
          cards.length ? h("ul", {}, cards) : h("p", { class: "ws-stage-empty", text: empty }));
      });
      return h("div", { class: "ws-board" }, columns);
    }
    function render() {
      if (root.hidden || !ctx.data()) return;
      const viewer = ctx.data().viewer?.email;
      const resources = ctx.resources();
      for (const item of root.querySelectorAll("[data-layout]")) item.setAttribute("aria-pressed", String(item.dataset.layout === layout.value));
      const cards = layout.value === "board";
      const currentTeam = teams.find(({ key }) => key === lib.teamKey(team.value));
      el("title").textContent = cards && scope.value === "non-essential" ? "Shutdown board"
        : scope.value === "teams" && currentTeam ? currentTeam.name + " resources" : scope.selectedOptions[0].textContent;
      renderTeamLinks();

      el("note").textContent = cards ? "Track Non-essential EC2 instances from tagging through shutdown. Use Table to review the full inventory." : {
        mine: viewer ? "Resources linked to " + viewer + " across AWS accounts." : "No signed-in email available. Choose All Resources to browse inventory.",
        critical: "Critical instances stay online during shutdown.",
        "non-essential": "Only running instances enter the shutdown plan." + (shutdown?.stopDate ? " Target date " + shutdown.stopDate + "." : ""),
        unclassified: "Choose a priority for instances without one.",
        missing: "Add an owner email to enable Webex notices.",
        all: "EC2 instances, EBS volumes and unassociated Elastic IPs.",
        teams: "Browse resources by their AWS Team tag.",
      }[scope.value];
      loadExclusions();
      rows = lib.workspaceRows(resources, { viewer, accounts, excludeNames, scope: scope.value, account: account.value, priority: cards ? "" : priority.value, team: team.value, query: search.value });
      const lanes = new Map(stages.map(({ id }) => [id, []]));
      if (cards) rows = rows.filter((row) => {
        const stage = lib.shutdownStage(row);
        if (!stage) return false;
        lanes.get(stage).push(row);
        return true;
      });
      const keys = new Set(rows.map((r) => r.key));
      for (const key of selected) if (!keys.has(key)) selected.delete(key);
      summary();
      selection();
      el("more").hidden = cards ? ![...lanes.values()].some((items) => items.length > limit) : rows.length <= limit;
      renderFilters();
      const results = el("results");
      const scroll = results.scrollLeft;
      results.classList.toggle("ws-board-scroll", cards);
      if (cards) {
        results.setAttribute("aria-label", "Shutdown board columns");
        results.setAttribute("role", "region");
        results.tabIndex = 0;
      } else {
        results.removeAttribute("aria-label");
        results.removeAttribute("role");
        results.removeAttribute("tabindex");
      }
      results.replaceChildren(cards ? board(lanes) : rows.length ? table(rows.slice(0, limit)) :
        h("div", { class: "empty-state" }, ctx.data().scanning ? "Scanning accounts…" : "No matching resources. ",
          button("View all resources", () => ctx.openResourceScope("all"))));
      if (cards) results.scrollLeft = scroll;
      const jumps = el("stage-jumps");
      jumps.hidden = !cards;
      jumps.replaceChildren(...(cards ? stages.map(({ id, title }) => button(title, () => {
        const lane = results.querySelector('[data-stage="' + id + '"]');
        const offset = lane.getBoundingClientRect().left - results.getBoundingClientRect().left;
        results.scrollLeft += offset;
        lane.querySelector("h2").focus({ preventScroll: true });
      })) : []));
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
      account.value = priority.value = search.value = team.value = "";
      update();
    }
    for (const item of root.querySelectorAll("[data-layout]")) item.onclick = () => {
      layout.value = item.dataset.layout;
      render();
      ctx.queryChanged();
    };

    search.oninput = account.onchange = priority.onchange = team.onchange = update;
    el("reset").onclick = () => { saveExclusions([]); switchScope(scope.value); filterToggle.focus(); };
    el("all").onchange = () => {
      selected.clear();
      if (el("all").checked) for (const r of rows) selected.add(r.key);
      render();
    };
    el("clear").onclick = () => { selected.clear(); render(); };
    el("more").onclick = () => { limit += page; render(); };
    el("notify").onclick = el("message").onclick = () => ctx.notify(targets(), {
      scope: (selected.size ? "Selected" : el("title").textContent) + " · " + noticeRows().length + " resources",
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
    ctx.bindQuery({ scope: "workspace-scope", layout: "workspace-layout", q: "workspace-search", account: "workspace-account", team: "workspace-team", priority: "workspace-priority" }, () => {
      selected.clear(); limit = page; feedback(""); render();
    });
    ctx.notifyTargets(targets);
    ctx.onShow(render);
    ctx.onData((_, resources) => {
      const selectedTeam = lib.teamKey(team.value);
      teams = lib.workspaceTeams(resources);
      team.replaceChildren(new Option("All teams", ""), ...teams.map(({ key, name }) => new Option(name, key)));
      if (selectedTeam && !teams.some(({ key }) => key === selectedTeam)) team.append(new Option(selectedTeam, selectedTeam));
      team.value = selectedTeam;
      render();
    });
    ctx.onLabels(render);
  },
  styles: `
#view-workspace .ws-main{display:grid;gap:16px;min-width:0;container-type:inline-size}
#view-workspace .ws-switch button{font-size:13px;background:none;border-color:transparent;color:var(--muted)}
#view-workspace .ws-switch button[aria-pressed=true],#view-workspace .ws-switch button:hover{background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace .ws-row,#view-workspace .ws-all{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
#view-workspace .ws-fill{flex:1 1 265px}
#view-workspace h1{font-size:clamp(24px,3vw,32px);letter-spacing:-.04em;line-height:1.25;margin-bottom:5px}
#view-workspace .ws-switch{display:flex;padding:3px;background:var(--surface);border:1px solid var(--line);border-radius:11px}
#view-workspace .ws-switch button{padding:6px 10px}
#view-workspace :is(select,input){max-width:100%;min-width:0;font-size:13px}
#view-workspace #workspace-exclusions{display:grid;gap:6px}
#view-workspace #workspace-globs{flex:1 1 240px;min-width:0}
#view-workspace #workspace-search{flex:1 1 210px;max-width:350px}
#view-workspace .ws-filters{display:grid;gap:12px;padding:16px;border:1px solid var(--line);background:var(--surface);border-radius:12px}
#view-workspace #workspace-filter-options{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px 16px;align-items:start}
#view-workspace .ws-filters fieldset{border:none;padding:0;margin:0;min-width:0}
#view-workspace .ws-filters legend{font-size:12px;font-weight:650;color:var(--muted);padding:0 0 6px}
#view-workspace .ws-filter-values{display:flex;flex-wrap:wrap;gap:6px;max-height:12rem;overflow:auto;padding:3px}
#view-workspace .ws-filters input{margin-bottom:4px;width:100%}
#view-workspace .ws-filter-values button,#view-workspace .ws-filter-pill,#view-workspace .ws-stage-jumps button{font-size:12px;min-width:0;padding:5px 9px;border-color:var(--line);background:var(--surface);border-radius:7px;white-space:normal;overflow-wrap:anywhere;text-align:start}
#view-workspace .ws-filter-values button[aria-pressed=true],#view-workspace .ws-filter-pill{background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#view-workspace #workspace-reset{justify-self:start}
#view-workspace .ws-edit-label{min-width:0;padding:4px 6px;background:transparent;border-color:var(--line);font-size:12px;white-space:normal;text-align:start;overflow-wrap:anywhere}
#view-workspace .ws-edit-hint{font-size:10px;color:var(--accent-ink)}
#workspace-choice h2{font-size:18px}
#workspace-choice .ws-choice{justify-content:space-between;gap:10px;min-height:42px;white-space:normal;text-align:start}
#workspace-choice .ws-choice[aria-pressed=true]{background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#view-workspace .ws-team-links button{white-space:normal;overflow-wrap:anywhere;text-align:start;min-width:0;background:var(--surface)}
#view-workspace .ws-tags{display:flex;flex-wrap:wrap;gap:4px;min-width:0;max-width:100%}
#view-workspace .ws-team-tag{font-size:11px;color:var(--accent-ink);background:var(--accent-wash);border:1px solid var(--line);border-radius:6px;white-space:normal;overflow-wrap:anywhere;text-align:start;padding:2px 5px;max-width:100%}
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
#view-workspace .ws-resource-state{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
#view-workspace .ws-resource-state .state{margin:0;padding:1px 7px;border:1px solid var(--line-2);border-radius:12px;background:var(--raised);font-weight:650;text-transform:capitalize}
#view-workspace .ws-resource-state .state[data-state=running]{border-color:color-mix(in oklab,var(--good) 45%,var(--line-2));background:color-mix(in oklab,var(--good) 12%,var(--surface))}
#view-workspace .ws-board-scroll{position:relative;overflow-x:auto;scrollbar-width:thin;padding-block-end:8px}
#view-workspace .ws-board{display:grid;grid-template-columns:repeat(4,minmax(235px,1fr));gap:12px;align-items:stretch}
#view-workspace .ws-stage-jumps{display:none;flex-wrap:wrap;gap:6px}
@container (width < 977px){#view-workspace .ws-stage-jumps{display:flex}}
@container (width < 540px){#view-workspace .ws-board{grid-template-columns:repeat(4,clamp(235px,83cqi,320px));gap:10px}}
#view-workspace .ws-board section{--stage:var(--c0);display:grid;align-content:start;gap:10px;min-width:0;min-height:190px;background:var(--track);border:1px solid var(--line);border-radius:14px;padding:10px}
#view-workspace .ws-board [data-stage=tagged]{--stage:var(--warn)}
#view-workspace .ws-board [data-stage=notified]{--stage:var(--c1)}
#view-workspace .ws-board [data-stage=confirmed]{--stage:var(--accent)}
#view-workspace .ws-stage-heading{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 6px;align-items:start;border-top:3px solid var(--stage);padding:8px 2px 2px}
#view-workspace .ws-board h2{font-size:14px;font-weight:700}
#view-workspace :is(.ws-stage-heading p,.ws-stage-empty){color:var(--muted);font-size:12px}
#view-workspace .ws-stage-heading p{grid-column:1/-1}
#view-workspace .ws-stage-count{background:var(--raised);border-radius:12px;padding:1px 7px;font-size:12px;font-variant-numeric:tabular-nums}
#view-workspace .ws-stage-empty{padding:12px 9px;border:1px dashed var(--line-2);border-radius:8px}
#view-workspace .ws-board ul{display:grid;gap:8px}
#view-workspace .ws-board article{display:grid;gap:9px;padding:11px;background:var(--surface);border-radius:10px;border:1px solid var(--line);min-width:0}
#view-workspace .ws-card-cost{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;border-top:1px solid var(--line);padding-top:7px}
#view-workspace :is(tr,article):has(input:checked){background:var(--accent-wash)}
#view-workspace .ws-board article :is(.ws-info,.life,.email-edit,.ws-row){max-width:100%;min-width:0}
#view-workspace .ws-board article>div:first-child{align-items:start}
#view-workspace .ws-board article>div:first-child input{flex:none}
#view-workspace .ws-board article .ws-name{font-size:14px}
#view-workspace input[type=checkbox]{cursor:pointer}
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
 #view-workspace #workspace-exclusions{display:grid;gap:6px}
#view-workspace #workspace-globs{flex:1 1 240px;min-width:0}
#view-workspace #workspace-search{flex-basis:100%}
 #view-workspace .ws-main input:not([type=checkbox]),#view-workspace select{font-size:16px}
}
`,
};

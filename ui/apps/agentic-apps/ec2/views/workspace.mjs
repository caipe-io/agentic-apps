import { matchesInstanceName, parseInstanceGlobs } from "../instance-globs.mjs";
import { matchesEc2LaunchWizard } from "../launch-wizard.mjs";
import { icon } from "../symbols.mjs";
import { validTeamName } from "../labels.mjs";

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

export function teamEditReason(row, profiles, readOnlyReason) {
  if (readOnlyReason) return readOnlyReason;
  if (row.ownerExclusion) return row.ownerExclusion + " · ownership editing is excluded.";
  if (!profiles?.includes(row.profile)) return "Team editing is off for " + row.profile + ".";
  if (row.tags?.some(({ key }) => teamKey(key) === "team" && key !== "Team")) {
    return "Different tag casing. Reconcile with Team before editing.";
  }
  return "";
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

// Only configured shortcuts can supply an address. Other resources inform ranking only.
export function teamSuggestions(resources, presets, target) {
  const byKey = new Map();
  const email = teamKey(target.ownerEmail);
  for (const { team, ownerEmail } of presets) {
    const key = teamKey(team);
    byKey.set(key, { key, name: team, ownerEmail, sameOwner: !!email && email === teamKey(ownerEmail), inAccount: 0, count: 0 });
  }
  for (const row of resources) {
    for (const value of resourceTeams(row).values()) {
      const name = validTeamName(value);
      if (!name) continue;
      const key = teamKey(name);
      const item = byKey.get(key) || { key, name, sameOwner: false, inAccount: 0, count: 0 };
      item.count++;
      if (row.profile === target.profile) item.inAccount++;
      if (row.key !== target.key && email && email === teamKey(row.ownerEmail)) item.sameOwner = true;
      byKey.set(key, item);
    }
  }
  return [...byKey.values()].sort((a, b) => Number(b.sameOwner) - Number(a.sameOwner) ||
    Number(!!b.ownerEmail) - Number(!!a.ownerEmail) || b.inAccount - a.inAccount ||
    b.count - a.count || a.name.localeCompare(b.name));
}

export function matchTeams(suggestions, text) {
  const query = teamKey(text).replace(/ +/g, " ");
  const rank = (item) => item.key === query ? 0 : item.key.startsWith(query) ? 1 : 2;
  return suggestions.filter((item) => item.key.includes(query) || item.ownerEmail?.includes(query))
    .sort((a, b) => rank(a) - rank(b));
}

export function isEksNode(row) {
  return row.type === "ec2-instance" && row.ownerExclusion === "EKS node";
}

export function workspacePriority(row) {
  return row.type === "ec2-instance" ? row.priority || "unclassified" : "other";
}

export function isWorkspaceOwner(row, viewer) {
  const email = String(viewer || "").trim().toLowerCase();
  return !!email && !row.ownerExclusion && row.ownerEmail?.trim().toLowerCase() === email;
}

// Resolve only from the inventory the viewer can access. Name matches and
// duplicate IDs in different regions must never open an arbitrary instance.
export function noticeTarget(resources, id, viewer) {
  const matches = resources.filter((row) => row.type === "ec2-instance" && row.resourceId === id);
  const row = matches.length === 1 ? matches[0] : null;
  return { row, scope: row && isWorkspaceOwner(row, viewer) ? "mine" : "all", ambiguous: matches.length > 1 };
}

// Each facet counts alternatives under all the other filters. State groups
// are calculated from the returned rows before selecting Running or Stopped.
export function workspaceRows(resources, {
  scope, viewer, account, priority, lifecycle, state, launchWizard, team, ownerEmail, query, board = false,
  excludeNames = [], excludeKeys, excludeEks, accounts = [],
}, priorityCounts, lifecycleCounts) {
  function count(counts, key) {
    counts.set(key, (counts.get(key) || 0) + 1);
    counts.set("", (counts.get("") || 0) + 1);
  }
  const names = new Map(accounts.map((item) => [item.profile, item.label]));
  const teamFilter = teamKey(team);
  const ownerFilter = teamKey(ownerEmail);
  const terms = teamKey(query).split(/\s+/).filter(Boolean);
  return resources.filter((row) => {
    if (board && !shutdownStage(row)) return false;
    const instance = row.type === "ec2-instance";
    if (excludeKeys?.has(row.key) || (excludeEks && isEksNode(row)) || (instance && matchesInstanceName(row.name, excludeNames))) return false;
    const group = workspacePriority(row);
    if (scope === "mine" && !isWorkspaceOwner(row, viewer)) return false;
    if (scope === "missing" && (row.ownerExclusion || row.ownerEmail)) return false;
    if (["critical", "non-essential", "unclassified"].includes(scope) && group !== scope) return false;
    if (ownerFilter && (row.ownerExclusion || teamKey(row.ownerEmail) !== ownerFilter)) return false;
    if (launchWizard && (!instance || !row.wizard || !matchesEc2LaunchWizard(row.wizard, launchWizard))) return false;
    if (account && row.profile !== account) return false;
    if (scope === "teams" || teamFilter || terms.length) {
      const teams = resourceTeams(row);
      if (scope === "teams" && !teams.size) return false;
      if (teamFilter && !teams.has(teamFilter)) return false;
      const fields = [row.name, row.resourceId, row.profile, names.get(row.profile), row.accountId,
        row.region, row.owner, row.ownerEmail, row.instanceType, row.type, ...teams.keys()].map(teamKey);
      if (!terms.every((term) => fields.some((value) => value.includes(term)))) return false;
    }
    const life = row.lifecycle || "none";
    const matchesPriority = !priority || group === priority;
    const matchesLifecycle = !lifecycle || life === lifecycle;
    if (!state || (instance && row.state === state)) {
      if (priorityCounts && matchesLifecycle) count(priorityCounts, group);
      if (lifecycleCounts && matchesPriority) count(lifecycleCounts, life);
    }
    return matchesPriority && matchesLifecycle;
  });
}

// The full result also includes volumes, IPs and instances in transition.
export function workspaceStateGroups(all) {
  return {
    "": all,
    running: all.filter((row) => row.type === "ec2-instance" && row.state === "running"),
    stopped: all.filter((row) => row.type === "ec2-instance" && row.state === "stopped"),
  };
}

// These are power-state observations, independent of CPU utilization or logins.
export function lastActiveTime(row) {
  if (row.type !== "ec2-instance") return null;
  const stamp = row.state === "running" ? row.retrievedAt : row.state === "stopped" ? row.stoppedAt : null;
  const time = stamp ? Date.parse(stamp) : NaN;
  return Number.isFinite(time) ? time : null;
}

export function sortWorkspaceRows(rows, field, direction) {
  if (!field) return rows;
  const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  const sign = direction === "desc" ? -1 : 1;
  const name = (row) => row.name || row.resourceId || "";
  function value(row) {
    switch (field) {
      case "name": return name(row) || null;
      case "email": return row.ownerEmail?.trim() || null;
      case "team": return resourceTeams(row).values().next().value ?? null;
      case "last-active": return lastActiveTime(row);
      case "lifecycle": return row.lifecycle || null;
      case "priority":
        switch (workspacePriority(row)) {
          case "critical": return 3;
          case "essential": return 2;
          case "non-essential": return 1;
          default: return null;
        }
      case "state":
        if (row.type !== "ec2-instance") return null;
        return row.state === "running" ? 0 : row.state === "stopped" ? 1 : null;
      default: return null;
    }
  }
  // Compute tag and date keys once per match. Unknowns always follow known values.
  return rows.map((row) => ({ row, key: value(row) })).sort((a, b) => {
    if (a.key == null || b.key == null) return Number(a.key == null) - Number(b.key == null);
    const order = typeof a.key === "number" ? a.key - b.key : compare(a.key, b.key);
    return sign * order || compare(name(a.row), name(b.row));
  }).map(({ row }) => row);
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

export function shutdownDropTarget(row, { canReviewNotice, canReviewReply, canStop }) {
  if (row.state !== "running") return null;
  const stage = shutdownStage(row);
  if (stage === "tagged" && canReviewNotice && row.ownerEmail && !row.ownerExclusion) return "notified";
  if (stage === "notified" && canReviewReply) return "confirmed";
  if (stage === "confirmed" && canStop) return "stopped";
  return null;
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
export const workspaceView = {
  id: "workspace",
  label: "Workspace",
  lib: { matchesEc2LaunchWizard, matchesInstanceName, parseInstanceGlobs, isEksNode, isWorkspaceOwner, noticeTarget, workspaceRows, workspaceStateGroups, sortWorkspaceRows, lastActiveTime,
    workspacePriority, workspaceStatus, workspaceChanges, shutdownStage, shutdownDropTarget, resourceTeams, workspaceTeams, teamKey,
    validTeamName, teamSuggestions, matchTeams, teamEditReason },
  markup: `
  <select id="workspace-scope" aria-label="Resource view" hidden>
    ${resourceScopes.map(([id, title]) => `<option value="${id}">${title}</option>`).join("")}
  </select>
  <div class="ws-main">
    <div class="ws-row">
      <div class="ws-fill"><h1 id="workspace-title">My Resources</h1><p class="muted" id="workspace-note"></p></div>
      <div class="ws-switch" role="group" aria-label="Layout">
        <button data-layout="table">${icon("table_rows")}Table</button>
        <button data-layout="board">${icon("view_kanban")}Shutdown board</button>
      </div>
      <select id="workspace-layout" aria-label="Layout" hidden><option value="table">Table</option><option value="board">Board</option></select>
      <button id="workspace-notify" class="primary" hidden>${icon("chat")}<span>Notify via Webex</span></button>
    </div>
    <p class="small muted" id="workspace-compact-summary" hidden></p>
    <section id="workspace-summary" aria-label="Resource summary" hidden></section>
    <search aria-label="Resource filters">
      <div class="ws-row">
        <div class="ws-search">${icon("search")}<input type="search" id="workspace-search" aria-label="Search workspace" placeholder="Search resources, owners or teams" maxlength="200"></div>
        <input type="hidden" id="workspace-owner" maxlength="254">
        <select id="workspace-state" aria-label="Instance state" hidden>
          <option value="">All</option><option value="running">Running</option><option value="stopped">Stopped</option>
        </select>
        <div class="ws-switch ws-states" id="workspace-states" role="group" aria-label="Instance state"></div>
        <select id="workspace-account" aria-label="Account" hidden><option value="">All accounts</option></select>
        <select id="workspace-team" aria-label="Team" data-url-open hidden><option value="">All teams</option></select>
        <select id="workspace-wizard" aria-label="Launch Wizard" hidden>
          <option value="">All resources</option><option value="any">Either signal</option>
          <option value="tag">Resource group tag</option><option value="security-group">Security group</option>
        </select>
        <select id="workspace-lifecycle" aria-label="Filter by lifecycle" hidden><option value="">All lifecycles</option></select>
        <select id="workspace-priority" aria-label="Filter by priority" hidden><option value="">All priorities</option></select>
        <button type="button" id="workspace-filter-toggle" aria-expanded="false" aria-controls="workspace-filters">${icon("tune")}<span>Filters</span></button>
        <button type="button" id="workspace-sort-toggle" aria-expanded="false" aria-controls="workspace-sort-options">${icon("sort")}<span>Sort</span></button>
        <label class="ws-eks" id="workspace-eks-control" for="workspace-eks" title="Hide nodes identified by EKS tags across all accounts in this browser" hidden>
          <input type="checkbox" id="workspace-eks" autocomplete="off"> Exclude EKS nodes <span class="ws-stage-count" id="workspace-eks-count"></span><span class="sr-only"> across all accounts</span>
        </label>
        <button type="button" id="workspace-manage" aria-expanded="false" aria-controls="workspace-hidden" hidden></button>
        <label class="ws-all"><input type="checkbox" id="workspace-all"> Select all <span id="workspace-total"></span></label>
      </div>
      <div class="ws-row ws-sort" id="workspace-sort-options" hidden role="group" aria-label="Sort resources">
        <span class="small muted">Sort by</span>
        <div class="ws-row" id="workspace-sort-fields"></div>
        <span class="small muted" role="status" id="workspace-sort-status"></span>
        <button type="button" id="workspace-sort-clear" hidden>Clear sort</button>
      </div>
      <div class="ws-row" id="workspace-active-filters" role="group" aria-label="Applied filters" hidden></div>
      <div class="ws-filters" id="workspace-hidden" hidden>
        <div class="ws-row">
          <div class="ws-fill"><h2>Excluded resources</h2><p class="small muted">Hidden from your workspace and its Webex batches in this browser. Other filters still apply when you restore a resource.</p></div>
          <button type="button" id="workspace-restore">Restore all</button>
        </div>
        <ul id="workspace-hidden-list"></ul>
      </div>
      <div id="workspace-filters" class="ws-filters" hidden>
        <div id="workspace-filter-options"></div>
        <form id="workspace-exclusions" aria-label="Name exclusions">
          <label for="workspace-globs">Exclude instance names</label>
          <p id="workspace-glob-help" class="small muted">Separate names with commas. Use * for any text or ? for one character. Matches hide instances across accounts in this browser’s workspace and its Webex batches.</p>
          <div class="ws-row">
            <input id="workspace-globs" type="text" placeholder="*-bastion, example-?" aria-describedby="workspace-glob-help workspace-glob-status" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
            <button type="submit">Apply exclusions</button>
          </div>
          <span id="workspace-glob-status" class="small" role="status"></span>
        </form>
        <button class="ghost" id="workspace-reset" hidden>Reset filters</button>
      </div>
      <p id="workspace-storage" class="small muted" role="status"></p>
    </search>
    <div class="ws-row ws-team-links" id="workspace-team-links" role="group" aria-label="Browse teams" hidden></div>
    <select id="workspace-sort" aria-label="Sort field" hidden>
      <option value="">Default</option><option value="state">Running / Stopped</option>
      <option value="priority">Priority</option><option value="lifecycle">Lifecycle</option>
      <option value="team">Team</option><option value="email">Email</option>
      <option value="name">Name</option><option value="last-active">Last active</option>
    </select>
    <select id="workspace-direction" aria-label="Sort direction" hidden>
      <option value="">Default</option><option value="asc">Ascending</option><option value="desc">Descending</option>
    </select>
    <p class="small muted" id="workspace-active-help" hidden>Last active shows when EC2 was last seen running or when it stopped. Times are local.</p>
    <div class="ws-row" id="workspace-bulk" hidden>
      <strong id="workspace-selected" role="status"></strong>
      <button id="workspace-clear" class="ghost">Clear</button>
      <button type="button" id="workspace-exclude-selected">Exclude selected</button>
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
  </dialog>
  <dialog id="workspace-ownership" class="sheet" aria-labelledby="workspace-ownership-title">
    <div class="d-head"><h1 id="workspace-ownership-title">${icon("group_add")} Assign team</h1>
      <button type="button" id="workspace-team-close" class="ghost" aria-label="Close team assignment">${icon("close")}</button>
    </div>
    <form id="workspace-ownership-form" class="d-body" method="dialog">
      <div class="ws-target">
        <div id="workspace-target"></div>
        <p class="small muted" id="workspace-current"></p>
      </div>
      <div class="field"><label for="workspace-team-name">${icon("groups")} Team</label>
        <input id="workspace-team-name" name="team" required maxlength="120" autocomplete="off" spellcheck="false" placeholder="Search teams or shared mailboxes" aria-describedby="workspace-team-hint" aria-controls="workspace-presets">
        <span id="workspace-team-hint" class="small muted"></span>
        <div id="workspace-presets" role="group" aria-label="Suggested teams"></div>
      </div>
      <div class="field"><label for="workspace-team-email">${icon("mail")} Owner email</label>
        <input id="workspace-team-email" name="ownerEmail" type="email" list="owner-email-options" maxlength="254" autocomplete="off" spellcheck="false" placeholder="Search emails or type a new one" aria-describedby="workspace-email-hint">
        <span id="workspace-email-hint" class="small muted">Leave blank to keep the current email. An entered address overrides the alias.</span>
        <div id="workspace-team-addresses" role="group" aria-label="Suggested team addresses" hidden></div>
      </div>
      <p class="small muted ws-team-info">${icon("info")} Saving changes the team and any email you enter. Webex notices are sent separately.</p>
    </form>
    <div class="d-foot">
      <p id="workspace-team-status" role="status" class="small"></p>
      <button type="button" form="workspace-ownership-form" id="workspace-team-cancel">Cancel</button>
      <button type="submit" form="workspace-ownership-form" class="primary" id="workspace-team-save">Save assignment</button>
    </div>
  </dialog>`,
  init: function initWorkspace(ctx) {
    const { h, lib, root, symbol } = ctx;
    const el = (name) => root.querySelector("#workspace-" + name);
    const { accounts, shutdown } = ctx.boot.configuration;
    const scope = el("scope"), layout = el("layout"), search = el("search");
    const account = el("account"), priority = el("priority"), assign = el("assign"), team = el("team");
    const owner = el("owner"), lifecycle = el("lifecycle");
    let teams = [];
    let filterText = "";
    let excludeNames = [], storageKey;
    // Each group of row exclusions has its own Undo, even after another group is hidden.
    const excludeKeys = new Map();
    const eks = el("eks"), manage = el("manage"), storage = el("storage");
    const globs = el("globs"), globStatus = el("glob-status");
    function showExcluded(open) {
      el("hidden").hidden = !open;
      manage.setAttribute("aria-expanded", String(open));
    }
    function loadExclusions() {
      const viewer = ctx.data()?.viewer;
      const identity = viewer?.subject || viewer?.email;
      const key = identity ? JSON.stringify(["ec2-exclusions", ctx.boot.basePath, identity]) : null;
      if (storageKey === key) return;
      storageKey = key;
      excludeNames = [];
      excludeKeys.clear();
      eks.checked = false;
      showExcluded(false);
      storage.textContent = "";
      try {
        if (key) {
          excludeNames = lib.parseInstanceGlobs(localStorage.getItem(key) || "");
          const saved = JSON.parse(localStorage.getItem(key + ":resources") || "{}");
          eks.checked = saved.eks === true;
          if (Array.isArray(saved.keys)) for (const id of saved.keys) {
            if (typeof id === "string") excludeKeys.set(id, null);
          }
        }
      } catch {
        storage.textContent = "Could not load saved exclusions in this browser.";
      }
      globs.value = excludeNames.join(", ");
      globStatus.textContent = "";
      globs.removeAttribute("aria-invalid");
    }
    function persist(suffix, value) {
      storage.textContent = "";
      try {
        if (!storageKey) storage.textContent = "Exclusions apply to this tab until reload.";
        else if (value) localStorage.setItem(storageKey + suffix, value);
        else localStorage.removeItem(storageKey + suffix);
      } catch {
        storage.textContent = "Browser storage unavailable. Changes apply until reload.";
      }
    }
    function saveExclusions(patterns) {
      excludeNames = patterns;
      globs.value = patterns.join(", ");
      globStatus.textContent = "";
      globs.removeAttribute("aria-invalid");
      persist("", globs.value);
    }
    function saveResources() {
      persist(":resources", eks.checked || excludeKeys.size ? JSON.stringify({ eks: eks.checked, keys: [...excludeKeys.keys()] }) : "");
    }
    function restore(keys) {
      for (const key of keys) excludeKeys.delete(key);
      saveResources();
      render();
      (manage.hidden ? filterToggle : manage).focus();
    }
    function exclude(items, source) {
      const names = [...el("results").querySelectorAll(".ws-name")];
      const index = names.indexOf(source);
      const batch = Symbol();
      const keys = items.map((row) => row.key);
      for (const key of keys) excludeKeys.set(key, batch);
      saveResources();
      render();
      const subject = items.length === 1 ? items[0].name || items[0].resourceId : items.length + " resources";
      ctx.toast("Excluded " + subject + " from your workspace and its Webex batches.", {
        label: "Undo", run: () => {
          const remaining = keys.filter((key) => excludeKeys.get(key) === batch);
          if (remaining.length) restore(remaining);
        },
      });
      // Keep keyboard navigation near the removed row, including on a long board.
      const remaining = el("results").querySelectorAll(".ws-name");
      (remaining[Math.min(index, remaining.length - 1)] || manage).focus();
    }
    manage.onclick = () => { showExcluded(el("hidden").hidden); renderExcluded(); };
    el("restore").onclick = () => restore([...excludeKeys.keys()]);
    el("exclude-selected").onclick = () => { if (selected.size) exclude(current()); };
    function renderExcluded() {
      manage.hidden = !excludeKeys.size;
      manage.textContent = "Excluded resources (" + excludeKeys.size + ")";
      if (manage.hidden) showExcluded(false);
      if (el("hidden").hidden) return;
      const resources = new Map(ctx.resources().map((row) => [row.key, row]));
      el("hidden-list").replaceChildren(...Array.from(excludeKeys.keys(), (key) => {
        const row = resources.get(key);
        const title = row?.name || row?.resourceId || key;
        return h("li", { class: "ws-row" },
          h("div", { class: "ws-fill" }, h("strong", { text: title }),
            note(row ? [row.profile, row.region, row.resourceId].join(" · ") : "Outside the current inventory")),
          h("button", { type: "button", "aria-label": "Restore " + title + " " + key, onclick: () => restore([key]) }, "Restore"));
      }));
    }
    function setEks(checked) {
      eks.checked = checked;
      saveResources();
      render();
      (el("eks-control").hidden ? filterToggle : eks).focus();
    }
    eks.onchange = () => setEks(eks.checked);
    globs.oninput = () => {
      globs.removeAttribute("aria-invalid");
      globStatus.textContent = "";
      if (!globs.value.trim()) return;
      try {
        const patterns = lib.parseInstanceGlobs(globs.value);
        const count = ctx.resources().filter((row) => row.type === "ec2-instance" && lib.matchesInstanceName(row.name, patterns)).length;
        globStatus.textContent = count + (count === 1 ? " matching instance" : " matching instances") + " across all accounts";
      } catch {
        // Report invalid patterns only when the user submits the form.
      }
    };
    el("exclusions").onsubmit = (event) => {
      event.preventDefault();
      try {
        saveExclusions(lib.parseInstanceGlobs(globs.value));
      } catch (error) {
        globStatus.textContent = error.message;
        globs.setAttribute("aria-invalid", "true");
        globs.focus();
        return;
      }
      update();
    };
    const selected = new Set();
    const groups = new Map([["critical", "Critical"], ["essential", "Essential"], ["non-essential", "Non-essential"],
      ["unclassified", "Unclassified"], ["other", "Volumes & IPs"]]);
    const priorityCounts = new Map(), lifecycleCounts = new Map();
    const lifecycles = { ...ctx.lifecycleLabels, none: "No lifecycle" };
    for (const [key, label] of Object.entries(lifecycles)) lifecycle.append(new Option(label, key));
    const colors = ["var(--accent)", "var(--c1)", "var(--acct-5)"];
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
    const money = (list) => {
      const priced = list.filter((row) => Number.isFinite(row.monthly));
      return priced.length ? ctx.money(priced.reduce((sum, row) => sum + row.monthly, 0)) : "—";
    };
    const current = () => selected.size ? rows.filter((row) => selected.has(row.key)) : rows;
    const noticeRows = () => layout.value === "board" ? current().filter((r) => r.state === "running") : current();
    const targets = () => noticeRows().map((r) => r.key);
    const feedback = (text) => { el("feedback").textContent = text; el("feedback").hidden = !text; };
    const button = (text, onclick) => h("button", { type: "button", text, onclick });
    const instanceState = el("state");
    const wizard = el("wizard");
    const sort = el("sort"), direction = el("direction");
    const defaultDirection = (field) => ["last-active", "priority"].includes(field) ? "desc" : "asc";
    function toggleSort(value) {
      direction.value = sort.value === value ? (direction.value === "asc" ? "desc" : "asc") : defaultDirection(value);
      sort.value = value;
      render();
      ctx.queryChanged();
    }
    const sortButtons = [...sort.options].slice(1).map(({ value, text }) => {
      const item = button(text, () => toggleSort(value));
      const arrow = h("span", { "aria-hidden": "true" });
      item.append(arrow);
      el("sort-fields").append(item);
      return { value, item, arrow };
    });
    el("sort-clear").onclick = () => {
      const active = sortButtons.find(({ value }) => value === sort.value);
      sort.value = direction.value = "";
      render();
      ctx.queryChanged();
      active?.item.focus();
    };
    const sortToggle = el("sort-toggle");
    sortToggle.onclick = () => {
      const options = el("sort-options");
      options.hidden = !options.hidden;
      sortToggle.setAttribute("aria-expanded", String(!options.hidden));
    };
    function renderSort() {
      const board = layout.value === "board";
      if (board && sort.value === "priority") sort.value = "";
      if (!sort.value) direction.value = "";
      else if (!direction.value) direction.value = defaultDirection(sort.value);
      const desc = direction.value === "desc";
      sortToggle.querySelector("span").textContent = sort.value ? sort.selectedOptions[0].text + (desc ? " ↓" : " ↑") : "Sort";
      for (const { value, item, arrow } of sortButtons) {
        item.hidden = board && value === "priority";
        const active = sort.value === value;
        item.setAttribute("aria-pressed", String(active));
        arrow.textContent = active ? (desc ? "↓" : "↑") : "↕";
      }
      el("sort-clear").hidden = !sort.value;
      el("active-help").hidden = sort.value !== "last-active";
      const order = sort.value === "state" ? (desc ? "Stopped first" : "Running first")
        : sort.value === "priority" ? (desc ? "Critical first" : "Non-essential first")
        : sort.value === "last-active" ? (desc ? "Newest first" : "Oldest first") : (desc ? "Z to A" : "A to Z");
      const status = el("sort-status");
      const message = sort.value ? order : "";
      if (status.textContent !== message) status.textContent = message;
    }
    const stateButtons = [...instanceState.options].map(({ value, text }) => {
      const item = button(text, () => {
        if (instanceState.value === value) return;
        instanceState.value = value;
        update();
      });
      item.dataset.state = value;
      const count = h("span", { class: "ws-stage-count" });
      item.append(count);
      el("states").append(item);
      return { item, count, value };
    });
    const note = (text) => h("span", { class: "small muted", text });
    const filterFields = [["Priority", priority], ["Lifecycle", lifecycle], ["Account", account], ["Team", team], ["Launch Wizard", wizard]];
    const filterToggle = el("filter-toggle");
    function renderFilters() {
      const current = [...filterFields, ["Email", owner]].filter(([, input]) => input.value);
      const filters = el("active-filters");
      const count = current.length + excludeNames.length;
      filters.hidden = !count;
      renderExcluded();
      filters.replaceChildren(...current.map(([label, input]) => {
        const value = input.selectedOptions?.[0]?.textContent || input.value;
        return h("button", {
          type: "button", class: "ws-filter-pill", "aria-label": "Remove " + label.toLowerCase() + " filter " + value,
          onclick: () => { input.value = ""; update(); filterToggle.focus(); },
        }, label, h("b", { text: value }), symbol("close"));
      }));
      for (const pattern of excludeNames) {
        filters.append(h("button", {
          type: "button", class: "ws-filter-pill", "aria-label": "Remove exclusion " + pattern,
          onclick: () => { saveExclusions(excludeNames.filter((value) => value !== pattern)); update(); filterToggle.focus(); },
        }, "Exclude " + pattern, h("span", { "aria-hidden": "true", text: "×" })));
      }
      if (current.length) filters.append(h("button", { type: "button", class: "ghost small", text: "Clear filters",
        title: "Clear filters and search, keeping your exclusions", onclick: () => {
          switchScope(scope.value);
          filterToggle.focus();
        } }));
      filterToggle.querySelector("span").textContent = count ? "Filters (" + count + ")" : "Filters";
      el("reset").hidden = !count && !search.value && !instanceState.value && !eks.checked && !excludeKeys.size;
      if (el("filters").hidden) return;

      const options = el("filter-options");
      const previous = document.activeElement?.dataset;
      const fields = layout.value === "board" ? filterFields.filter(([, input]) => input !== priority) : filterFields;
      options.replaceChildren(...fields.map(([label, input]) => {
        const list = h("div", { class: "ws-filter-values" });
        const counts = input === priority ? priorityCounts : input === lifecycle ? lifecycleCounts : null;
        const choose = (option) => {
          const count = counts ? h("span", { class: "ws-stage-count", text: counts.get(option.value) ?? 0 }) : null;
          return h("button", {
            type: "button", "aria-pressed": String(option.value === input.value),
            "data-filter": input.id, "data-value": option.value,
            onclick: () => { input.value = option.value; update(); },
            "data-priority": input === priority ? option.value : null,
          }, option.textContent, count);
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
        return h("fieldset", { class: counts ? "ws-counted-filter" : null }, h("legend", { text: label }), find, list,
          input === wizard ? note("A launch-wizard security group can be reused. It doesn’t prove how an instance was created.") : null);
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
        symbol("edit"));
      edit.title = edit.getAttribute("aria-label");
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
      const compact = el("compact-summary");
      compact.hidden = section.hidden;
      if (section.hidden) return;
      const plan = rows.filter((r) => r.priority === "non-essential" && r.state === "running");
      const outreach = scope.value === "non-essential";
      const categories = new Map([["ec2-instance", "Instances"], ["ebs-volume", "Volumes"], ["elastic-ip", "Elastic IPs"]]);
      const totals = new Map();
      for (const row of rows) totals.set(row.type, (totals.get(row.type) || 0) + 1);
      let edge = 0;
      const stops = [], legend = h("div", { class: "ws-legend" });
      [...categories.keys()].forEach((key, i) => {
        const count = totals.get(key);
        if (!count) return;
        const start = edge, color = colors[i % colors.length];
        edge += 100 * count / rows.length;
        stops.push(color + " " + start + "% " + edge + "%");
        legend.append(h("div", {}, h("i", { style: "background:" + color }), categories.get(key), h("b", { text: count })));
      });
      const owners = new Set(plan.filter((r) => lib.workspaceStatus(r) === "To notify" && ctx.canEditResource(r)).map((r) => r.ownerEmail));
      const approved = plan.filter((r) => r.ownerReply?.decision === "stop").length;
      const accountCount = new Set(rows.map((r) => r.profile)).size;
      compact.textContent = rows.length + (rows.length === 1 ? " resource" : " resources") + " · " +
        accountCount + (accountCount === 1 ? " account" : " accounts") + " · " + money(rows) + " / mo";
      const unpriced = rows.filter((r) => !Number.isFinite(r.monthly)).length;
      const running = rows.filter((r) => r.type === "ec2-instance" && r.state === "running").length;
      const stopped = rows.filter((r) => r.type === "ec2-instance" && r.state === "stopped").length;
      const metric = (glyph, title, value, description) => h("div", { class: "ws-metric" },
        h("span", {}, symbol(glyph), title), h("strong", { text: value }), note(description));
      section.replaceChildren(
        h("div", { class: "ws-breakdown" }, h("div", { class: "ws-ring", style: "background:conic-gradient(" + stops.join(",") + ")" },
          h("strong", { text: rows.length })), legend),
        metric("power_settings_new", "Instance state", running + " running", stopped + " stopped"),
        metric("schedule", outreach ? "Owners to notify" : "Shutdown candidates", outreach ? owners.size : plan.length,
          approved + " approved · " + (plan.length - approved) + " pending"),
        metric("account_balance_wallet", "Est. monthly cost", money(rows),
          unpriced ? unpriced + " without pricing" : accountCount + (accountCount === 1 ? " account" : " accounts")));
    }
    let assistantFilters = {};
    function selection() {
      ctx.assistantSelection?.(assistantFilters, rows.length, selected);
      const size = selected.size;
      el("all").checked = size > 0 && size === rows.length;
      el("all").indeterminate = size > 0 && size < rows.length;
      el("all").disabled = !rows.length || saving;
      el("total").textContent = "(" + rows.length + ")";
      el("bulk").hidden = !size;
      el("selected").textContent = size + " selected";
      el("exclude-selected").disabled = saving;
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
    function renderTeamLinks() {
      const links = el("team-links");
      links.hidden = !el("filters").hidden || scope.value !== "teams" || layout.value === "board" ||
        Boolean(team.value || owner.value || account.value || priority.value || lifecycle.value || search.value) || !teams.length || teams.length > 8;
      if (links.hidden) return;
      links.replaceChildren(...lib.workspaceTeams(rows).map(({ key, name, count }) =>
        h("button", { type: "button", onclick: () => {
          team.value = key;
          update();
          filterToggle.focus();
        } }, name, h("span", { class: "ws-stage-count", text: count }))));
    }
    const ownership = el("ownership"), teamForm = el("ownership-form");
    const teamName = el("team-name"), teamEmail = el("team-email"), teamStatus = el("team-status");
    let assigning = false;
    el("team-close").onclick = el("team-cancel").onclick = () => { if (!assigning) ownership.close(); };
    ownership.oncancel = (event) => { if (assigning) event.preventDefault(); };
    function openTeam(row) {
      if (ctx.hasEmailDraft(row.key)) {
        ctx.toast("Save your email edit or press Escape in the email field before assigning a team.");
        return;
      }
      const name = row.name || row.resourceId;
      const current = row.tags.find(({ key }) => key === "Team")?.value || "";
      const snapshot = { ...row };
      teamName.value = current;
      teamEmail.value = "";
      teamStatus.textContent = "";
      el("target").replaceChildren(h("strong", { text: name }), note(row.profile + " · " + row.region),
        row.type === "ec2-instance" ? identifier(row) : note(row.resourceId), ctx.stateBadge(row));
      el("current").textContent = "Current team · " + (current || "Unassigned") + "   /   Owner email · " + (row.ownerEmail || "None");
      const suggestions = lib.teamSuggestions(ctx.resources(), ctx.data().teamOwners || [], row);
      const presets = el("presets"), save = el("team-save"), hint = el("team-hint");
      function existing() {
        const key = lib.teamKey(lib.validTeamName(teamName.value));
        return suggestions.find((item) => item.key === key);
      }
      let filledEmail = false;
      function clearShortcut() {
        if (filledEmail) teamEmail.value = "";
        filledEmail = false;
      }
      // Other resources can suggest an address, but only an explicit choice fills it.
      function showTeamAddresses(team) {
        const group = el("team-addresses");
        const addresses = team ? ctx.ownerEmails(
          ctx.resources().filter((other) => other.key !== row.key && lib.resourceTeams(other).has(team.key)),
          team.ownerEmail ? [team] : [],
        ).filter((address) => address.includes(lib.teamKey(teamEmail.value))).slice(0, 3) : [];
        group.hidden = !addresses.length;
        group.replaceChildren(note("Suggested for this team"), ...addresses.map((email) =>
          h("button", { type: "button", onclick: () => {
            teamEmail.value = email;
            filledEmail = true;
            teamStatus.textContent = "";
            group.hidden = true;
            teamEmail.focus();
          } }, symbol("mail"), email, team.ownerEmail === email ? note("Team mailbox") : null)));
      }
      function suggest(query) {
        const matches = lib.matchTeams(suggestions, query);
        const known = existing();
        showTeamAddresses(known);
        const creating = !known && lib.validTeamName(teamName.value);
        save.textContent = creating ? "Create and assign" : "Save assignment";
        hint.textContent = creating ? "New team · " + creating + " will be available in Teams after saving."
          : known ? "Existing team · " + known.name
          : "Choose a suggestion or type a new name to create a team.";
        presets.replaceChildren(...matches.slice(0, 4).map((item) => {
          const reason = item.sameOwner ? "Same owner email" : item.inAccount ? "Same account" : "Across accounts";
          const detail = item.ownerEmail || (reason + " · " + item.count + (item.count === 1 ? " resource total" : " resources total"));
          return h("button", { type: "button", onclick: () => {
            teamStatus.textContent = "";
            clearShortcut();
            teamName.value = item.name;
            if (item.ownerEmail) {
              teamEmail.value = item.ownerEmail;
              filledEmail = true;
            }
            suggest(item.name);
            presets.hidden = true;
            (item.ownerEmail ? save : teamEmail).focus();
          } }, h("strong", { text: item.name }), note(detail), h("span", { text: item.ownerEmail ? "Use both" : "Use team" }));
        }));
        presets.hidden = !matches.length;
      }
      teamEmail.onfocus = () => { presets.hidden = true; };
      teamEmail.oninput = () => { filledEmail = false; teamStatus.textContent = ""; showTeamAddresses(existing()); };
      teamName.oninput = () => { teamStatus.textContent = ""; clearShortcut(); suggest(teamName.value); };
      teamName.onfocus = () => { if (presets.hidden) suggest(teamName.value); };
      teamName.onkeydown = (event) => {
        if (event.isComposing) return;
        if (event.key === "ArrowDown" && !presets.hidden) {
          event.preventDefault();
          presets.firstElementChild.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          teamEmail.focus();
        }
      };
      presets.onkeydown = (event) => {
        if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        if (event.key === "ArrowUp") (event.target.previousElementSibling || teamName).focus();
        else event.target.nextElementSibling?.focus();
      };
      teamForm.onsubmit = async (event) => {
        event.preventDefault();
        if (assigning) return;
        const value = existing()?.name || lib.validTeamName(teamName.value);
        const email = teamEmail.value.trim().toLowerCase();
        if (!value) { teamName.focus(); teamStatus.textContent = "Start with a letter or number and use up to 120 valid AWS tag characters."; return; }
        if (value === current && !email) { teamStatus.textContent = "This team is already assigned."; return; }
        assigning = true;
        for (const control of teamForm.elements) control.disabled = true;
        teamStatus.textContent = "Saving assignment…";
        try {
          const error = await ctx.saveTeam(snapshot, value, email);
          if (error) { teamStatus.textContent = error; return; }
          ownership.close();
          ctx.toast("Assigned " + name + " to " + value + (email ? " · " + email : "") + ".");
        } finally {
          assigning = false;
          for (const control of teamForm.elements) control.disabled = false;
          if (ownership.open) teamName.focus();
        }
      };
      suggest("");
      ownership.showModal();
      teamName.select();
    }
    const activeDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
    function activeLabel(row) {
      const time = lib.lastActiveTime(row);
      if (time === null) return note("Last active unknown");
      return h("time", { class: "small", datetime: new Date(time).toISOString(),
        text: (row.state === "running" ? "Seen running " : "Stopped ") + activeDate.format(time) });
    }
    function rowFilter(input, value, label, text, className, glyph) {
      const title = "Filter by " + label + " " + text;
      return h("button", {
        type: "button", class: "ws-facet " + className, title, "aria-label": title,
        "aria-pressed": String(lib.teamKey(input.value) === value),
        onclick: () => {
          input.value = lib.teamKey(input.value) === value ? "" : value;
          update();
          filterToggle.focus();
        },
      }, glyph ? symbol(glyph) : null, text);
    }
    function identifier(row) {
      const code = h("code", { class: "resource-id", text: row.resourceId });
      const copy = h("button", { type: "button", class: "ws-copy ghost", title: "Copy instance ID",
        "aria-label": "Copy instance ID " + row.resourceId, onclick: async () => {
          const copied = await ctx.copyId(row.resourceId);
          if (!code.isConnected) return;
          if (!copied) window.getSelection()?.selectAllChildren(code);
          ctx.toast(copied ? "Instance ID copied." : "Copy unavailable. Copy the selected ID manually.");
        } }, symbol("content_copy"));
      return h("div", { class: "ws-id" }, code, copy);
    }
    function ownerField(row, name) {
      if (!row.ownerEmail || row.ownerExclusion) return ctx.ownerEmailEditor(row) || note("Missing email");
      const filter = rowFilter(owner, lib.teamKey(row.ownerEmail), "owner email", row.ownerEmail, "ws-email");
      if (row.ownerEmailSource && row.ownerEmailSource !== "label") filter.title += " · From " + row.ownerEmailSource;
      if (!ctx.canEditResource(row)) return filter;
      const editor = ctx.ownerEmailEditor(row);
      const title = "Edit owner email for " + name;
      const edit = h("button", { type: "button", class: "ghost ws-email-edit", title, "aria-label": title }, symbol("edit"));
      const display = h("div", { class: "ws-pair" }, filter, edit);
      function toggle(editing) {
        display.hidden = editing;
        editor.hidden = !editing;
      }
      toggle(ctx.hasEmailDraft(row.key));
      edit.onclick = () => { toggle(true); editor.querySelector("input").focus(); };
      editor.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !ctx.hasEmailDraft(row.key)) { toggle(false); edit.focus(); }
      });
      editor.addEventListener("focusout", (event) => {
        if (!editor.contains(event.relatedTarget) && !ctx.hasEmailDraft(row.key)) toggle(false);
      });
      return h("div", {}, display, editor);
    }
    function fields(row, compact = false) {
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
      const tagged = [...lib.resourceTeams(row)].map(([key, label]) =>
        rowFilter(team, key, "team", label, "ws-team-tag", "groups"));
      const action = tagged.length ? "Edit team" : "Assign team";
      const reason = lib.teamEditReason(row, ctx.data().teamProfiles, ctx.canEditResource(row) ? "" : ctx.labelReadOnlyReason(row));
      tagged.push(h("button", { type: "button", class: "ws-assign-team ghost", title: reason || action,
        "aria-label": action + " for " + name, "aria-haspopup": "dialog", disabled: saving,
        "aria-disabled": reason ? "true" : null, "aria-description": reason || null,
        onclick: reason ? null : () => openTeam(row) },
      symbol(tagged.length ? "edit" : "group_add"), tagged.length && !reason ? null : action));
      if (reason) tagged.push(h("span", { class: "small muted ws-team-reason", text: reason }));
      const hide = h("button", { type: "button", class: "ws-exclude", disabled: saving,
        "aria-label": "Exclude " + name + " " + row.resourceId, title: "Exclude this resource from your workspace and Webex batches",
        onclick: () => exclude([row], open) }, symbol("visibility_off"));
      const id = instance ? identifier(row) : note(row.resourceId);
      const info = h("div", { class: "ws-info" }, compact ? null : open, compact ? null : id,
        compact ? note(kind) : null,
        row.wizard?.resourceGroupId || row.wizard?.consoleGroup ? h("div", { class: "ws-wizard" },
          row.wizard.resourceGroupId ? rowFilter(wizard, "tag", "Launch Wizard", "Wizard tag", "ws-wizard-tag", "label") : null,
          row.wizard.consoleGroup ? rowFilter(wizard, "security-group", "security group pattern", "Wizard group", "ws-wizard-group", "shield") : null) : null,
        instance && sort.value === "last-active" ? activeLabel(row) : null,
        !ctx.canEditResource(row) ? note(ctx.labelReadOnlyReason(row)) : null);
      const state = h("div", { class: "ws-resource-state" },
        ctx.stateBadge(row), compact ? null : note(kind), ctx.accountBadge(row.profile, { region: row.region }),
        !compact && instance && status !== row.state ? note(status) : null);
      const keep = row.ownerReply?.decision === "keep";
      const badge = ctx.priorityBadge(row);
      if (keep && badge?.tagName === "SELECT" && row.priority !== "non-essential") {
        badge.querySelector('[value="non-essential"]').disabled = true;
        badge.title = "Keep online requested. Open resource details to review the reply.";
      }
      const email = ownerField(row, name);
      const ownership = h("div", { class: "ws-ownership" },
        h("div", { class: "ws-tags" }, tagged),
        lib.isEksNode(row) ? h("div", { class: "ws-node" }, email,
          h("button", { type: "button", class: "ws-exclude", onclick: () => setEks(true) }, "Exclude all EKS nodes")) : email);
      const group = row.priority || "unclassified";
      const priorityField = instance ? h("div", { class: "ws-pair", "data-priority": group },
        rowFilter(priority, group, "priority", groups.get(group), "ws-priority"),
        badge?.matches("select") ? editBadge(badge, "Priority", name) : null) : note("Not applicable");
      const life = row.lifecycle || "none";
      const filter = rowFilter(lifecycle, life, "lifecycle", lifecycles[life], "ws-lifecycle");
      return { check, open, id, info, state, ownership, priority: priorityField, life: editBadge(ctx.lifecycleBadge(row, filter), "Lifecycle", name),
        cost: h("strong", { class: "num", text: ctx.money(row.monthly) }), hide };
    }
    function labelHeader(field, label) {
      const order = h("button", {
        type: "button", class: "ghost ws-label-order", "data-sort": field, "aria-description": "Sortable", title: "Sort by " + field,
        onclick: () => {
          toggleSort(field);
          el("results").querySelector('[data-sort="' + field + '"]')?.focus({ preventScroll: true });
        },
      }, label, h("span", { "aria-hidden": "true" }));
      const filter = h("button", {
        type: "button", class: "ghost", "aria-label": "Filter by " + field, title: "Filter by " + field,
        onclick: () => {
          if (el("filters").hidden) filterToggle.click();
          el("filter-options").querySelector('[data-filter="workspace-' + field + '"][aria-pressed="true"]')?.focus();
        },
      }, symbol("tune"));
      return h("div", { class: "ws-label-header" }, order, filter);
    }
    function table(items) {
      const columns = [
        ["check", "Select"], ["info", "Resource", "name", "last-active"], ["state", "State & account", "state"],
        ["ownership", "Team & owner", "team", "email"], ["priority", "Priority", "priority"], ["life", "Lifecycle", "lifecycle"],
        ["cost", "Cost / mo"], ["hide", "Exclude"],
      ];
      return h("table", { "aria-label": scope.selectedOptions[0].textContent },
        h("thead", {}, h("tr", {}, columns.map(([key, text, ...sorts]) =>
          h("th", { scope: "col", "data-column": key,
            "aria-sort": sorts.includes(sort.value) ? (direction.value === "desc" ? "descending" : "ascending") : null },
          key === "priority" || key === "life" ? labelHeader(sorts[0], text) :
            key === "check" || key === "hide" ? h("span", { class: "sr-only", text }) : text)))),
        h("tbody", {}, items.map((row) => {
          const cells = fields(row);
          return h("tr", {}, columns.map(([key, label]) => h("td", { "data-label": label, "data-column": key }, cells[key])));
        })));
    }
    const boardResults = el("results");
    const expandedCards = new Set();
    let boardDrag;
    const dropTarget = (row) => lib.shutdownDropTarget(row, {
      canReviewNotice: ctx.canReviewNotices() && ctx.canEditResource(row),
      canReviewReply: row.notice && ctx.canReviewReply(row),
      canStop: ctx.canPower(row),
    });
    function reviewBoardDrop(key, destination) {
      const row = rows.find((item) => item.key === key);
      if (!row || dropTarget(row) !== destination) return;
      if (destination === "notified") ctx.notify([key], { scope: row.name || row.resourceId });
      else if (destination === "confirmed") ctx.reviewReply(row);
      else if (destination === "stopped") ctx.reviewStop(key);
    }
    function endBoardDrag() {
      if (!boardDrag) return;
      const { card, lane } = boardDrag;
      delete card.dataset.dragging;
      delete lane.dataset.dropTarget;
      delete lane.dataset.over;
      boardDrag = null;
    }
    function beginBoardDrag(card, row, destination) {
      endBoardDrag();
      const lane = boardResults.querySelector('[data-stage="' + destination + '"]');
      if (!lane || dropTarget(row) !== destination) return false;
      boardDrag = { key: row.key, card, lane };
      card.dataset.dragging = "";
      lane.dataset.dropTarget = "";
      return true;
    }
    function finishBoardDrag(target) {
      const { key, lane } = boardDrag;
      endBoardDrag();
      if (lane.contains(target)) reviewBoardDrop(key, lane.dataset.stage);
    }
    boardResults.addEventListener("dragover", (event) => {
      if (!boardDrag) return;
      event.preventDefault();
      const over = boardDrag.lane.contains(event.target);
      boardDrag.lane.toggleAttribute("data-over", over);
      event.dataTransfer.dropEffect = over ? "move" : "none";
    });
    boardResults.addEventListener("drop", (event) => {
      if (!boardDrag) return;
      event.preventDefault();
      finishBoardDrag(event.target);
    });
    function enableCardDrag(card, grip, row, destination) {
      card.draggable = true;
      card.addEventListener("pointerdown", (event) => {
        card.draggable = !event.target.closest("input, select, textarea, .ws-card-details");
      });
      card.addEventListener("pointerup", () => { card.draggable = true; });
      card.addEventListener("pointercancel", () => { card.draggable = true; });
      card.addEventListener("dragstart", (event) => {
        if (event.target !== card || !event.dataTransfer || !beginBoardDrag(card, row, destination)) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData("application/x-ec2-board-card", "card");
        event.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragend", endBoardDrag);
      // Allow scrolling through the card on touch screens. Only the grip captures swipes.
      grip.addEventListener("pointerdown", (event) => {
        if (event.pointerType === "mouse" || !event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        if (beginBoardDrag(card, row, destination)) grip.setPointerCapture(event.pointerId);
      });
      function touchTarget(event) {
        const bounds = boardResults.getBoundingClientRect();
        // Reveal the next column at the right edge, leaving a little room under the finger.
        if (event.clientX > bounds.right + 12) return null;
        if (event.clientX > bounds.right - 36) {
          const overflow = boardDrag.lane.getBoundingClientRect().right - bounds.right;
          if (overflow > 0) boardResults.scrollLeft += overflow;
        }
        return document.elementFromPoint(Math.min(event.clientX, bounds.right - 2), event.clientY);
      }
      grip.addEventListener("pointermove", (event) => {
        if (!grip.hasPointerCapture(event.pointerId) || boardDrag?.card !== card) return;
        const { lane } = boardDrag;
        lane.toggleAttribute("data-over", lane.contains(touchTarget(event)));
      });
      grip.addEventListener("pointerup", (event) => {
        if (grip.hasPointerCapture(event.pointerId) && boardDrag?.card === card) {
          finishBoardDrag(touchTarget(event));
        }
      });
      grip.addEventListener("lostpointercapture", endBoardDrag);
    }
    function boardCard(row) {
      const { check, open, id, info, state, priority, life, ownership, cost, hide } = fields(row, true);
      const destination = dropTarget(row);
      const name = row.name || row.resourceId;
      const lane = stages.find((stage) => stage.id === destination);
      const grip = lane ? h("span", { class: "ws-grip", "aria-hidden": "true", title: "Drag to " + lane.title },
        symbol("drag_indicator")) : null;
      const details = h("div", { class: "ws-card-details" }, info, ownership,
        h("div", { class: "ws-row" }, priority, life, hide));
      const toggle = h("button", { type: "button", class: "ghost ws-card-toggle", "aria-label": "Details for " + name,
        onclick: () => {
          if (details.hidden) expandedCards.add(row.key); else expandedCards.delete(row.key);
          expand(details.hidden);
        } }, "Details");
      const ownerSummary = row.ownerEmail && !row.ownerExclusion
        ? rowFilter(owner, lib.teamKey(row.ownerEmail), "owner email", row.ownerEmail, "ws-email", "mail")
        : note(row.ownerExclusion || "Missing owner email");
      function expand(show) {
        details.hidden = !show;
        ownerSummary.hidden = show;
        toggle.setAttribute("aria-expanded", String(show));
      }
      expand(expandedCards.has(row.key) || ctx.hasEmailDraft(row.key));
      cost.title = "Estimated monthly cost";
      if (row.monthly != null) cost.append("/mo");
      const card = h("article", { "aria-label": name },
        h("div", { class: "ws-card-title" }, grip, open, check),
        h("div", { class: "ws-card-id" }, id, cost), state, ownerSummary);
      const actions = h("div", { class: "ws-card-actions" }, toggle);
      if (lane) {
        const [icon, label] = {
          notified: ["chat", "Review notice"], confirmed: ["task_alt", "Review reply"], stopped: ["stop_circle", "Review stop"],
        }[destination];
        actions.append(h("button", {
          type: "button", class: "ws-review", title: "Drag to " + lane.title + " or click to " + label.toLowerCase(),
          "aria-label": label + " for " + name, "aria-haspopup": "dialog",
          onclick: () => reviewBoardDrop(row.key, destination),
        }, symbol(icon), label));
        enableCardDrag(card, grip, row, destination);
      } else if (row.state === "running") {
        actions.append(note(row.ownerReply?.decision === "stop" ? "Owner stops" : row.notice ? "Awaiting owner" :
          row.ownerExclusion ? "Notices excluded" : !row.ownerEmail ? "Email required" : "Read only"));
      }
      card.append(actions, details);
      return h("li", {}, card);
    }
    function board(lanes) {
      const columns = stages.map(({ id, title, description, empty }) => {
        const items = lanes.get(id);
        const heading = "workspace-stage-" + id;
        const cards = items.slice(0, limit).map(boardCard);
        return h("section", { "data-stage": id, "aria-labelledby": heading },
          h("div", { class: "ws-stage-heading" },
            h("h2", { id: heading, tabindex: "-1" },
              symbol({ tagged: "sell", notified: "mark_email_read", confirmed: "task_alt", stopped: "stop_circle" }[id]), title),
            h("span", { class: "ws-stage-count", text: items.length, "aria-hidden": "true" }),
            h("span", { class: "sr-only", text: items.length + " instances" }),
            h("p", {}, h("span", { text: description }), h("span", { class: "ws-drop-hint", text: "Drop to review" }))),
          cards.length ? h("ul", {}, cards) : h("p", { class: "ws-stage-empty", text: empty }));
      });
      return h("div", { class: "ws-board" }, columns);
    }
    function render() {
      // Normalize the URL controls even when inventory hasn't loaded yet.
      renderSort();
      if (root.hidden || !ctx.data()) return;
      endBoardDrag();
      const viewer = ctx.data().viewer?.email;
      const resources = ctx.resources();
      loadExclusions();
      for (const item of root.querySelectorAll("[data-layout]")) item.setAttribute("aria-pressed", String(item.dataset.layout === layout.value));
      const cards = layout.value === "board";
      const currentTeam = teams.find(({ key }) => key === lib.teamKey(team.value));
      el("title").textContent = cards && scope.value === "non-essential" ? "Shutdown board"
        : scope.value === "teams" && currentTeam ? currentTeam.name + " resources" : scope.selectedOptions[0].textContent;

      el("note").textContent = cards ? "Drag a card to the highlighted column or use its action to review the next step." : {
        mine: viewer ? "Resources linked to " + viewer + " across AWS accounts." : "No signed-in email available. Choose All Resources to browse inventory.",
        critical: "Critical instances stay online during shutdown.",
        "non-essential": "Only running instances enter the shutdown plan." + (shutdown?.stopDate ? " Target date " + shutdown.stopDate + "." : ""),
        unclassified: "Choose a priority for instances without one.",
        missing: "Add an owner email to enable Webex notices.",
        all: "Click a team, owner email, priority or lifecycle to filter. Use the pencil to edit.",
        teams: "Browse resources by their AWS Team tag.",
      }[scope.value];
      const nodeCount = resources.filter(lib.isEksNode).length;
      el("eks-control").hidden = !eks.checked && (!nodeCount || ["mine", "missing"].includes(scope.value));
      el("eks-count").textContent = nodeCount;
      priorityCounts.clear();
      lifecycleCounts.clear();
      const notice = ctx.notice();
      const linked = notice && notice.id === search.value && !cards ? notice : null;
      const inventory = linked ? resources.filter((row) => row.type === "ec2-instance" && row.resourceId === linked.id) : resources;
      assistantFilters = {
        scope: scope.value, account: account.value, priority: priority.value, lifecycle: lifecycle.value, state: instanceState.value, board: cards,
        launchWizard: wizard.value, team: team.value, ownerEmail: owner.value, query: search.value.trim(),
        excludeNames, excludeKeys: [...excludeKeys.keys()], excludeEks: eks.checked,
        resourceId: linked?.id,
      };
      const matches = lib.workspaceRows(inventory, { ...assistantFilters, viewer, accounts, excludeKeys }, cards ? null : priorityCounts, lifecycleCounts);
      const byState = lib.workspaceStateGroups(matches);
      rows = lib.sortWorkspaceRows(byState[instanceState.value], sort.value, direction.value);
      for (const { item, count, value } of stateButtons) {
        item.setAttribute("aria-pressed", String(value === instanceState.value));
        count.textContent = byState[value].length;
      }
      renderTeamLinks();
      const lanes = new Map(stages.map(({ id }) => [id, []]));
      if (cards) for (const row of rows) lanes.get(lib.shutdownStage(row)).push(row);
      const keys = new Set(rows.map((r) => r.key));
      for (const key of selected) if (!keys.has(key)) selected.delete(key);
      summary();
      selection();
      el("more").hidden = cards ? ![...lanes.values()].some((items) => items.length > limit) : rows.length <= limit;
      renderFilters();
      const results = el("results");
      const scroll = results.scrollLeft;
      const missing = linked && !linked.pending && !linked.row && !linked.ambiguous;
      const warning = missing || linked?.ambiguous ? h("section", { class: "empty-state", role: "status" },
        h("h2", { text: missing ? "Instance unavailable" : "Choose an account" }),
        h("code", { text: notice.id }),
        h("p", { text: missing ? "This ID isn’t in the latest inventory. It may have been removed or be outside your access."
          : "More than one instance matches. Check the account and region before opening a resource." }),
        button("Browse all resources", () => ctx.openResourceScope("all"))) : null;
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
      results.replaceChildren(...(warning ? [warning] : []));
      if (!missing) results.append(cards ? board(lanes) : rows.length ? table(rows.slice(0, limit)) :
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
      account.value = priority.value = lifecycle.value = wizard.value = search.value = team.value = owner.value = instanceState.value = "";
      filterText = "";
      update();
    }
    for (const item of root.querySelectorAll("[data-layout]")) item.onclick = () => {
      layout.value = item.dataset.layout;
      // Only non-essential instances can appear on the board.
      if (layout.value === "board" && priority.value && priority.value !== "non-essential") {
        ctx.toast("The board only shows non-essential instances. Remove the priority filter to see them.");
      }
      render();
      ctx.queryChanged();
    };

    search.oninput = account.onchange = priority.onchange = lifecycle.onchange = team.onchange = update;
    el("reset").onclick = () => {
      saveExclusions([]);
      excludeKeys.clear();
      eks.checked = false;
      saveResources();
      switchScope(scope.value);
      filterToggle.focus();
    };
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
    ctx.bindQuery({ scope: "workspace-scope", layout: "workspace-layout", state: "workspace-state", sort: "workspace-sort", dir: "workspace-direction",
      q: "workspace-search", email: "workspace-owner", account: "workspace-account", team: "workspace-team", priority: "workspace-priority", lifecycle: "workspace-lifecycle",
      launchWizard: "workspace-wizard" }, () => {
      selected.clear(); limit = page; feedback(""); render();
    });
    ctx.notifyTargets(targets);
    ctx.onShow(render);
    function refreshTeams(resources) {
      const selectedTeam = lib.teamKey(team.value);
      teams = lib.workspaceTeams(resources);
      team.replaceChildren(new Option("All teams", ""), ...teams.map(({ key, name }) => new Option(name, key)));
      if (selectedTeam && !teams.some(({ key }) => key === selectedTeam)) team.append(new Option(selectedTeam, selectedTeam));
      team.value = selectedTeam;
      render();
    }
    ctx.onData((_, resources) => refreshTeams(resources));
    ctx.onLabels(refreshTeams);
  },
  styles: `
#view-workspace .ws-main{display:grid;gap:clamp(10px,1.2vw,16px);min-width:0;container-type:inline-size}
#view-workspace search{display:grid;gap:12px;min-width:0}
#view-workspace #workspace-storage:empty,#view-workspace #workspace-glob-status:empty{display:none}
#view-workspace .ws-eks{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line-2);background:var(--surface);padding:7px 10px;border-radius:9px;font-size:13px;font-weight:600;cursor:pointer}
#view-workspace .ws-eks:has(:checked),#view-workspace #workspace-manage{background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#view-workspace .ws-eks:focus-within{outline:2px solid var(--accent);outline-offset:2px}
#view-workspace .ws-exclude{min-height:26px;padding:2px 5px;font-size:12px;gap:4px;background:transparent;border-color:transparent;color:var(--muted)}
#view-workspace .ws-exclude svg{width:14px;height:14px}
#view-workspace .ws-node{display:grid;gap:4px;justify-items:start}
#view-workspace .ws-node .ws-exclude{padding-inline:0;color:var(--accent-ink)}
#view-workspace .ws-exclude:hover,#view-workspace .ws-exclude:focus-visible{background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace #workspace-hidden h2{font-size:15px;margin-block-end:4px}
#view-workspace #workspace-hidden-list{max-height:35dvh;overflow:auto;font-size:13px}
#view-workspace #workspace-hidden-list li{padding:8px 4px;border-top:1px solid var(--line);overflow-wrap:anywhere}
#view-workspace #workspace-hidden-list strong{display:block}
@media(pointer:coarse){#view-workspace :is(.ws-exclude,.ws-eks,#workspace-manage,#workspace-restore,#workspace-exclude-selected,#workspace-hidden-list button){min-height:48px}}
#view-workspace .ws-switch button{font-size:13px;background:none;border-color:transparent;color:var(--muted)}
#view-workspace .ws-switch button[aria-pressed=true],#view-workspace .ws-switch button:hover{background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace .ws-row,#view-workspace .ws-all{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
#view-workspace .ws-fill{flex:1 1 265px}
#view-workspace h1{font-size:clamp(24px,3vw,32px);letter-spacing:-.04em;line-height:1.25;margin-bottom:5px}
#view-workspace .ws-switch{display:flex;padding:3px;background:var(--surface);border:1px solid var(--line);border-radius:11px}
#view-workspace .ws-switch button{padding:6px 10px}
#view-workspace .ws-states{max-width:100%;flex-wrap:wrap}
#view-workspace .ws-states button{gap:5px;padding-inline:8px;flex:auto}
#view-workspace .ws-states button[aria-pressed=true]{border-color:var(--accent)}
#view-workspace .ws-sort{gap:5px}
#view-workspace #workspace-sort-fields{display:contents}
#view-workspace .ws-sort>span{padding-inline:5px}
#view-workspace .ws-sort button{padding:5px 8px;gap:5px;font-size:12px;color:var(--muted);border-color:transparent;background:none}
#view-workspace .ws-sort button:is(:hover,[aria-pressed=true]){background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace .ws-sort button[aria-pressed=true]{border-color:var(--accent)}
#view-workspace #workspace-sort-clear{text-decoration:underline;text-underline-offset:3px}
@media(pointer:coarse){#view-workspace :is(.ws-states,.ws-sort) button{min-height:48px}}
#view-workspace :is(select,input){max-width:100%;min-width:0;font-size:13px}
#view-workspace #workspace-exclusions{display:grid;gap:6px}
#view-workspace #workspace-globs{flex:1 1 240px;min-width:0}
#view-workspace .ws-search{flex:1 1 220px;position:relative;min-width:0}
#view-workspace .ws-search svg{position:absolute;inset:50% auto auto 10px;translate:0 -50%;color:var(--muted)}
#view-workspace #workspace-search{width:100%;padding-left:34px;background:var(--surface)}
#view-workspace search button{font-size:12px;min-height:30px}
#view-workspace search button[aria-expanded=true]{color:var(--accent-ink);border-color:var(--accent)}
#view-workspace .ws-states button:not([data-state=""])::before,#view-workspace .ws-priority::before{content:"";width:6px;height:6px;background:currentColor;border-radius:50%;flex:none}
#view-workspace .ws-states button[data-state=running]::before{background:var(--good)}
#view-workspace .ws-filter-pill b{min-width:0;color:var(--text)}
#view-workspace .ws-filters{display:grid;gap:12px;padding:16px;border:1px solid var(--line);background:var(--surface);border-radius:12px}
#view-workspace #workspace-filter-options{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,max(30%,220px)),1fr));gap:12px 16px;align-items:start}
#view-workspace .ws-filters fieldset{border:none;padding:0;margin:0;min-width:0}
#view-workspace .ws-counted-filter{grid-column:1/-1}
#view-workspace .ws-counted-filter button{gap:6px}
#view-workspace .ws-counted-filter [data-priority]:not([data-priority=""])::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--tone,var(--muted))}
@media(pointer:coarse){#view-workspace search .ws-counted-filter button{min-height:44px}}
#view-workspace .ws-filters legend{font-size:12px;font-weight:650;color:var(--muted);padding:0 0 6px}
#view-workspace .ws-filter-values{display:flex;flex-wrap:wrap;gap:6px;max-height:12rem;overflow:auto;padding:3px}
#view-workspace .ws-filters input{margin-bottom:4px;width:100%}
#view-workspace .ws-filter-values button,#view-workspace .ws-filter-pill,#view-workspace .ws-stage-jumps button{font-size:12px;min-width:0;padding:5px 9px;border-color:var(--line);background:var(--surface);border-radius:7px;white-space:normal;overflow-wrap:anywhere;text-align:start}
#view-workspace .ws-filter-values button[aria-pressed=true],#view-workspace .ws-filter-pill{background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#view-workspace #workspace-reset{justify-self:start}
#view-workspace .ws-edit-label{min-width:0;padding:3px;background:transparent;border-color:transparent;font-size:12px;white-space:normal;text-align:start;overflow-wrap:anywhere}
#view-workspace .ws-edit-label svg{color:var(--muted)}
#workspace-choice h2{font-size:18px}
#workspace-choice .ws-choice{justify-content:space-between;gap:10px;min-height:42px;white-space:normal;text-align:start}
#workspace-choice .ws-choice[aria-pressed=true]{background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#view-workspace .ws-team-links button{white-space:normal;overflow-wrap:anywhere;text-align:start;min-width:0;background:var(--surface)}
#view-workspace :is(.ws-tags,.ws-pair,.ws-id){display:flex;align-items:center;gap:3px;min-width:0;max-width:100%}
#view-workspace .ws-tags{flex-wrap:wrap}
#view-workspace .ws-assign-team[aria-disabled=true]{color:var(--muted);cursor:not-allowed;background:none}
#view-workspace .ws-team-reason{flex-basis:100%;overflow-wrap:anywhere}
#view-workspace .ws-ownership{display:grid;gap:2px;min-width:0;overflow-wrap:anywhere;grid-template-columns:minmax(0,1fr)}
#view-workspace :is(.ws-copy,.ws-assign-team,.ws-email-edit,.ws-edit-label){min-height:26px;min-width:26px;padding:3px}
#view-workspace :is(.ws-ownership,.ws-info,.ws-edit-label) svg{width:15px;height:15px}
#view-workspace .ws-assign-team{font-size:12px;color:var(--accent-ink)}
#view-workspace .ws-facet{font-size:12px;padding:3px;min-height:26px;text-align:start;min-width:0;white-space:normal;overflow-wrap:anywhere;background:transparent;border:1px solid transparent;border-radius:6px}
#view-workspace .ws-email{color:var(--muted);font-weight:400}
#view-workspace .ws-priority{color:var(--tone);background:color-mix(in oklab,var(--tone) 9%,var(--surface));border-color:color-mix(in oklab,var(--tone) 25%,var(--line));padding:3px 7px}
#view-workspace .ws-pair{--tone:var(--muted)}
#view-workspace [data-priority=critical]{--tone:light-dark(#a32230,#ff9297)}
#view-workspace [data-priority=essential]{--tone:light-dark(#155db9,#8bbcff)}
#view-workspace [data-priority=non-essential]{--tone:var(--accent-ink)}
#view-workspace :is(.ws-facet,.ws-edit-label,.ws-copy,.ws-email-edit,.ws-assign-team):is(:hover,:focus-visible,[aria-pressed=true]){background:var(--accent-wash);border-color:var(--accent);color:var(--accent-ink)}
#workspace-ownership{width:min(490px,100%);overflow-wrap:anywhere}
#workspace-ownership :is(h1,label){display:flex;align-items:center;gap:8px}
#workspace-ownership svg{color:var(--accent-ink)}
#workspace-ownership .ws-target{display:grid;gap:8px;padding:12px;background:var(--raised);border-radius:10px}
#workspace-ownership #workspace-target{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:2px 8px}
#workspace-ownership #workspace-target strong{color:var(--text);font-size:14px}
#workspace-ownership .ws-team-info{display:flex;align-items:center;gap:10px;background:var(--accent-wash);border-radius:10px;padding:12px}
#workspace-ownership #workspace-team-addresses{display:grid;grid-template-columns:minmax(0,1fr)}
#workspace-ownership #workspace-team-addresses button{justify-content:start;padding:9px;border-radius:8px;overflow-wrap:anywhere}
#view-workspace #workspace-ownership-title{font-size:21px;margin:0}
#workspace-ownership-form{gap:22px}
#workspace-ownership .d-foot{justify-content:end}
#workspace-team-status{flex-basis:100%}
#workspace-ownership #workspace-target{font-size:13px;color:var(--muted)}
#workspace-ownership .field{display:grid;gap:6px;min-width:0}
#workspace-ownership .field .small{font-weight:400}
#workspace-ownership input{width:100%;font-size:16px}
#workspace-team-addresses{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
#workspace-team-addresses button{max-width:100%;white-space:normal;overflow-wrap:anywhere;font-size:12px;padding:5px 9px;color:var(--accent-ink);background:var(--accent-wash);border-radius:14px}
#workspace-team-addresses button:hover{border-color:var(--accent)}
#workspace-presets{display:grid;gap:4px;padding:3px;max-height:30dvh;overflow:auto;scroll-padding:4px}
#workspace-presets button{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 10px;text-align:start;white-space:normal;padding:8px 10px;font-size:13px;color:var(--text)}
#workspace-presets strong{font-weight:650}
#workspace-presets button:is(:focus-visible,:hover){background:var(--accent-wash);border-color:var(--accent)}
#workspace-presets button span:last-child{grid-column:2;grid-row:1/3;font-size:12px;color:var(--accent-ink)}
#workspace-team-status:empty{display:none}
@media(pointer:coarse){#view-workspace .ws-assign-team,#workspace-ownership button{min-height:48px}}
#view-workspace .ws-all{font-size:13px;margin-inline-start:auto}
#view-workspace #workspace-bulk,#view-workspace #workspace-feedback{background:var(--accent-wash);padding:10px 14px;border-radius:10px;font-size:13px}
#view-workspace #workspace-clear{margin-inline-end:auto}
#view-workspace #workspace-message{color:var(--accent-ink)}
#view-workspace #workspace-summary{display:grid;grid-template-columns:1.2fr repeat(3,1fr);gap:12px}
#view-workspace #workspace-summary>div{display:grid;align-content:center;gap:6px;padding:15px;border:1px solid var(--line);border-radius:14px;background:var(--surface);min-width:0}
#view-workspace .ws-metric>span:first-child{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--muted)}
#view-workspace .ws-metric svg{background:color-mix(in oklab,currentColor 12%,transparent);color:var(--accent-ink);padding:5px;border-radius:8px;width:27px;height:27px}
#view-workspace .ws-metric:nth-child(3) svg{color:var(--warn)}
#view-workspace .ws-metric:last-child svg{color:var(--acct-5)}
#view-workspace #workspace-summary strong{font-size:26px;font-variant-numeric:tabular-nums;line-height:1.25}
#view-workspace #workspace-summary .ws-breakdown{display:flex;align-items:center;gap:18px}
#view-workspace .ws-ring{width:76px;aspect-ratio:1;display:grid;place-items:center;border-radius:50%;flex:none}
#view-workspace #workspace-summary .ws-ring strong{background:var(--surface);border-radius:50%;width:60px;aspect-ratio:1;display:grid;place-items:center;font-size:19px}
#view-workspace .ws-legend{flex:auto;font-size:12px;color:var(--muted);display:grid;gap:3px}
#view-workspace .ws-legend div{display:flex;align-items:center;gap:6px}
#view-workspace .ws-legend i{width:7px;height:7px;border-radius:50%;flex:none}
#view-workspace .ws-legend b{margin-inline-start:auto;color:var(--text)}
#view-workspace #workspace-results{min-width:0}
#view-workspace table{table-layout:fixed;background:var(--surface);width:100%;border:1px solid var(--line);border-radius:14px;border-collapse:separate;border-spacing:0;overflow:hidden}
#view-workspace :is(th,td){padding:10px 6px;text-align:start;vertical-align:middle;font-size:13px;white-space:normal;overflow-wrap:anywhere}
#view-workspace th{background:var(--raised);color:var(--muted);font-size:12px}
#view-workspace .ws-label-header{display:flex;align-items:center;gap:4px}
#view-workspace .ws-label-header button{font:inherit;color:inherit;padding:3px;min-width:26px;min-height:26px;gap:5px}
#view-workspace .ws-label-header svg{width:15px;height:15px}
#view-workspace th[aria-sort] .ws-label-order,#view-workspace .ws-label-header button:hover{color:var(--accent-ink)}
#view-workspace .ws-label-order span::before{content:"↕"}
#view-workspace th[aria-sort=descending] .ws-label-order span::before{content:"↓"}
#view-workspace th[aria-sort=ascending] .ws-label-order span::before{content:"↑"}
#view-workspace td{border-top:1px solid var(--line);border-bottom:0}
#view-workspace [data-column=check],#view-workspace [data-column=hide]{width:38px;text-align:center}
#view-workspace [data-column=cost]{width:80px;text-align:end}
#view-workspace [data-column=priority]{width:155px}
#view-workspace [data-column=ownership]{width:22%}
#view-workspace [data-column=life]{width:16%}
#view-workspace [data-column=state]{width:18%}
#view-workspace .life{display:inline-grid;grid-template-columns:auto minmax(0,1fr) auto;gap:0 3px;white-space:normal;max-width:100%}
#view-workspace .life .ws-lifecycle{grid-column:2}
#view-workspace .life .meta{grid-column:1/-1}
#view-workspace tbody tr:hover{background:var(--raised)}
#view-workspace .ws-info{display:grid;grid-template-columns:minmax(0,1fr);gap:3px;justify-items:start;min-width:0;flex:1;overflow-wrap:anywhere}
#view-workspace .ws-name{white-space:normal;overflow-wrap:anywhere;text-align:start;border:0;padding:0;background:none;font-weight:650}
#view-workspace .ws-id{color:var(--muted)}
#view-workspace .ws-id code{font-size:11px;min-width:0}
#view-workspace .ws-resource-state .acct{width:100%;background:none;border:0;padding:0;color:var(--muted);white-space:normal;overflow-wrap:anywhere}
#view-workspace .ws-resource-state .acct i{display:none}
#view-workspace .ws-name:hover{color:var(--accent-ink);text-decoration:underline}
#view-workspace .ws-wizard{display:flex;flex-wrap:wrap;gap:4px}
#view-workspace .ws-wizard .ws-facet{padding:2px 6px;background:var(--accent-wash);color:var(--accent-ink)}
#view-workspace .ws-wizard .ws-wizard-group{background:var(--surface);border-color:var(--line);color:var(--muted)}
#view-workspace .ws-info .small{color:var(--muted)}
#view-workspace .ws-resource-state{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
#view-workspace .ws-resource-state .state{margin:0;color:var(--muted);font-weight:650;text-transform:capitalize}
#view-workspace .ws-resource-state .state[data-state=running]{color:light-dark(#067042,#6ce5ae)}
#view-workspace .ws-resource-state .state:is([data-state=running],[data-state=stopped]) i{background:currentColor}
#view-workspace .ws-board-scroll{position:relative;overflow-x:auto;scrollbar-width:thin;padding-block-end:8px}
#view-workspace .ws-board{display:grid;grid-template-columns:repeat(4,minmax(235px,1fr));gap:8px;align-items:stretch}
#view-workspace .ws-stage-jumps{display:none;flex-wrap:wrap;gap:6px}
@container (width < 977px){#view-workspace .ws-stage-jumps{display:flex}}
@container (width < 540px){#view-workspace .ws-board{grid-template-columns:repeat(4,clamp(235px,83cqi,320px));gap:10px}}
#view-workspace .ws-board section{--stage:var(--c0);display:grid;align-content:start;gap:6px;min-width:0;min-height:190px;background:color-mix(in oklab,var(--stage) 5%,var(--bg));border:1px solid var(--line);border-radius:12px;padding:7px}
#view-workspace .ws-board [data-drop-target]{border-color:var(--accent);background:var(--accent-wash);outline:2px dashed var(--accent);outline-offset:-4px}
@media(forced-colors:active){#view-workspace .ws-board [data-drop-target]{outline-color:Highlight}}
#view-workspace .ws-board [data-stage=tagged]{--stage:var(--warn)}
#view-workspace .ws-board [data-stage=notified]{--stage:var(--c1)}
#view-workspace .ws-board [data-stage=confirmed]{--stage:var(--accent)}
#view-workspace .ws-stage-heading{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 6px;align-items:start;border-top:3px solid var(--stage);padding:8px 2px 2px}
#view-workspace .ws-board h2{font-size:14px;font-weight:700;display:flex;align-items:center;gap:7px}
#view-workspace .ws-board :is(h2 svg,.ws-stage-count){color:color-mix(in oklab,var(--stage) 68%,var(--text))}
#view-workspace .ws-board :is(ul,li,article){min-width:0;grid-template-columns:minmax(0,1fr)}
#view-workspace :is(.ws-stage-heading p,.ws-stage-empty){color:var(--muted);font-size:12px}
#view-workspace .ws-stage-heading p{grid-column:1/-1}
#view-workspace .ws-stage-count{background:var(--raised);border-radius:12px;padding:1px 7px;font-size:12px;font-variant-numeric:tabular-nums}
#view-workspace .ws-stage-empty{padding:12px 9px;border:1px dashed var(--line-2);border-radius:8px}
#view-workspace .ws-board ul{display:grid;gap:6px}
#view-workspace .ws-board article{display:grid;gap:2px;padding:7px 9px;background:var(--surface);border-radius:9px;border:1px solid var(--line);font-size:12px}
#view-workspace .ws-board article[draggable=true],#view-workspace .ws-grip{cursor:grab}
#view-workspace .ws-board article[draggable=true]:hover{border-color:color-mix(in oklab,var(--stage) 50%,var(--line))}
#view-workspace .ws-grip{display:grid;place-items:center;flex:none;color:var(--muted);touch-action:none;-webkit-user-select:none;user-select:none;margin-inline-start:-5px;width:20px;height:24px}
#view-workspace .ws-board article[data-dragging]{opacity:.5;cursor:grabbing}
#view-workspace .ws-board [data-over]{outline-style:solid;background:color-mix(in oklab,var(--accent) 18%,var(--bg))}
#view-workspace .ws-drop-hint,#view-workspace [data-drop-target] .ws-stage-heading p span:first-child{display:none}
#view-workspace [data-drop-target] .ws-drop-hint{display:inline;font-weight:650;color:var(--accent-ink)}
#view-workspace :is(.ws-card-title,.ws-card-id,.ws-card-actions){display:flex;gap:5px;align-items:center;justify-content:space-between;min-width:0}
#view-workspace .ws-card-title input{flex:none;margin:0}
#view-workspace .ws-board article .ws-name{font-size:13px;min-width:0;min-height:24px;line-height:1.25;margin-inline-end:auto}
#view-workspace .ws-card-id .num{flex:none;font-size:12px;white-space:nowrap}
#view-workspace .ws-card-id code{overflow-wrap:anywhere}
#view-workspace .ws-card-id .ws-copy{flex:none;min-width:24px;min-height:24px}
#view-workspace .ws-board .ws-resource-state{gap:1px 7px}
#view-workspace .ws-board .ws-resource-state .acct{width:auto;min-width:0;font-size:12px}
#view-workspace .ws-board article>.ws-email{justify-self:start;max-width:100%;padding:0;min-height:24px}
#view-workspace .ws-board article svg{width:15px;height:15px;flex:none}
#view-workspace .ws-card-details{display:grid;gap:4px;min-width:0;padding-block:4px}
#view-workspace .ws-card-details .ws-row{gap:4px}
#view-workspace .ws-card-actions{margin-top:2px;border-top:1px solid var(--line);padding-top:4px;flex-wrap:wrap}
#view-workspace .ws-card-actions button{min-height:26px;padding:2px 6px;font-size:12px;border-radius:6px}
#view-workspace .ws-card-toggle{color:var(--muted);margin-inline-start:-5px}
#view-workspace .ws-card-toggle::before{content:"";border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);width:6px;height:6px}
#view-workspace .ws-card-toggle[aria-expanded=true]::before{transform:rotate(45deg) translateY(-2px)}
#view-workspace .ws-board .ws-review{background:var(--accent-wash);color:var(--accent-ink);border-color:transparent}
#view-workspace .ws-board .ws-review:hover{border-color:var(--accent)}
#view-workspace :is(tr,article):has(input:checked){background:var(--accent-wash)}
#view-workspace .ws-board article :is(.ws-info,.life,.email-edit,.ws-row){max-width:100%;min-width:0}
#view-workspace input[type=checkbox]{cursor:pointer}
#workspace-compact-summary{display:none}
@container (width < 980px){
 #view-workspace #workspace-summary{grid-template-columns:repeat(2,minmax(0,1fr))}
 #view-workspace table,#view-workspace tbody{display:block;background:none;border:0}
 #view-workspace thead{display:block;position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
 #view-workspace tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;position:relative;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
 #view-workspace tbody td[data-column]{display:block;padding:0;border:none;min-width:0;width:auto;text-align:start}
 #view-workspace tbody td[data-label]::before{content:none}
 #view-workspace tbody td[data-column=check]{position:absolute;right:16px;top:16px}
 #view-workspace tbody td[data-column=info]{grid-column:1/-1;padding-right:30px}
 #view-workspace tbody td:is([data-column=priority],[data-column=life],[data-column=cost])::before{content:attr(data-label);display:block;color:var(--muted);font-size:12px;margin-bottom:3px}
 #view-workspace tbody td[data-column=hide]{text-align:end}
}
@container (width < 540px){
 #view-workspace .ws-states{width:100%}
 #view-workspace .ws-states button{padding-inline:3px;gap:3px}
 #view-workspace .ws-states .ws-stage-count{padding-inline:4px}
 #view-workspace #workspace-summary{display:none}
 #view-workspace #workspace-compact-summary{display:block}
 #view-workspace #workspace-note{font-size:12px}
 #view-workspace search{gap:10px}
 #view-workspace #workspace-eks-control{font-size:12px;border:0;padding:4px}
 #view-workspace #workspace-eks-count{display:none}
 #view-workspace .ws-fill,#view-workspace .ws-search{flex-basis:100%}
 #view-workspace .ws-all{margin:0;font-size:12px}
 #view-workspace .ws-main input:not([type=checkbox]),#view-workspace select{font-size:16px}
 #view-workspace tbody td:is([data-column=state],[data-column=ownership]){grid-column:1/-1}
 #view-workspace .ws-resource-state .acct{width:auto}
 #view-workspace .ws-switch button,#workspace-notify{font-size:12px;padding:6px}
}
@media(pointer:coarse){
 #view-workspace .ws-grip{width:36px;height:40px}
 #view-workspace .ws-board article :is(.ws-name,.ws-email,.ws-card-toggle,.ws-review,.ws-copy){min-height:40px}
 #view-workspace :is(.ws-copy,.ws-edit-label,.ws-email-edit,.ws-exclude,.ws-facet,.ws-name){min-height:40px}
 #view-workspace :is(.ws-copy,.ws-email-edit,.ws-exclude,.ws-edit-label){min-width:40px}
 #view-workspace [data-column=hide]{width:52px}
 #view-workspace [data-column=priority]{width:170px}
}
`,
};

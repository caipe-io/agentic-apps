import { icon } from "../symbols.mjs";
import { matchTeams, resourceTeams, teamKey, workspaceTeams } from "./workspace.mjs";

function searchField(id, label, placeholder, attrs) {
  return `<div class="field">
    <label for="settings-${id}">${label}</label>
    <div class="settings-search">${icon("search")}
      <input id="settings-${id}" ${attrs} placeholder="${placeholder}" required autocomplete="off" spellcheck="false"
        role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="settings-${id}-options">
    </div>
    <div id="settings-${id}-options" class="settings-options" role="listbox" aria-label="${label} suggestions" hidden></div>
  </div>`;
}

export const settingsView = {
  lib: { matchTeams, resourceTeams, teamKey, workspaceTeams },
  id: "settings",
  label: "Team management",
  markup: `
    <header class="settings-line">
      <div><h1>Team management</h1><p>Choose the mailboxes suggested when assigning resources in this dashboard.</p></div>
      <button class="primary" type="button" id="settings-add" hidden>${icon("group_add")}Add team</button>
    </header>
    <p id="settings-access" class="small muted">Loading team settings…</p>
    <section class="card" aria-labelledby="settings-directory">
      <h2 id="settings-directory">${icon("groups")} Team mailboxes</h2>
      <ul id="settings-list"></ul>
      <p class="small muted">Changes affect suggestions only. Existing AWS tags and Webex recipients stay unchanged.</p>
    </section>
    <section class="card" aria-labelledby="settings-options">
      <h2 id="settings-options">${icon("tune")} Owner email suggestions</h2>
      <label><input id="settings-inventory" type="checkbox" disabled> Include email addresses from resource inventory</label>
      <p class="small muted">Turn this off to suggest only team mailboxes. You can always type another address.</p>
    </section>
    <p id="settings-status" role="status"></p>
    <dialog class="modal" id="settings-dialog" aria-labelledby="settings-title">
      <form id="settings-form">
        <div class="d-head"><h2 id="settings-title"></h2></div>
        <div class="d-body">
          ${searchField("name", "Team", "Search teams or enter a new name", 'maxlength="120"')}
          ${searchField("email", "Default owner email", "Search or type an email address", 'type="email" maxlength="254"')}
          <p id="settings-hint" class="small muted"></p>
          <p id="settings-error" class="notice" role="alert" hidden></p>
        </div>
        <div class="settings-line"><button type="button" id="settings-cancel">Cancel</button>
          <button type="submit" id="settings-save" class="primary">Save team</button></div>
      </form>
    </dialog>`,
  styles: `
#view-settings{max-width:960px;margin-inline:auto}
#view-settings .settings-line,#view-settings li{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
#view-settings h1{font-size:clamp(24px,3vw,32px);margin-bottom:6px}
#view-settings header p,#view-settings li span{color:var(--muted)}
#view-settings .card{padding:20px;margin-block:18px;display:grid;gap:14px}
#view-settings h2{display:flex;align-items:center;gap:8px;font-size:16px}
#view-settings h2 svg,#view-settings #settings-status{color:var(--accent-ink)}
#view-settings ul{list-style:none;margin:0;padding:0}
#view-settings li{border-block-start:1px solid var(--line);padding-block:14px}
#view-settings li div:first-child{display:grid;gap:4px;overflow-wrap:anywhere;min-width:0}
#view-settings li div:last-child{display:flex;gap:6px}
#view-settings #settings-access{margin-top:10px}
/* Keep the first field stationary when suggestions expand the dialog. */
#view-settings #settings-dialog{--start:max(12px,calc((100dvh - 560px)/2));width:min(440px,94vw);margin-block:var(--start) auto;max-height:calc(100dvh - var(--start) - 12px)}
#view-settings #settings-form{display:flex;flex-direction:column;min-height:0}
#view-settings .field{min-width:0}
#view-settings .settings-search{display:flex;align-items:center;position:relative}
#view-settings .settings-search svg{position:absolute;left:11px}
#view-settings .settings-search input{width:100%;min-width:0;padding-inline-start:36px;font-size:14px;min-height:40px}
#view-settings .settings-search:focus-within svg{color:var(--accent-ink)}
#view-settings .settings-options{padding:4px;background:var(--surface);color:var(--text);border:1px solid var(--line-2);border-radius:10px;max-height:clamp(90px,calc(100dvh - 408px),200px);overflow:auto;overscroll-behavior:contain;font-size:14px;font-weight:400}
#view-settings .settings-options [role=option]{display:flex;align-items:center;gap:10px;min-height:40px;padding:8px;border-radius:6px;cursor:pointer;overflow-wrap:anywhere}
#view-settings .settings-options svg{color:var(--muted)}
#view-settings .settings-options [role=option]:hover{background:var(--raised)}
#view-settings .settings-options [aria-selected=true]{background:var(--accent-wash);outline:1px solid var(--accent-ink);outline-offset:-1px}
#view-settings .settings-options [aria-selected=true] svg{color:var(--accent-ink)}
#view-settings .d-body{display:grid;gap:16px}
#view-settings form>.settings-line{padding:16px 20px;border-top:1px solid var(--line)}
#view-settings #settings-hint{overflow-wrap:anywhere}
#view-settings #settings-inventory{margin-inline-end:6px}
`,
  init: function initSettings(ctx) {
    const { h, root, lib } = ctx;
    const el = (id) => root.querySelector("#settings-" + id);
    const dialog = el("dialog"), form = el("form"), add = el("add"), inventory = el("inventory");
    const name = el("name"), email = el("email"), save = el("save");
    let busy = false, snapshot, index, removing;
    // This standalone iframe cannot import the host React SearchablePicker.
    // Keep focus in the editable combobox so new values work without a selection.
    function bindPicker(input, iconName) {
      const list = root.querySelector("#" + input.getAttribute("aria-controls"));
      let options = [], active = -1;
      function close() {
        list.hidden = true;
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
        active = -1;
      }
      function select(value) {
        input.value = value;
        close();
      }
      function show() {
        const matches = lib.matchTeams(options, input.value);
        if (!matches.length || (matches.length === 1 && matches[0].name === input.value)) return close();
        active = -1;
        input.removeAttribute("aria-activedescendant");
        list.replaceChildren(...matches.map(({ name: value }, i) => h("div", {
          id: list.id + "-" + i, role: "option", "aria-selected": "false", onclick: () => select(value),
        }, ctx.symbol(iconName), value)));
        list.hidden = false;
        list.scrollTop = 0;
        const body = list.closest(".d-body");
        const overflow = list.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
        if (overflow > 0) {
          const room = input.getBoundingClientRect().top - body.getBoundingClientRect().top - 6;
          body.scrollTop += Math.min(overflow, Math.max(0, room));
        }
        input.setAttribute("aria-expanded", "true");
      }
      list.onmousedown = (event) => event.preventDefault();
      input.onclick = () => list.hidden ? show() : close();
      input.oninput = show;
      // A pointer click must reach its target before collapsing the list moves it.
      input.onblur = (event) => {
        if (!form.contains(event.relatedTarget)) close();
      };
      dialog.addEventListener("click", (event) => {
        if (!list.hidden && event.target !== input && !list.contains(event.target)) close();
      }, true);
      dialog.addEventListener("close", close);
      input.onkeydown = (event) => {
        if (event.isComposing) return;
        const key = event.key;
        if (key === "Tab") return close();
        if (key === "ArrowDown" || key === "ArrowUp") {
          if (list.hidden) show();
        } else if (list.hidden || !["Escape", "Enter", "Home", "End"].includes(key)) return;
        if (list.hidden || (active < 0 && (key === "Home" || key === "End"))) return;
        event.preventDefault();
        event.stopPropagation();
        if (key === "Escape" || (key === "Enter" && active < 0)) return close();
        if (key === "Enter") return select(list.children[active].textContent);
        const count = list.childElementCount;
        list.children[active]?.setAttribute("aria-selected", "false");
        if (key === "Home") active = 0;
        else if (key === "End") active = count - 1;
        else if (key === "ArrowDown") active = (active + 1) % count;
        else active = active <= 0 ? count - 1 : active - 1;
        const option = list.children[active];
        option.setAttribute("aria-selected", "true");
        input.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({ block: "nearest" });
      };
      return (items) => { options = items; };
    }
    const setTeams = bindPicker(name, "groups");
    const setEmails = bindPicker(email, "mail");

    function edit(i = -1, remove = false) {
      const data = ctx.data();
      if (busy || !data.canManageTeamSettings) return;
      snapshot = { ...data };
      index = i;
      removing = remove;
      const entry = data.teamOwners[i];
      el("title").textContent = remove ? "Remove team mailbox?" : entry ? "Edit team" : "Add team";
      name.value = entry?.team || "";
      email.value = entry?.ownerEmail || "";
      name.disabled = email.disabled = remove;
      const resources = ctx.resources();
      setTeams(lib.workspaceTeams(resources));
      setEmails(ctx.ownerEmails(resources, data.teamOwners).map((name) => ({ name, key: lib.teamKey(name) })));
      el("hint").textContent = remove ? "This removes the default mailbox. Resource tags remain in AWS and may still appear in suggestions."
        : "This mailbox will be suggested for the team. Existing resources stay unchanged.";
      el("error").hidden = true;
      save.textContent = remove ? "Remove mailbox" : "Save team";
      save.className = remove ? "danger" : "primary";
      dialog.showModal();
      (remove ? el("cancel") : name).focus();
    }
    function render() {
      const data = ctx.data();
      if (!data) return;
      const admin = data.canManageTeamSettings;
      add.hidden = !admin;
      add.disabled = busy;
      inventory.checked = data.suggestInventory !== false;
      inventory.disabled = !admin || busy;
      el("access").textContent = data.teamSettingsRevision === null ? "Settings unavailable. Reload to try again."
        : !data.teamSettingsAvailable ? "Team mailboxes are managed by deployment configuration."
        : !admin ? "You have read-only access to team settings." : "";
      const items = (data.teamOwners || []).map(({ team, ownerEmail }, i) => h("li", {},
        h("div", {}, h("strong", { text: team }), h("span", { text: ownerEmail })),
        admin ? h("div", {},
          h("button", { type: "button", text: "Edit", disabled: busy, "aria-label": "Edit " + team, onclick: () => edit(i) }),
          h("button", { type: "button", class: "ghost", text: "Remove", disabled: busy, "aria-label": "Remove " + team, onclick: () => edit(i, true) })) : null));
      el("list").replaceChildren(...(items.length ? items : [h("li", { text: "No team mailboxes configured." })]));
    }
    async function update(data, teamOwners, suggestInventory, message) {
      if (busy) return;
      busy = true;
      el("error").hidden = true;
      el("status").textContent = "Saving…";
      save.disabled = el("cancel").disabled = inventory.disabled = add.disabled = true;
      try {
        await ctx.saveTeamSettings({ revision: data.teamSettingsRevision, teamOwners, suggestInventory });
        if (dialog.open) dialog.close();
        el("status").textContent = message;
      } catch (error) {
        const status = el(dialog.open ? "error" : "status");
        el("status").textContent = "";
        status.textContent = error.message;
        status.hidden = false;
      } finally {
        busy = false;
        save.disabled = el("cancel").disabled = false;
        render();
      }
    }
    add.onclick = () => edit();
    el("cancel").onclick = () => dialog.close();
    dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
    inventory.onchange = () => update(ctx.data(), ctx.data().teamOwners, inventory.checked, "Email suggestions updated.");
    form.onsubmit = (event) => {
      event.preventDefault();
      const entries = [...snapshot.teamOwners];
      const item = { team: name.value.trim(), ownerEmail: email.value.trim() };
      if (removing) entries.splice(index, 1);
      else if (index < 0) entries.push(item);
      else entries[index] = item;
      void update(snapshot, entries, snapshot.suggestInventory, removing ? "Team mailbox removed." : "Team mailbox saved.");
    };
    ctx.onData(render);
    ctx.onShow(render);
  },
};

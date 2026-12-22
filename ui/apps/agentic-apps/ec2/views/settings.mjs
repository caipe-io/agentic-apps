import { icon } from "../symbols.mjs";

export const settingsView = {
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
          <label class="field" for="settings-name">Team<input id="settings-name" required maxlength="120" list="settings-known" autocomplete="off"></label>
          <datalist id="settings-known"></datalist>
          <label class="field" for="settings-email">Default owner email<input type="email" id="settings-email" list="owner-email-options" required maxlength="254" autocomplete="off"></label>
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
#view-settings #settings-dialog{width:min(440px,94vw)}
#view-settings .field input{width:100%;min-width:0}
#view-settings .d-body{display:grid;gap:16px}
#view-settings form>.settings-line{padding:16px 20px;border-top:1px solid var(--line)}
#view-settings #settings-hint{overflow-wrap:anywhere}
#view-settings #settings-inventory{margin-inline-end:6px}
`,
  init: function initSettings(ctx) {
    const { h, root } = ctx;
    const el = (id) => root.querySelector("#settings-" + id);
    const dialog = el("dialog"), form = el("form"), add = el("add"), inventory = el("inventory");
    const name = el("name"), email = el("email"), save = el("save");
    let busy = false, snapshot, index, removing;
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
      const known = new Set();
      for (const row of ctx.resources()) for (const tag of row.tags || []) {
        if (tag.key.toLowerCase() === "team" && tag.value.trim()) known.add(tag.value.trim());
      }
      el("known").replaceChildren(...[...known].sort().map((value) => new Option(value, value)));
      el("hint").textContent = remove ? "This removes the default mailbox. Resource tags remain in AWS and may still appear in suggestions."
        : "Choose an existing team or enter a new name. No resource will be changed.";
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
        : !admin ? "Only dashboard administrators can edit these settings." : "";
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

// Shutdown plan: EC2 instances labeled Non-essential, slated to be stopped by the
// configured stop date. People mark resources Non-essential from Overview; this tab
// lists them, exports the list to share, and stops them in bulk where the caller may.

/** Instances labeled Non-essential, running first, then by monthly cost. */
function shutdownPlan(resources, powerProfiles) {
  const stoppableProfiles = new Set(powerProfiles || []);
  const rows = resources
    .filter((resource) => resource.type === "ec2-instance" && resource.priority === "non-essential" && resource.state !== "terminated")
    .map((resource) => {
      const running = resource.state === "running";
      const stoppable = running && stoppableProfiles.has(resource.profile);
      const plan = !running ? (resource.state === "stopped" ? "stopped" : "transition") : stoppable ? "stop-here" : "owner";
      return { ...resource, running, stoppable, plan, reply: ownerStatus(resource) };
    })
    .sort((a, b) => Number(b.running) - Number(a.running) || (b.monthly || 0) - (a.monthly || 0) || String(a.name || a.resourceId).localeCompare(String(b.name || b.resourceId)));
  const running = rows.filter((row) => row.running);
  const monthlyRunning = running.reduce((sum, row) => sum + (Number.isFinite(row.monthly) ? row.monthly : 0), 0);
  return {
    rows,
    totals: {
      total: rows.length,
      running: running.length,
      stopped: rows.filter((row) => row.plan === "stopped").length,
      stoppable: rows.filter((row) => row.stoppable).length,
      owner: rows.filter((row) => row.plan === "owner").length,
      unpriced: running.filter((row) => !Number.isFinite(row.monthly)).length,
      confirmed: running.filter((row) => row.reply === "confirmed").length,
      awaiting: running.filter((row) => row.reply === "awaiting").length,
      notNotified: running.filter((row) => row.reply === "not-notified").length,
      confirmedStoppable: rows.filter((row) => row.stoppable && row.reply === "confirmed").length,
      monthlyRunning,
      dailyRunning: monthlyRunning / 730 * 24,
    },
  };
}

/** Whole days from today (UTC) to an ISO date; null when there is no date. */
function daysUntil(isoDate, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate || "")) return null;
  const today = new Date(now);
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((Date.parse(isoDate + "T00:00:00Z") - start) / 86_400_000);
}

/** CSV of the plan. Cells that a spreadsheet would run as a formula are prefixed with '. */
function shutdownCsv(rows, accountLabels) {
  const cell = (value) => {
    let text = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  const plan = { "stop-here": "Stop from dashboard", owner: "Owner stops", stopped: "Already stopped", transition: "Changing state" };
  const header = ["Name", "Instance ID", "Account", "Account ID", "Region", "Owner", "Owner email", "Owner reply", "Instance type", "State", "Plan", "Monthly cost (USD)", "Lifecycle"];
  const reply = { confirmed: "OK to stop", awaiting: "Awaiting reply", "not-notified": "Not notified", kept: "Keep online" };
  const lines = rows.map((row) => [
    row.name || "", row.resourceId, (accountLabels && accountLabels[row.profile]) || row.profile || "", row.accountId, row.region, row.owner || "", row.ownerEmail || "", reply[row.reply] || "",
    row.instanceType || "", row.state, plan[row.plan] || row.plan, Number.isFinite(row.monthly) ? row.monthly.toFixed(2) : "", row.lifecycle || "",
  ].map(cell).join(","));
  return [header.join(","), ...lines].join("\r\n") + "\r\n";
}

/** Plain-text list for a chat message, grouped by owner. */
function shutdownText(rows, title, stopDate) {
  const running = rows.filter((row) => row.running);
  const byOwner = new Map();
  for (const row of running) {
    const owner = row.owner || "No owner";
    byOwner.set(owner, [...(byOwner.get(owner) || []), row]);
  }
  const owners = [...byOwner.keys()].sort((a, b) => (a === "No owner") - (b === "No owner") || a.localeCompare(b));
  const lines = [(title || "Shutdown plan") + (stopDate ? " — stopping by " + stopDate : "") + ": " + running.length + " running Non-essential instance" + (running.length === 1 ? "" : "s"), ""];
  for (const owner of owners) {
    lines.push(owner + ":");
    for (const row of byOwner.get(owner)) lines.push("- " + (row.name ? row.name + " (" + row.resourceId + ")" : row.resourceId) + " · " + row.profile + " · " + row.region + (row.instanceType ? " · " + row.instanceType : ""));
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

/** Text from AWS (names, IDs) kept to one plain line so it cannot reshape a chat message or an agent prompt. */
function noticeText(value, max) {
  const text = String(value ?? "").normalize("NFKC").replace(/[^\p{L}\p{N} ._:/()@+-]/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Instance IDs from a reply link (#respond=i-…,i-…; older links use #keep=): valid, unique, at most 25. */
function parseKeepIds(value) {
  const ids = [];
  for (const part of String(value || "").split(",")) {
    const id = part.trim().toLowerCase();
    if (/^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/.test(id) && !ids.includes(id)) ids.push(id);
    if (ids.length === 25) break;
  }
  return ids;
}

/** Dashboard link that opens the owner reply for these instances, optionally preselecting "stop" or "keep". Null without a dashboard URL. */
function replyUrl(dashboardUrl, ids, choice) {
  if (!dashboardUrl || !ids || !ids.length) return null;
  return String(dashboardUrl).replace(/#.*$/, "") + "#view=shutdown&respond=" + ids.join(",") + (choice === "stop" || choice === "keep" ? "&choice=" + choice : "");
}

/**
 * Where an instance stands with its owner: "kept" (kept online, out of the plan), "confirmed" (owner said OK to stop),
 * "awaiting" (notified, no answer yet) or "not-notified".
 */
function ownerStatus(row) {
  const reply = row.ownerReply;
  if (reply?.decision === "keep" && row.priority !== "non-essential") return "kept";
  if (reply?.decision === "stop" && row.priority === "non-essential") return "confirmed";
  return row.notice ? "awaiting" : "not-notified";
}

/** What the signed-in viewer may answer for each linked instance. Only the owner email or an editor may answer. */
function replyChoices(resources, ids, options) {
  const { viewerEmail, canEdit, choice } = options || {};
  const email = String(viewerEmail || "").trim().toLowerCase();
  return ids.map((id) => {
    const row = resources.find((resource) => resource.type === "ec2-instance" && resource.resourceId === id) || null;
    if (!row) return { id, row, status: "missing", note: "Not in the latest scan", decision: null };
    const reply = row.ownerReply;
    if (row.priority !== "non-essential") return { id, row, status: ownerStatus(row) === "kept" ? "kept" : "not-planned", decision: null, note: ownerStatus(row) === "kept" ? "Already kept online" + (reply.by ? " by " + reply.by : "") : "Not in the shutdown plan" };
    if (!canEdit && (!row.ownerEmail || row.ownerEmail !== email)) return { id, row, status: "not-owner", decision: null, note: row.ownerEmail ? "Only its owner, " + row.ownerEmail + ", can answer" : "No owner email on record; ask an editor" };
    const decision = choice === "stop" || choice === "keep" ? choice : reply?.decision === "stop" ? "stop" : null;
    return { id, row, status: "eligible", decision, note: reply?.decision === "stop" ? "You confirmed OK to stop" + (reply.by && reply.by !== email ? " (" + reply.by + ")" : "") : row.state === "running" ? "Running; will be stopped" : "Currently " + row.state };
  });
}

/** Who kept an instance online: its owner, or an editor answering for them. */
function overrideBy(row) {
  const reply = row.ownerReply || {};
  const by = String(reply.by || "").toLowerCase();
  const role = !by ? "unknown" : row.ownerEmail && by === String(row.ownerEmail).toLowerCase() ? "owner" : "editor";
  return { by: reply.by || null, role, at: reply.at || null, reason: reply.reason || "" };
}

/** Instances kept online at their owners' answer and not back in the plan, newest first. */
function keptOnlineRows(resources) {
  return resources.filter((resource) => resource.type === "ec2-instance" && ownerStatus(resource) === "kept")
    .sort((a, b) => String(b.ownerReply.at || "").localeCompare(String(a.ownerReply.at || "")));
}

/**
 * One Webex message per owner email for running Non-essential instances, asking the owner to answer
 * OK to stop or Keep online for each. With onlyAwaiting, instances the owner already confirmed are left out
 * (for reminders). Rows without an owner email are returned in missing so people can add one first.
 */
function ownerNotices(rows, options) {
  const { title, stopDate, resumeDate, dashboardUrl, accountLabels, sender, maxRows = 25, onlyAwaiting = false } = options || {};
  const byEmail = new Map();
  const missing = [];
  const answered = [];
  for (const row of rows) {
    if (!row.running) continue;
    if (onlyAwaiting && ownerStatus(row) === "confirmed") { answered.push(row); continue; }
    if (!row.ownerEmail) { missing.push(row); continue; }
    byEmail.set(row.ownerEmail, [...(byEmail.get(row.ownerEmail) || []), row]);
  }
  const date = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const label = noticeText(title || "Shutdown plan", 60);
  const notices = [...byEmail.keys()].sort().map((email) => {
    const owned = byEmail.get(email);
    const shown = owned.slice(0, maxRows);
    const ids = shown.map((row) => row.resourceId);
    const lines = [
      "**" + label + ": please confirm " + owned.length + " EC2 instance" + (owned.length === 1 ? "" : "s") + " slated to stop" + (stopDate ? " by " + date(stopDate) : "") + "**",
      "",
      "You are listed as the owner of these running instances labeled Non-essential. To cut security alert noise and cost while they are not in use, we plan to stop them" + (stopDate ? " by " + date(stopDate) : "") + ". Disks are kept, and they can be started again" + (resumeDate ? " after " + date(resumeDate) : " later") + ".",
      "",
      dashboardUrl ? "Please answer for each one: **OK to stop**, or **Keep online** if you would like to keep it online during the break." : null,
      dashboardUrl ? "" : null,
      ...shown.map((row) => "- " + (row.name ? noticeText(row.name, 60) + " (" + row.resourceId + ")" : row.resourceId) + " · " + noticeText((accountLabels && accountLabels[row.profile]) || row.profile, 40) + " · " + row.region + (row.instanceType ? " · " + noticeText(row.instanceType, 24) : "") +
        (dashboardUrl ? " · [OK to stop](" + replyUrl(dashboardUrl, [row.resourceId], "stop") + ") · [Keep online](" + replyUrl(dashboardUrl, [row.resourceId], "keep") + ")" : "")),
      owned.length > maxRows ? "- …and " + (owned.length - maxRows) + " more in the dashboard" : null,
      "",
      dashboardUrl
        ? "[" + (shown.length > 1 ? "Review and answer all " + shown.length : "Review in the AWS Resource Dashboard") + "](" + replyUrl(dashboardUrl, ids) + ")" + (sender ? " · Questions? Reply to " + sender : "")
        : "If an instance must stay on, change its priority in the AWS Resource Dashboard" + (sender ? ", or reply to " + sender : "") + ".",
    ].filter((line) => line !== null);
    return { email, owner: owned.find((row) => row.owner)?.owner || null, rows: owned, markdown: lines.join("\n") };
  });
  return { notices, missing, answered };
}

/** Deployment settings for the plan: EC2_SHUTDOWN_TITLE, EC2_SHUTDOWN_STOP_DATE, EC2_SHUTDOWN_RESUME_DATE (YYYY-MM-DD). */
export function ec2ShutdownConfiguration(env) {
  const date = (name) => {
    const value = String(env[name] || "").trim();
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value + "T00:00:00Z"))) throw new Error(name + " must be a date like 2026-12-23.");
    return value;
  };
  const stopDate = date("EC2_SHUTDOWN_STOP_DATE");
  const resumeDate = date("EC2_SHUTDOWN_RESUME_DATE");
  if (stopDate && resumeDate && resumeDate <= stopDate) throw new Error("EC2_SHUTDOWN_RESUME_DATE must be after EC2_SHUTDOWN_STOP_DATE.");
  const title = String(env.EC2_SHUTDOWN_TITLE || "").trim().slice(0, 60) || "Shutdown plan";
  return { title, stopDate, resumeDate };
}

export const shutdownView = {
  id: "shutdown",
  label: "Shutdown plan",
  styles: `
#view-shutdown .sd-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-block-end:14px}
#view-shutdown .sd-head h2{margin:0;font-size:1.25rem}
#view-shutdown .sd-date{font-variant-numeric:tabular-nums}
#view-shutdown .sd-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-block-end:14px}
#view-shutdown .sd-tile{padding:12px 14px}
#view-shutdown .sd-tile b{display:block;font-size:1.5rem;font-variant-numeric:tabular-nums;line-height:1.2}
#view-shutdown .sd-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-block-end:10px}
#view-shutdown .sd-tools input[type=search]{min-inline-size:14rem;flex:1}
#view-shutdown .sd-tools .sd-spacer{flex:1}
#view-shutdown .sd-table{overflow:auto;max-block-size:70vh;border:1px solid var(--line);border-radius:var(--radius)}
#view-shutdown table{border-collapse:collapse;inline-size:100%;font-size:.86rem;min-inline-size:56rem}
#view-shutdown th,#view-shutdown td{padding:8px 10px;border-block-end:1px solid var(--line);text-align:start;vertical-align:middle}
#view-shutdown thead th{position:sticky;inset-block-start:0;background:var(--raised);z-index:1;font-weight:600}
#view-shutdown td.num,#view-shutdown th.num{text-align:end;font-variant-numeric:tabular-nums}
#view-shutdown .sd-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem}
#view-shutdown .sd-link{background:none;border:0;padding:0;color:var(--text);font:inherit;text-align:start;cursor:pointer;text-decoration:underline;text-decoration-color:var(--line-2);text-underline-offset:3px}
#view-shutdown .sd-plan[data-plan=stop-here]{color:var(--text)}
#view-shutdown .sd-plan[data-plan=owner]{color:var(--muted)}
#view-shutdown .sd-plan[data-plan=stopped]{color:var(--muted)}
#view-shutdown .sd-empty{padding:28px;text-align:center}
#view-shutdown .sd-note{margin:0 0 10px}
#view-shutdown dialog{max-inline-size:min(40rem,94vw);border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);color:var(--text);padding:20px}
#view-shutdown dialog::backdrop{background:rgb(0 0 0 / .45)}
#view-shutdown .sd-progress{list-style:none;margin:12px 0;padding:0;max-block-size:16rem;overflow:auto;font-size:.85rem}
#view-shutdown .sd-progress li{display:flex;justify-content:space-between;gap:12px;padding:4px 0;border-block-end:1px solid var(--line)}
#view-shutdown .sd-progress [data-status=failed]{color:var(--crit)}
#view-shutdown .sd-progress [data-status=requested]{color:var(--good)}
#view-shutdown .sd-notices{max-block-size:22rem;overflow:auto;display:grid;gap:8px}
#view-shutdown .sd-notices details{border:1px solid var(--line);border-radius:var(--radius);padding:8px 10px}
#view-shutdown .sd-notices summary{cursor:pointer;font-weight:600}
#view-shutdown .sd-notices pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.8rem;margin:8px 0 0;font-family:inherit}
#view-shutdown .sd-actions{display:flex;justify-content:flex-end;gap:8px;margin-block-start:12px}
#view-shutdown .sd-keep{list-style:none;margin:12px 0;padding:0;display:grid;gap:6px;max-block-size:18rem;overflow:auto}
#view-shutdown .sd-keep li{display:grid;gap:6px;padding:8px 10px;border:1px solid var(--line);border-radius:var(--radius)}
#view-shutdown .sd-keep li[data-disabled]{opacity:.75}
#view-shutdown .sd-keep fieldset{border:0;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px 14px}
#view-shutdown .sd-keep legend{padding:0}
#view-shutdown .sd-keep-all{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
#view-shutdown .sd-reply{white-space:nowrap}
#view-shutdown .sd-reply[data-reply=confirmed]{color:var(--good)}
#view-shutdown .sd-reply[data-reply=awaiting]{color:var(--warn)}
#view-shutdown .sd-reply[data-reply=not-notified]{color:var(--muted)}
#view-shutdown textarea{inline-size:100%;box-sizing:border-box;margin-block:4px 8px;font:inherit;padding:6px 8px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);color:var(--text)}
#view-shutdown .sd-kept{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-block-end:12px;padding:10px 14px}
#view-shutdown .sd-kept p{margin:0}
#view-shutdown .sd-reply[data-reply=kept]{color:var(--accent,var(--good))}
#view-shutdown .sd-role{font-size:.72rem;padding:1px 6px;border:1px solid var(--line);border-radius:999px;margin-inline-start:6px;color:var(--muted)}
#view-shutdown .sd-reason{min-inline-size:18ch;max-inline-size:36ch;overflow-wrap:break-word}
`,
  markup: `
<div class="sd-head">
  <div><h2 id="shutdown-title">Shutdown plan</h2><p class="small muted" id="shutdown-when"></p></div>
  <p class="small muted">Mark resources <b>Non-essential</b> from Overview to add them to this plan.</p>
</div>
<div class="sd-tiles" id="shutdown-tiles" aria-live="polite"></div>
<p class="sd-note small muted" id="shutdown-access"></p>
<div class="card sd-kept" id="shutdown-kept" hidden><p id="shutdown-kept-summary"></p><button type="button" class="ghost" id="shutdown-kept-view">View overrides</button></div>
<div class="sd-tools">
  <label class="small" for="shutdown-filter">Filter</label>
  <input type="search" id="shutdown-filter" placeholder="Name, ID, owner, account">
  <label class="small" for="shutdown-status">Show</label>
  <select id="shutdown-status"><option value="running">Still running</option><option value="confirmed">Owner said OK to stop</option><option value="awaiting">Awaiting owner reply</option><option value="not-notified">Owner not notified</option><option value="all">All Non-essential</option><option value="stopped">Already stopped</option><option value="kept">Owner overrides (kept online)</option></select>
  <span class="sd-spacer"></span>
  <button type="button" class="ghost" id="shutdown-copy">Copy list</button>
  <button type="button" class="ghost" id="shutdown-csv">Download CSV</button>
  <button type="button" class="ghost" id="shutdown-notify" hidden>Notify owners on Webex</button>
  <button type="button" class="ghost" id="shutdown-select-confirmed">Select owner-confirmed</button>
  <button type="button" class="ghost" id="shutdown-select">Select all stoppable</button>
  <button type="button" class="primary" id="shutdown-stop" disabled>Stop selected</button>
</div>
<div class="sd-table" id="shutdown-table"></div>
<dialog id="shutdown-dialog" aria-labelledby="shutdown-dialog-title">
  <h3 id="shutdown-dialog-title">Stop instances</h3>
  <p id="shutdown-dialog-summary"></p>
  <label for="shutdown-confirm" id="shutdown-confirm-label"></label>
  <input id="shutdown-confirm" autocomplete="off" inputmode="numeric">
  <ul class="sd-progress" id="shutdown-progress" aria-live="polite"></ul>
  <div class="sd-actions"><button type="button" class="ghost" id="shutdown-cancel">Cancel</button><button type="button" class="primary" id="shutdown-go" disabled>Stop</button></div>
</dialog>
<dialog id="shutdown-notify-dialog" aria-labelledby="shutdown-notify-title">
  <h3 id="shutdown-notify-title">Notify owners on Webex</h3>
  <p id="shutdown-notify-summary"></p>
  <label class="small"><input type="checkbox" id="shutdown-notify-awaiting" checked> Leave out instances whose owner already said OK to stop</label>
  <p class="small muted" id="shutdown-notify-missing" hidden></p>
  <div class="sd-notices" id="shutdown-notify-list"></div>
  <ul class="sd-progress" id="shutdown-notify-progress" aria-live="polite"></ul>
  <div class="sd-actions"><button type="button" class="ghost" id="shutdown-notify-cancel">Cancel</button><button type="button" class="primary" id="shutdown-notify-go">Send</button></div>
</dialog>
<dialog id="shutdown-keep-dialog" aria-labelledby="shutdown-keep-title">
  <h3 id="shutdown-keep-title">Can we stop these over the break?</h3>
  <p id="shutdown-keep-summary"></p>
  <div class="sd-keep-all" id="shutdown-keep-all"><span class="small muted">Set all:</span> <button type="button" class="ghost" id="shutdown-keep-all-stop">OK to stop</button> <button type="button" class="ghost" id="shutdown-keep-all-keep">Keep online</button></div>
  <ul class="sd-keep" id="shutdown-keep-list"></ul>
  <div id="shutdown-keep-form">
    <label class="small" for="shutdown-keep-reason">Why must the ones you keep stay on? (optional, shared with the shutdown team)</label>
    <textarea id="shutdown-keep-reason" rows="2" maxlength="200"></textarea>
  </div>
  <p class="small muted" id="shutdown-keep-note" hidden></p>
  <ul class="sd-progress" id="shutdown-keep-progress" aria-live="polite"></ul>
  <div class="sd-actions"><button type="button" class="ghost" id="shutdown-keep-cancel">Cancel</button><button type="button" class="primary" id="shutdown-keep-go">Save answers</button></div>
</dialog>`,
  lib: { shutdownPlan, daysUntil, shutdownCsv, shutdownText, noticeText, parseKeepIds, replyUrl, ownerStatus, replyChoices, keptOnlineRows, overrideBy, ownerNotices },
  init: function initShutdownView(ctx) {
    const { h, lib, money } = ctx;
    const config = ctx.boot.configuration;
    const shutdown = config.shutdown || {};
    const accountLabels = Object.fromEntries(config.accounts.map((account) => [account.profile, account.label || account.profile]));
    const $ = (id) => ctx.root.querySelector("#" + id);
    const selected = new Set();
    let plan = { rows: [], totals: {} };
    let kept = [];
    let running = false;
    let notifying = false;
    const PLAN_TEXT = { "stop-here": "Stop from dashboard", owner: "Owner stops", stopped: "Already stopped", transition: "Changing state" };

    $("shutdown-title").textContent = shutdown.title || "Shutdown plan";
    const formatDate = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
    function renderWhen() {
      const days = lib.daysUntil(shutdown.stopDate, Date.now());
      const parts = [];
      if (days !== null) parts.push("Stop by " + formatDate(shutdown.stopDate) + (days > 1 ? " · in " + days + " days" : days === 1 ? " · tomorrow" : days === 0 ? " · today" : " · " + -days + " days ago"));
      else parts.push("No stop date is set for this deployment.");
      if (shutdown.resumeDate) parts.push("Resume after " + formatDate(shutdown.resumeDate));
      $("shutdown-when").textContent = parts.join(" · ");
    }

    function tile(label, value, sub) {
      return h("div", { class: "card sd-tile" }, h("span", { class: "small muted", text: label }), h("b", { text: String(value) }), sub ? h("span", { class: "small muted", text: sub }) : null);
    }
    function renderTiles() {
      const t = plan.totals;
      $("shutdown-tiles").replaceChildren(
        tile("Non-essential", t.total || 0, (t.stopped || 0) + " already stopped"),
        tile("Still running", t.running || 0, t.unpriced ? t.unpriced + " without a price" : ""),
        tile("Stoppable here", t.stoppable || 0, "non-production accounts"),
        tile("Owner said OK to stop", t.confirmed || 0, (t.awaiting || 0) + " awaiting · " + (t.notNotified || 0) + " not notified"),
        tile("Owner stops", t.owner || 0, "accounts without dashboard stop"),
        tile("Running cost", money(t.dailyRunning || 0) + "/day", money(t.monthlyRunning || 0) + "/month"),
      );
    }
    function renderAccess() {
      let text = "";
      if (!config.powerProfiles?.length) text = "Stopping from the dashboard is not available in this environment. Share the list so owners can stop their resources.";
      else if (!ctx.canManagePower()) text = "Your access does not include stopping instances. Share the list, or ask a member of the editor team to stop them.";
      else text = "You can stop instances in: " + config.powerProfiles.map((profile) => accountLabels[profile] || profile).join(", ") + ". Instances in other accounts are left for their owners.";
      $("shutdown-access").textContent = text;
    }

    const matchesText = (row, text) => !text || [row.name, row.resourceId, row.owner, row.ownerEmail, row.profile, accountLabels[row.profile], row.accountId, row.region, row.instanceType, row.ownerReply?.by, row.ownerReply?.reason]
      .some((value) => String(value || "").toLowerCase().includes(text));
    function visibleRows() {
      const status = $("shutdown-status").value;
      const text = $("shutdown-filter").value.trim().toLowerCase();
      if (status === "kept") return kept.filter((row) => matchesText(row, text));
      return plan.rows.filter((row) => (status === "all" || (status === "running" ? row.running : status === "stopped" ? row.plan === "stopped" : row.running && row.reply === status)) && matchesText(row, text));
    }

    // Owner overrides: instances taken out of the plan with Keep online, with who answered, when and why.
    function renderKeptTable(rows) {
      const head = h("thead", {}, h("tr", {}, ...["Instance", "Owner", "Decision", "Answered by", "Reason", "Account", "Region", "Type", "State"].map((label) => h("th", { scope: "col", text: label }))));
      const body = h("tbody", {}, ...rows.map((row) => {
        const override = lib.overrideBy(row);
        return h("tr", {},
          h("th", { scope: "row" }, h("button", { type: "button", class: "sd-link", text: row.name || row.resourceId, onclick: () => ctx.openResource(row.key) }), row.name ? h("div", { class: "sd-id muted", text: row.resourceId }) : null),
          h("td", {}, row.owner || row.ownerEmail ? h("span", { text: row.owner || row.ownerEmail }) : h("span", { class: "muted", text: "—" }),
            row.ownerEmail && row.ownerEmail !== row.owner ? h("div", { class: "sd-id muted", text: row.ownerEmail }) : null),
          h("td", {}, h("span", { class: "sd-reply", "data-reply": "kept", text: "Kept online" + (override.at ? " · " + fmtShort(override.at) : "") })),
          h("td", {}, h("span", { text: override.by || "Unknown" }), override.role !== "unknown" ? h("span", { class: "sd-role", text: override.role === "owner" ? "Owner" : "Editor" }) : null),
          h("td", { class: "sd-reason" }, override.reason ? h("span", { text: "“" + override.reason + "”" }) : h("span", { class: "muted", text: "No reason given" })),
          h("td", { text: accountLabels[row.profile] || row.profile }),
          h("td", { text: row.region }),
          h("td", { text: row.instanceType || "—" }),
          h("td", {}, h("span", { class: "badge", text: row.state })));
      }));
      $("shutdown-table").replaceChildren(h("table", { "aria-label": "Owner overrides: " + rows.length + " instance" + (rows.length === 1 ? "" : "s") + " kept online" }, head, body));
    }

    function renderTable() {
      const rows = visibleRows();
      const canStop = ctx.canManagePower();
      const keptView = $("shutdown-status").value === "kept";
      for (const key of [...selected]) if (!plan.rows.some((row) => row.key === key && row.stoppable)) selected.delete(key);
      if (!rows.length) {
        const empty = keptView ? (kept.length ? "No overrides match this filter." : "No owner has kept an instance online yet.") : plan.rows.length ? "No instances match these filters." : "No instances are labeled Non-essential yet.";
        $("shutdown-table").replaceChildren(h("p", { class: "sd-empty muted", text: empty }));
      } else if (keptView) {
        renderKeptTable(rows);
      } else {
        const head = h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, h("span", { class: "sr-only", text: "Select" })),
          ...["Instance", "Owner", "Owner reply", "Account", "Region", "Type", "State", "Plan"].map((label) => h("th", { scope: "col", text: label })),
          h("th", { scope: "col", class: "num", text: "Monthly" })));
        const body = h("tbody", {}, ...rows.map((row) => {
          const box = h("input", { type: "checkbox", "aria-label": "Select " + (row.name || row.resourceId), disabled: !(canStop && row.stoppable) || running });
          box.checked = selected.has(row.key);
          box.addEventListener("change", () => { if (box.checked) selected.add(row.key); else selected.delete(row.key); renderButtons(); });
          return h("tr", {},
            h("td", {}, box),
            h("th", { scope: "row" }, h("button", { type: "button", class: "sd-link", text: row.name || row.resourceId, onclick: () => ctx.openResource(row.key) }), row.name ? h("div", { class: "sd-id muted", text: row.resourceId }) : null),
            h("td", {}, row.owner || row.ownerEmail ? h("span", { text: row.owner || row.ownerEmail }) : h("span", { class: "muted", text: "—" }),
              row.ownerEmail && row.ownerEmail !== row.owner ? h("div", { class: "sd-id muted", text: row.ownerEmail }) : null),
            h("td", {}, replyCell(row)),
            h("td", { text: accountLabels[row.profile] || row.profile }),
            h("td", { text: row.region }),
            h("td", { text: row.instanceType || "—" }),
            h("td", {}, h("span", { class: "badge", text: row.state })),
            h("td", {}, h("span", { class: "sd-plan", "data-plan": row.plan, text: PLAN_TEXT[row.plan] })),
            h("td", { class: "num", text: row.running ? money(row.monthly) : "—" }));
        }));
        const label = (shutdown.title || "Shutdown plan") + ": " + rows.length + " instance" + (rows.length === 1 ? "" : "s");
        $("shutdown-table").replaceChildren(h("table", { "aria-label": label }, head, body));
      }
      renderButtons();
    }
    const fmtShort = (iso) => iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
    function replyCell(row) {
      const reply = row.ownerReply;
      const text = row.reply === "confirmed" ? "OK to stop · " + fmtShort(reply.at) : row.reply === "awaiting" ? "Awaiting · notified " + fmtShort(row.notice.at) : "Not notified";
      const title = row.reply === "confirmed" ? "Confirmed by " + (reply.by || "owner") + (reply.reason ? ": " + reply.reason : "") : row.reply === "awaiting" ? "Webex notice sent by " + (row.notice.by || "an editor") : "No Webex notice sent from the dashboard yet";
      return h("span", { class: "sd-reply", "data-reply": row.reply, title, text });
    }
    function renderButtons() {
      const canStop = ctx.canManagePower() && !running;
      const keptView = $("shutdown-status").value === "kept";
      $("shutdown-stop").disabled = !canStop || !selected.size;
      $("shutdown-stop").textContent = selected.size ? "Stop selected (" + selected.size + ")" : "Stop selected";
      $("shutdown-select").disabled = !canStop || !plan.totals.stoppable;
      $("shutdown-select-confirmed").disabled = !canStop || !plan.totals.confirmedStoppable;
      // Plan actions do not apply to the overrides view, which lists instances already out of the plan.
      $("shutdown-select-confirmed").hidden = keptView || !config.powerProfiles?.length;
      $("shutdown-select").hidden = keptView || !config.powerProfiles?.length;
      $("shutdown-stop").hidden = keptView || !config.powerProfiles?.length;
      const notify = config.notifications || {};
      $("shutdown-notify").hidden = keptView || !notify.webexBot || !ctx.canNotifyOwners?.();
      $("shutdown-notify").disabled = notifying || !plan.totals.running;
    }

    function renderKept() {
      $("shutdown-kept").hidden = !kept.length;
      const byOwner = kept.filter((row) => lib.overrideBy(row).role === "owner").length;
      const byEditor = kept.length - byOwner;
      $("shutdown-kept-summary").textContent = kept.length + " instance" + (kept.length === 1 ? " was" : "s were") + " kept online for the break" +
        (!byEditor ? " by " + (kept.length === 1 ? "its owner" : "their owners")
          : !byOwner ? " by " + (kept.length === 1 ? "an editor" : "editors")
          : " (" + byOwner + " by " + (byOwner === 1 ? "its owner" : "their owners") + ", " + byEditor + " by " + (byEditor === 1 ? "an editor" : "editors") + ")") + ".";
      $("shutdown-kept-view").textContent = $("shutdown-status").value === "kept" ? "Back to the plan" : "View overrides";
    }

    function update(resources) {
      plan = lib.shutdownPlan(resources, config.powerProfiles);
      kept = lib.keptOnlineRows(resources);
      renderWhen(); renderTiles(); renderAccess(); renderKept(); renderTable();
    }

    $("shutdown-filter").addEventListener("input", () => { renderTable(); ctx.queryChanged?.(); });
    $("shutdown-status").addEventListener("change", () => { renderKept(); renderTable(); ctx.queryChanged?.(); });
    $("shutdown-kept-view").addEventListener("click", () => { $("shutdown-status").value = $("shutdown-status").value === "kept" ? "running" : "kept"; renderKept(); renderTable(); ctx.queryChanged?.(); });
    ctx.bindQuery?.({ q: "shutdown-filter", show: "shutdown-status" }, () => { renderKept(); renderTable(); });
    $("shutdown-select").addEventListener("click", () => { for (const row of plan.rows) if (row.stoppable) selected.add(row.key); renderTable(); });
    $("shutdown-select-confirmed").addEventListener("click", () => { selected.clear(); for (const row of plan.rows) if (row.stoppable && row.reply === "confirmed") selected.add(row.key); renderTable(); });
    $("shutdown-csv").addEventListener("click", () => {
      const blob = new Blob([lib.shutdownCsv(plan.rows, accountLabels)], { type: "text/csv;charset=utf-8" });
      const link = h("a", { href: URL.createObjectURL(blob), download: "non-essential-instances-" + new Date().toISOString().slice(0, 10) + ".csv" });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    $("shutdown-copy").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(lib.shutdownText(plan.rows, shutdown.title, shutdown.stopDate)); ctx.toast("Copied " + plan.totals.running + " running instances, grouped by owner."); }
      catch { ctx.toast("Copy failed. Use Download CSV instead."); }
    });

    // Bulk stop: one confirmation for the batch, then the same prepare and confirm
    // requests as a single Stop, one instance at a time, so every stop is audited.
    const dialog = $("shutdown-dialog");
    let batch = [];
    let cancelled = false;
    $("shutdown-stop").addEventListener("click", () => {
      batch = plan.rows.filter((row) => selected.has(row.key) && row.stoppable);
      if (!batch.length) return;
      const accounts = [...new Set(batch.map((row) => accountLabels[row.profile] || row.profile))];
      $("shutdown-dialog-summary").textContent = "Stop " + batch.length + " running instance" + (batch.length === 1 ? "" : "s") + " in " + accounts.join(", ") + ". Their disks are kept and they can be started again later. About " + money(batch.reduce((sum, row) => sum + (Number.isFinite(row.monthly) ? row.monthly : 0), 0) / 730 * 24) + " a day stops accruing." +
        (() => { const unconfirmed = batch.filter((row) => row.reply !== "confirmed").length; return unconfirmed ? " " + unconfirmed + " of them " + (unconfirmed === 1 ? "has" : "have") + " no OK to stop from the owner." : " Every owner said OK to stop."; })();
      $("shutdown-confirm-label").textContent = "Type " + batch.length + " to confirm";
      $("shutdown-confirm").value = "";
      $("shutdown-confirm").hidden = false; $("shutdown-confirm-label").hidden = false;
      $("shutdown-progress").replaceChildren();
      $("shutdown-go").disabled = true; $("shutdown-go").hidden = false;
      $("shutdown-cancel").textContent = "Cancel";
      dialog.showModal();
      $("shutdown-confirm").focus();
    });
    $("shutdown-confirm").addEventListener("input", () => { $("shutdown-go").disabled = $("shutdown-confirm").value.trim() !== String(batch.length); });
    $("shutdown-cancel").addEventListener("click", () => { if (!running) dialog.close(); else cancelled = true; });
    dialog.addEventListener("cancel", (event) => { if (running) event.preventDefault(); });
    $("shutdown-go").addEventListener("click", async () => {
      running = true; cancelled = false;
      $("shutdown-go").hidden = true; $("shutdown-confirm").hidden = true; $("shutdown-confirm-label").hidden = true;
      $("shutdown-cancel").textContent = "Stop after current";
      renderButtons();
      const items = new Map(batch.map((row) => {
        const status = h("span", { "data-status": "queued", text: "Queued" });
        $("shutdown-progress").append(h("li", {}, h("span", { text: row.name ? row.name + " (" + row.resourceId + ")" : row.resourceId }), status));
        return [row.key, status];
      }));
      const set = (row, status, text) => { const node = items.get(row.key); node.dataset.status = status; node.textContent = text; };
      let requested = 0; let failed = 0;
      const sent = [];
      ctx.activity("Shutdown", "Stopping " + batch.length + " Non-essential instances");
      for (const row of batch) {
        if (cancelled) { set(row, "skipped", "Not sent"); continue; }
        set(row, "working", "Sending…");
        try {
          const target = { profile: row.profile, accountId: row.accountId, region: row.region, instanceId: row.resourceId };
          const approval = (await ctx.postJson("/api/power-request", { kind: "prepare", action: "stop", ...target })).data;
          await ctx.postJson("/api/power-request", { kind: "confirm", requestId: approval.requestId, confirmation: row.resourceId });
          requested += 1; selected.delete(row.key); sent.push({ row, target });
          set(row, "requested", "Stop requested");
        } catch (error) {
          failed += 1;
          set(row, "failed", error instanceof Error ? error.message : "Failed");
        }
      }
      running = false;
      $("shutdown-cancel").textContent = "Close";
      const summary = requested + " stop" + (requested === 1 ? "" : "s") + " requested" + (failed ? ", " + failed + " failed" : "");
      ctx.activity("Shutdown", summary);
      ctx.toast(summary + ". Checking live states…");
      renderTable();
      // Read each instance's live state so the plan and Overview show it without a full rescan.
      if (sent.length) await new Promise((resolve) => setTimeout(resolve, 8000));
      for (const { row, target } of sent) {
        try {
          const live = (await ctx.postJson("/api/power-request", { kind: "status", ...target })).data;
          set(row, live.state === "stopped" ? "requested" : "working", live.state === "stopped" ? "Stopped" : "Now " + live.state);
        } catch { /* The next scan shows the state. */ }
      }
      ctx.refresh?.();
    });

    // Owner notices: the dashboard shows every message first, then asks the server to send each one
    // as the Webex bot. The server writes the same message from its own data and records the notice.
    const notifyDialog = $("shutdown-notify-dialog");
    let notices = [];
    let notifyCancelled = false;
    function buildNotices() {
      const viewer = ctx.data()?.viewer || {};
      const result = lib.ownerNotices(plan.rows, { title: shutdown.title, stopDate: shutdown.stopDate, resumeDate: shutdown.resumeDate, dashboardUrl: config.notifications?.dashboardUrl, accountLabels, sender: viewer.email || null, onlyAwaiting: $("shutdown-notify-awaiting").checked });
      notices = result.notices;
      const instances = notices.reduce((sum, notice) => sum + notice.rows.length, 0);
      $("shutdown-notify-summary").textContent = notices.length
        ? "Send " + notices.length + " Webex direct message" + (notices.length === 1 ? "" : "s") + " covering " + instances + " running instance" + (instances === 1 ? "" : "s") + ". The Webex bot sends them; review each message below."
        : result.answered.length ? "Every owner with an email has already said OK to stop. Clear the box above to send the message again anyway."
        : "No running Non-essential instance has an owner email yet. Add owner emails from Overview first.";
      $("shutdown-notify-missing").hidden = !result.missing.length;
      $("shutdown-notify-missing").textContent = result.missing.length ? result.missing.length + " running instance" + (result.missing.length === 1 ? " has" : "s have") + " no owner email and will not be notified. Search Overview for “no owner email” to add them." : "";
      $("shutdown-notify-list").replaceChildren(...notices.map((notice, index) => h("details", { open: index === 0 || null },
        h("summary", { text: notice.email + " · " + notice.rows.length + " instance" + (notice.rows.length === 1 ? "" : "s") }), h("pre", { text: notice.markdown }))));
      $("shutdown-notify-list").hidden = false;
      $("shutdown-notify-progress").replaceChildren();
      $("shutdown-notify-go").hidden = !notices.length; $("shutdown-notify-go").disabled = false;
      $("shutdown-notify-go").textContent = "Send " + notices.length + " message" + (notices.length === 1 ? "" : "s");
      $("shutdown-notify-cancel").textContent = "Cancel";
    }
    $("shutdown-notify").addEventListener("click", () => { $("shutdown-notify-awaiting").disabled = false; buildNotices(); notifyDialog.showModal(); });
    $("shutdown-notify-awaiting").addEventListener("change", () => { if (!notifying) buildNotices(); });
    $("shutdown-notify-cancel").addEventListener("click", () => { if (!notifying) notifyDialog.close(); else notifyCancelled = true; });
    notifyDialog.addEventListener("cancel", (event) => { if (notifying) event.preventDefault(); });
    $("shutdown-notify-go").addEventListener("click", async () => {
      notifying = true; notifyCancelled = false;
      $("shutdown-notify-awaiting").disabled = true;
      $("shutdown-notify-go").hidden = true; $("shutdown-notify-list").hidden = true;
      $("shutdown-notify-cancel").textContent = "Stop after current";
      renderButtons();
      const status = new Map(notices.map((notice) => {
        const node = h("span", { "data-status": "queued", text: "Queued" });
        $("shutdown-notify-progress").append(h("li", {}, h("span", { text: notice.email + " · " + notice.rows.length }), node));
        return [notice.email, node];
      }));
      const set = (notice, value, text) => { const node = status.get(notice.email); node.dataset.status = value; node.textContent = text; };
      let sent = 0; let failed = 0;
      ctx.activity("Webex", "notifying " + notices.length + " owner(s) about the " + (shutdown.title || "shutdown plan") + ".");
      for (const notice of notices) {
        if (notifyCancelled) { set(notice, "skipped", "Not sent"); continue; }
        set(notice, "working", "Sending…");
        try {
          const items = notice.rows.map((row) => ({ profile: row.profile, region: row.region, accountId: row.accountId, resourceId: row.resourceId }));
          const result = await ctx.postJson("/api/workload-priority", { kind: "owner-notice", email: notice.email, items });
          const results = result.data?.results || [];
          // Plan rows are copies; update the shared resources so every tab sees the notice.
          const byKey = new Map(ctx.resources().map((resource) => [resource.key, resource]));
          for (const item of results) { const resource = byKey.get(item.accountId + ":" + item.region + ":" + item.resourceId); if (resource && item.notice) resource.notice = item.notice; }
          const left = results.filter((item) => item.error && !item.notice).length;
          sent += 1; set(notice, "requested", left ? "Sent; " + left + " instance" + (left === 1 ? "" : "s") + " left out" : "Sent");
        } catch (error) {
          failed += 1;
          set(notice, "failed", lib.noticeText(error instanceof Error ? error.message : error, 160) || "Failed");
        }
      }
      notifying = false;
      $("shutdown-notify-cancel").textContent = "Close";
      const summary = sent + " Webex message" + (sent === 1 ? "" : "s") + " sent" + (failed ? ", " + failed + " failed" : "");
      ctx.activity("Webex", summary + ".");
      ctx.toast(summary + ".");
      update(ctx.resources());
    });

    // Owner reply: notice links open here (#view=shutdown&respond=i-…[&choice=stop|keep]; older links use keep=).
    // The owner answers OK to stop or Keep online per instance; the server checks the signed-in email against each owner email.
    const keepDialog = $("shutdown-keep-dialog");
    const linkRequest = (params) => {
      const respond = params?.get("respond");
      const legacy = params?.get("keep");
      return { ids: lib.parseKeepIds(respond || legacy), choice: respond ? params.get("choice") : legacy ? "keep" : null };
    };
    let pendingKeep = linkRequest(ctx.link?.());
    let keepChoices = [];
    const keepInputs = new Map();
    let keeping = false;
    const decisionOf = (id) => [...(keepInputs.get(id) || [])].find((input) => input.checked)?.value || null;
    function renderKeepGo() {
      const answered = keepChoices.filter((choice) => decisionOf(choice.id)).length;
      $("shutdown-keep-go").disabled = keeping || !answered || !ctx.canKeepOnline?.();
      $("shutdown-keep-go").textContent = answered ? "Save " + answered + " answer" + (answered === 1 ? "" : "s") : "Save answers";
      $("shutdown-keep-form").hidden = !keepChoices.some((choice) => decisionOf(choice.id) === "keep") || keeping;
    }
    function openKeep() {
      if (!pendingKeep.ids.length || !ctx.data() || keeping) return;
      const { ids, choice } = pendingKeep;
      pendingKeep = { ids: [], choice: null };
      const viewer = ctx.data().viewer || {};
      const writable = Boolean(ctx.canKeepOnline?.());
      keepChoices = lib.replyChoices(ctx.resources(), ids, { viewerEmail: viewer.email, canEdit: ctx.canEditLabels(), choice });
      keepInputs.clear();
      const eligible = keepChoices.filter((item) => item.status === "eligible");
      $("shutdown-keep-list").replaceChildren(...keepChoices.map((item, index) => {
        const row = item.row;
        const name = row?.name || item.id;
        const radios = item.status === "eligible" ? ["stop", "keep"].map((value) => {
          const input = h("input", { type: "radio", name: "shutdown-keep-" + index, value, disabled: !writable });
          input.checked = item.decision === value;
          input.addEventListener("change", renderKeepGo);
          return input;
        }) : [];
        keepInputs.set(item.id, radios);
        return h("li", { "data-disabled": item.status === "eligible" ? null : "" },
          h("span", {}, h("b", { text: name }), row?.name ? h("span", { class: "sd-id muted", text: " " + item.id }) : null),
          h("span", { class: "small muted", text: (row ? [accountLabels[row.profile] || row.profile, row.region, row.instanceType].filter(Boolean).join(" · ") + " · " : "") + item.note }),
          radios.length ? h("fieldset", {}, h("legend", { class: "sr-only", text: "Answer for " + name }),
            h("label", { class: "small" }, radios[0], " OK to stop"), h("label", { class: "small" }, radios[1], " Keep online")) : null);
      }));
      const when = shutdown.stopDate ? " by " + formatDate(shutdown.stopDate) : "";
      $("shutdown-keep-summary").textContent = eligible.length
        ? (eligible.length === 1 ? "This instance is" : "These " + eligible.length + " instances are") + " labeled Non-essential and planned to stop" + when + ". Answer for each: OK to stop, or Keep online if it must stay on (it then comes off the shutdown list and is labeled Essential)."
        : "Nothing here can be answered from your sign-in" + (viewer.email ? " (" + viewer.email + ")" : "") + ".";
      let note = "";
      if (!writable) note = "Answers are not saved in this environment. Use the link from your Webex notice, or reply to the sender.";
      else if (!viewer.email && !ctx.canEditLabels()) note = "Your Grid sign-in has no email address, so ownership cannot be checked. Reply to the sender instead.";
      $("shutdown-keep-note").textContent = note;
      $("shutdown-keep-note").hidden = !note;
      $("shutdown-keep-all").hidden = eligible.length < 2 || !writable;
      $("shutdown-keep-reason").value = "";
      $("shutdown-keep-progress").replaceChildren();
      $("shutdown-keep-go").hidden = !eligible.length;
      $("shutdown-keep-cancel").textContent = eligible.length ? "Cancel" : "Close";
      renderKeepGo();
      if (!keepDialog.open) keepDialog.showModal();
    }
    const setAll = (value) => { for (const inputs of keepInputs.values()) for (const input of inputs) if (input.value === value && !input.disabled) input.checked = true; renderKeepGo(); };
    $("shutdown-keep-all-stop").addEventListener("click", () => setAll("stop"));
    $("shutdown-keep-all-keep").addEventListener("click", () => setAll("keep"));
    $("shutdown-keep-cancel").addEventListener("click", () => { if (!keeping) keepDialog.close(); });
    keepDialog.addEventListener("cancel", (event) => { if (keeping) event.preventDefault(); });
    $("shutdown-keep-go").addEventListener("click", async () => {
      const chosen = keepChoices.filter((item) => item.status === "eligible" && decisionOf(item.id)).map((item) => ({ ...item, decision: decisionOf(item.id) }));
      if (!chosen.length) return;
      keeping = true;
      for (const inputs of keepInputs.values()) for (const input of inputs) input.disabled = true;
      $("shutdown-keep-all").hidden = true;
      renderKeepGo();
      const status = new Map(chosen.map((item) => {
        const node = h("span", { "data-status": "working", text: "Saving…" });
        $("shutdown-keep-progress").append(h("li", {}, h("span", { text: (item.row.name ? item.row.name + " (" + item.id + ")" : item.id) + " · " + (item.decision === "stop" ? "OK to stop" : "Keep online") }), node));
        return [item.id, node];
      }));
      const set = (id, value, text) => { const node = status.get(id); if (node) { node.dataset.status = value; node.textContent = text; } };
      let stops = 0; let keeps = 0;
      try {
        const response = await ctx.postJson("/api/workload-priority", {
          kind: "owner-reply", reason: $("shutdown-keep-reason").value.trim() || null,
          items: chosen.map(({ row, decision }) => ({ profile: row.profile, region: row.region, accountId: row.accountId, resourceId: row.resourceId, decision })),
        });
        for (const result of response.data?.results || []) {
          const item = chosen.find((candidate) => candidate.id === result.resourceId);
          if (!item) continue;
          if (result.error) { set(item.id, "failed", result.error); continue; }
          if (result.unchanged) { set(item.id, "requested", "Already off the shutdown list"); continue; }
          item.row.ownerReply = result.ownerReply || null;
          if (result.decision === "keep") { Object.assign(item.row, { priority: result.priority?.value || "essential", priorityRevision: result.priority?.revision || null }); keeps += 1; set(item.id, "requested", "Kept online"); }
          else { stops += 1; set(item.id, "requested", "Saved"); }
        }
      } catch (error) {
        for (const item of chosen) set(item.id, "failed", error instanceof Error ? error.message : "Failed");
      }
      keeping = false;
      renderKeepGo();
      $("shutdown-keep-go").hidden = true;
      $("shutdown-keep-cancel").textContent = "Close";
      if (stops || keeps) {
        const who = ctx.data()?.viewer?.email || "the owner";
        const parts = [stops ? stops + " OK to stop" : "", keeps ? keeps + " kept online" : ""].filter(Boolean).join(", ");
        ctx.activity("Shutdown", parts + " — answered by " + who + ".");
        ctx.toast("Thanks — saved " + parts + ".");
        update(ctx.resources());
        ctx.refresh?.();
      }
    });
    ctx.onLink?.((params) => { pendingKeep = linkRequest(params); openKeep(); });

    ctx.onData((raw, resources) => { update(resources); openKeep(); });
    // Labels saved on Overview change resources in place, so rebuild the plan whenever the tab opens.
    ctx.onShow(() => { if (ctx.resources().length) update(ctx.resources()); else renderWhen(); });
    if (ctx.resources().length) { update(ctx.resources()); openKeep(); }
    else { renderWhen(); renderTiles(); renderAccess(); renderTable(); }
  },
};

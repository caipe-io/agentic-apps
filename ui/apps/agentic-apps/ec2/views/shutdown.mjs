// Shutdown plan: EC2 instances labeled Non-essential, slated to be stopped by the
// configured stop date. Priority edits never invoke the power or notice routes.

/** Quick tagging is deliberately narrower than editing a resource's full details. */
function shutdownEligibility(row, writable) {
  if (row.priority === "non-essential") return "In plan";
  if (row.ownerReply?.decision === "keep") return "Keep online requested";
  if (row.priority === "critical") return "Critical · review details";
  if (row.state !== "running") return "Not running";
  if (!writable) return "Read-only";
  return null;
}

function shutdownCandidates(resources, query, scope, viewerEmail, accountLabels) {
  const text = query.trim().toLowerCase();
  const email = viewerEmail?.trim().toLowerCase();
  if (!text && scope === "all") return [];
  return resources.filter((row) => {
    if (row.type !== "ec2-instance" || row.state === "terminated") return false;
    if (scope === "mine" && (!email || row.ownerEmail?.toLowerCase() !== email)) return false;
    if (scope === "unclassified" && (row.priority || row.state !== "running" || row.ownerReply?.decision === "keep")) return false;
    return !text || [row.name, row.resourceId, row.owner, row.ownerEmail, row.profile, accountLabels[row.profile], row.accountId, row.region, row.instanceType]
      .some((value) => String(value || "").toLowerCase().includes(text));
  }).sort((a, b) => Number(Boolean(shutdownEligibility(a, true))) - Number(Boolean(shutdownEligibility(b, true))) ||
    Number(Boolean(a.priority)) - Number(Boolean(b.priority)) || (a.name || a.resourceId).localeCompare(b.name || b.resourceId));
}

/** Undo must use the revision just written, even after a new scan, and exclude failures. */
function shutdownUndo(changes, results) {
  return results.flatMap((result, index) => {
    if (result.error || !result.priority?.revision) return [];
    const { row, previous } = changes[index];
    return [{ row: { ...row, priorityRevision: result.priority.revision }, priority: previous }];
  });
}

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
  const reviewText = String(env.EC2_SHUTDOWN_REVIEW_TEXT || "").replace(/\r\n?/g, "\n").trim() || null;
  if (reviewText) {
    if (reviewText.split("{resources}").length > 2 || reviewText.split("{heading}").length > 2 ||
        (reviewText.includes("{heading}") && reviewText.indexOf("{heading}") > reviewText.indexOf("{resources}"))) {
      throw new Error("Use {heading} once before {resources} in EC2_SHUTDOWN_REVIEW_TEXT.");
    }
    // Preserve paragraphs and Webex space links without accepting mentions or arbitrary link targets.
    const plain = reviewText.replace(/\[[^\[\]<>\n]+\]\(https:\/\/eurl\.io\/#[A-Za-z0-9_-]+\)/g, "");
    if (reviewText.length > 600 || /[\[\]<>]|https?:\/\//i.test(plain)) {
      throw new Error("EC2_SHUTDOWN_REVIEW_TEXT accepts up to 600 characters and Markdown links to https://eurl.io/#… only.");
    }
  }
  return { title, stopDate, resumeDate, reviewText };
}

export const shutdownView = {
  id: "shutdown",
  label: "Shutdown plan",
  styles: `
#view-shutdown .sd-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-block-end:14px}
#view-shutdown .sd-head h2{margin:0;font-size:1.25rem}
#view-shutdown .sd-date{font-variant-numeric:tabular-nums}
#view-shutdown .sd-finder{padding:16px;margin-block-end:16px;border-color:color-mix(in oklab,var(--accent) 42%,var(--line));container-type:inline-size}
#view-shutdown .sd-intro,#view-shutdown .sd-search,#view-shutdown .sd-summary,#view-shutdown #shutdown-feedback{display:flex;align-items:center;flex-wrap:wrap;gap:6px 14px}
#view-shutdown .sd-intro h3{font-size:16px}
#view-shutdown .sd-search{margin-top:12px}
#view-shutdown #shutdown-find{flex:1 1 25rem;min-width:0;width:100%;padding:10px 14px;background:var(--bg)}
#view-shutdown .sd-search button{min-height:34px}
#view-shutdown .sd-summary{justify-content:space-between;margin-top:12px}
#view-shutdown #shutdown-feedback:not(:empty){margin-top:10px;font-size:13px;overflow-wrap:anywhere}
#view-shutdown #shutdown-feedback button{padding:3px 12px}
#view-shutdown #shutdown-matches{max-height:48dvh;overflow:auto;scroll-padding:8px}
#view-shutdown .sd-match{display:grid;align-items:center;grid-template-columns:24px minmax(0,1.35fr) minmax(0,1fr) minmax(0,1fr) 175px;gap:12px;padding:12px 4px;border-top:1px solid var(--line);margin-top:6px}
#view-shutdown .sd-match>div{min-width:0;display:grid;gap:3px;justify-items:start;overflow-wrap:anywhere}
#view-shutdown .sd-match>div:last-child{justify-items:end;text-align:end}
#view-shutdown .sd-match .sd-link{white-space:normal;overflow-wrap:anywhere;font-weight:650}
#view-shutdown .sd-match .badge-select{max-width:100%}
#view-shutdown .sd-match .primary{font-size:13px;white-space:normal}
#view-shutdown .sd-match .acct{max-width:100%}
#view-shutdown .sd-match input[type=checkbox]{width:20px;height:20px}
#view-shutdown .sd-match:focus-within{background:var(--accent-wash)}
#view-shutdown .sd-match .email-edit{width:100%}
#view-shutdown .sd-current{color:var(--accent-ink);font-weight:600}
#view-shutdown .sd-owner{display:grid;gap:4px;min-width:165px;overflow-wrap:anywhere}
#view-shutdown .sd-tools>*{max-width:100%}
@container (width < 850px){
#view-shutdown .sd-match{grid-template-columns:24px minmax(0,1fr) minmax(0,1fr);gap:8px}
#view-shutdown .sd-match>div:nth-child(4){grid-column:2}
}
@container (width < 510px){
#view-shutdown .sd-match{grid-template-columns:24px minmax(0,1fr)}
#view-shutdown .sd-match>div{grid-column:2}
#view-shutdown .sd-match>div:last-child{grid-row:2;justify-items:start;text-align:start}
#view-shutdown #shutdown-find{font-size:16px}
}
#view-shutdown .sd-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-block-end:14px}
#view-shutdown .sd-tile{padding:12px 14px}
#view-shutdown .sd-tile b{display:block;font-size:1.5rem;font-variant-numeric:tabular-nums;line-height:1.2}
#view-shutdown .sd-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-block-end:10px}
#view-shutdown .sd-tools input[type=search]{min-inline-size:min(14rem,100%);flex:1}
#view-shutdown .sd-tools .sd-spacer{flex:1}
#view-shutdown .sd-table{overflow:auto;max-block-size:70vh;border:1px solid var(--line);border-radius:var(--radius)}
#view-shutdown table{border-collapse:collapse;inline-size:100%;font-size:.86rem;min-inline-size:56rem}
#view-shutdown th,#view-shutdown td{padding:8px 10px;border-block-end:1px solid var(--line);text-align:start;vertical-align:middle}
#view-shutdown thead th{position:sticky;inset-block-start:0;background:var(--raised);z-index:1;font-weight:600}
#view-shutdown td.num,#view-shutdown th.num{text-align:end;font-variant-numeric:tabular-nums}
#view-shutdown .sd-id,#view-shutdown + #shutdown-keep-dialog .sd-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem}
#view-shutdown .sd-link{background:none;border:0;padding:0;color:var(--text);font:inherit;text-align:start;cursor:pointer;text-decoration:underline;text-decoration-color:var(--line-2);text-underline-offset:3px}
#view-shutdown .sd-plan[data-plan=stop-here]{color:var(--text)}
#view-shutdown .sd-plan[data-plan=owner]{color:var(--muted)}
#view-shutdown .sd-plan[data-plan=stopped]{color:var(--muted)}
#view-shutdown .sd-empty{padding:28px;text-align:center}
#view-shutdown .sd-note{margin:0 0 10px}
#view-shutdown dialog,#view-shutdown + #shutdown-keep-dialog{max-inline-size:min(40rem,94vw);border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);color:var(--text);padding:20px}
#view-shutdown dialog::backdrop,#view-shutdown + #shutdown-keep-dialog::backdrop{background:rgb(0 0 0 / .45)}
#view-shutdown .sd-progress,#view-shutdown + #shutdown-keep-dialog .sd-progress{list-style:none;margin:12px 0;padding:0;max-block-size:16rem;overflow:auto;font-size:.85rem}
#view-shutdown .sd-progress li,#view-shutdown + #shutdown-keep-dialog .sd-progress li{display:flex;justify-content:space-between;gap:12px;padding:4px 0;border-block-end:1px solid var(--line)}
#view-shutdown .sd-progress [data-status=failed],#view-shutdown + #shutdown-keep-dialog .sd-progress [data-status=failed]{color:var(--crit)}
#view-shutdown .sd-progress [data-status=requested],#view-shutdown + #shutdown-keep-dialog .sd-progress [data-status=requested]{color:var(--good)}
#view-shutdown .sd-notices{max-block-size:22rem;overflow:auto;display:grid;gap:8px}
#view-shutdown .sd-notices details{border:1px solid var(--line);border-radius:var(--radius);padding:8px 10px}
#view-shutdown .sd-notices summary{cursor:pointer;font-weight:600}
#view-shutdown .sd-notices pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.8rem;margin:8px 0 0;font-family:inherit}
#view-shutdown .sd-actions,#view-shutdown + #shutdown-keep-dialog .sd-actions{display:flex;justify-content:flex-end;gap:8px;margin-block-start:12px}
#view-shutdown + #shutdown-keep-dialog .sd-keep{list-style:none;margin:12px 0;padding:0;display:grid;gap:6px;max-block-size:18rem;overflow:auto}
#view-shutdown + #shutdown-keep-dialog .sd-keep li{display:grid;gap:6px;padding:8px 10px;border:1px solid var(--line);border-radius:var(--radius)}
#view-shutdown + #shutdown-keep-dialog .sd-keep li[data-disabled]{opacity:.75}
#view-shutdown + #shutdown-keep-dialog .sd-keep fieldset{border:0;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px 14px}
#view-shutdown + #shutdown-keep-dialog .sd-keep legend{padding:0}
#view-shutdown + #shutdown-keep-dialog .sd-keep-all{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
#view-shutdown .sd-reply{white-space:nowrap}
#view-shutdown .sd-reply[data-reply=confirmed]{color:var(--good)}
#view-shutdown .sd-reply[data-reply=awaiting]{color:var(--warn)}
#view-shutdown .sd-reply[data-reply=not-notified]{color:var(--muted)}
#view-shutdown + #shutdown-keep-dialog textarea{inline-size:100%;box-sizing:border-box;margin-block:4px 8px;font:inherit;padding:6px 8px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);color:var(--text)}
#view-shutdown .sd-kept{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-block-end:12px;padding:10px 14px}
#view-shutdown .sd-kept p{margin:0}
#view-shutdown .sd-reply[data-reply=kept]{color:var(--accent,var(--good))}
#view-shutdown .sd-role{font-size:.72rem;padding:1px 6px;border:1px solid var(--line);border-radius:999px;margin-inline-start:6px;color:var(--muted)}
#view-shutdown .sd-reason{min-inline-size:18ch;max-inline-size:36ch;overflow-wrap:break-word}
`,
  markup: `
<div class="sd-head">
  <div><h2 id="shutdown-title">Shutdown plan</h2><p class="small muted" id="shutdown-when"></p></div>
  <p class="small muted">Only instances marked <strong>Non-essential</strong> enter this plan.</p>
</div>
<section class="sd-finder card" id="shutdown-finder" aria-labelledby="shutdown-add-title" hidden>
  <div class="sd-intro"><h3 id="shutdown-add-title">Add instances to the plan</h3>
    <p id="shutdown-find-hint" class="small muted"></p></div>
  <div class="sd-search">
    <label for="shutdown-find" class="sr-only">Search all EC2 instances</label>
    <input type="search" id="shutdown-find" autocapitalize="none" autocorrect="off" placeholder="Name, instance ID, owner or account" maxlength="200" autocomplete="off" spellcheck="false">
    <div class="filters" role="group" aria-label="Find instances">
      <button type="button" id="shutdown-mine" aria-pressed="false">My instances</button>
      <button type="button" id="shutdown-unclassified" aria-pressed="false">Unclassified</button>
      <button type="button" id="shutdown-clear" class="ghost" hidden>Clear</button>
    </div>
  </div>
  <div class="sd-summary" id="shutdown-summary" hidden>
    <span id="shutdown-found" class="small muted" role="status"></span>
    <button type="button" id="shutdown-add-selected" class="primary" hidden></button>
  </div>
  <div id="shutdown-feedback" role="status"></div>
  <ul id="shutdown-matches" data-editor-region aria-label="Matching instances"></ul>
  <button type="button" id="shutdown-more" hidden>Show more</button>
</section>
<div class="sd-tiles" id="shutdown-tiles"></div>
<p class="sd-note small muted" id="shutdown-access"></p>
<div class="card sd-kept" id="shutdown-kept" hidden><p id="shutdown-kept-summary"></p><button type="button" class="ghost" id="shutdown-kept-view">View overrides</button></div>
<div class="sd-tools">
  <label class="small" for="shutdown-filter">Filter plan</label>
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
<div class="sd-table" id="shutdown-table" data-editor-region></div>
<dialog id="shutdown-dialog" aria-labelledby="shutdown-dialog-title">
  <h3 id="shutdown-dialog-title">Stop instances</h3>
  <p id="shutdown-dialog-summary"></p>
  <label for="shutdown-confirm" id="shutdown-confirm-label"></label>
  <input id="shutdown-confirm" autocomplete="off" inputmode="numeric">
  <ul class="sd-progress" id="shutdown-progress" aria-live="polite"></ul>
  <div class="sd-actions"><button type="button" class="ghost" id="shutdown-cancel">Cancel</button><button type="button" class="primary" id="shutdown-go" disabled>Stop</button></div>
</dialog>
<dialog id="shutdown-keep-dialog" aria-labelledby="shutdown-keep-title">
  <h3 id="shutdown-keep-title">Review shutdown request</h3>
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
  lib: { shutdownEligibility, shutdownCandidates, shutdownUndo, shutdownPlan, daysUntil, shutdownCsv, shutdownText, noticeText, parseKeepIds, replyUrl, ownerStatus, replyChoices, keptOnlineRows, overrideBy },
  init: function initShutdownView(ctx) {
    const { h, lib, money } = ctx;
    const config = ctx.boot.configuration;
    const shutdown = config.shutdown || {};
    const accountLabels = Object.fromEntries(config.accounts.map((account) => [account.profile, account.label || account.profile]));
    // Keep the shared reply dialog visible even when the shutdown plan is hidden.
    const keepDialog = ctx.root.querySelector("#shutdown-keep-dialog");
    ctx.root.after(keepDialog);
    const $ = (id) => (id.startsWith("shutdown-keep-") ? keepDialog : ctx.root).querySelector("#" + id);
    const selected = new Set();
    let plan = { rows: [], totals: {} };
    let kept = [];
    let running = false;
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
    // Fleet selection never shares state with the power controls or owner notices below.
    const picked = new Map();
    let scope = "all";
    let limit = 12;
    let saving = false;
    const eligibility = (row) => lib.shutdownEligibility(row, ctx.canEditResource(row));
    function renderPicked() {
      const button = $("shutdown-add-selected");
      button.hidden = !picked.size;
      button.disabled = saving;
      button.textContent = "Mark " + picked.size + " non-essential";
    }
    function renderFinder() {
      const editor = ctx.canEditLabels();
      $("shutdown-finder").hidden = false;
      $("shutdown-add-title").textContent = editor ? "Add instances to the plan" : "Find instances";
      $("shutdown-find-hint").textContent = editor
        ? "Marking Non-essential only changes priority. It won’t stop an instance or send a message."
        : ctx.labelReadOnlyReason();
      const query = $("shutdown-find").value;
      const email = ctx.data()?.viewer?.email;
      $("shutdown-mine").hidden = !email;
      for (const key of ["mine", "unclassified"]) $("shutdown-" + key).setAttribute("aria-pressed", String(scope === key));
      const open = Boolean(query.trim() || scope !== "all");
      $("shutdown-clear").hidden = $("shutdown-summary").hidden = !open;
      const matches = lib.shutdownCandidates(ctx.resources(), query, scope, email, accountLabels);
      const shown = matches.slice(0, limit);
      for (const [key, revision] of picked) {
        const row = shown.find((candidate) => candidate.key === key);
        if (!row || eligibility(row) || row.priorityRevision !== revision) picked.delete(key);
      }
      renderPicked();
      const selectionHint = shown.some((row) => !eligibility(row)) ? " · Select multiple instances to tag together" : "";
      $("shutdown-found").textContent = matches.length ? "Showing " + shown.length + " of " + matches.length + selectionHint : "No matching instances.";
      $("shutdown-more").hidden = shown.length >= matches.length;
      $("shutdown-matches").replaceChildren(...shown.map((row) => {
        const reason = eligibility(row);
        const name = row.name || row.resourceId;
        const checkbox = h("input", { type: "checkbox", checked: picked.has(row.key), disabled: saving,
          "aria-label": "Select " + name + " for tagging", onchange: (event) => {
            if (event.target.checked) picked.set(row.key, row.priorityRevision); else picked.delete(row.key);
            renderPicked();
          } });
        const action = reason ? h("span", { class: "sd-current", text: reason }) :
          h("button", { type: "button", class: "primary", text: "Mark non-essential", "aria-label": "Mark non-essential: " + name,
            disabled: saving, onclick: () => changePriorities([{ row, priority: "non-essential" }]) });
        return h("li", { class: "sd-match" },
          reason ? h("span") : checkbox,
          h("div", {}, h("button", { type: "button", class: "sd-link", text: name, onclick: () => ctx.openResource(row.key) }),
            h("span", { class: "sd-id muted", text: row.resourceId }), ctx.accountBadge(row.profile, { region: row.region })),
          h("div", {}, h("span", { class: "small muted", text: row.owner || "Owner email" }), ctx.ownerEmailEditor(row)),
          h("div", {}, h("span", { class: "small muted", text: "Lifecycle" }), ctx.lifecycleBadge(row)),
          h("div", {}, h("span", { class: "small muted", text: row.state + " · " + ctx.priorityName(row.priority) }),
            action, editor && reason === "Read-only" ? h("span", { class: "small muted", text: ctx.labelReadOnlyReason(row) }) : null));
      }));
    }
    async function changePriorities(changes, undo = false) {
      if (saving || !changes.length) return;
      saving = true;
      const feedback = $("shutdown-feedback");
      feedback.textContent = "Saving priority…";
      const snapshot = changes.map(({ row }) => ({ row, previous: row.priority }));
      for (const control of $("shutdown-matches").querySelectorAll("input[type=checkbox],button.primary")) control.disabled = true;
      renderPicked();
      try {
        const results = await ctx.savePriorities(changes);
        const failed = results.filter((result) => result.error);
        const saved = results.length - failed.length;
        const summary = saved === 1 && changes.length === 1
          ? (undo ? "Restored priority for " : "Added to plan · ") + (changes[0].row.name || changes[0].row.resourceId) + "."
          : (undo ? "Restored priority for " : "Added to plan · ") + saved + (saved === 1 ? " instance." : " instances.");
        feedback.textContent = summary + (failed.length ? " " + failed.length + " failed. " + failed.map((result) => result.resourceId + " — " + result.error).join(" ") : "");
        const restore = undo ? [] : lib.shutdownUndo(snapshot, results);
        if (restore.length) feedback.append(h("button", { type: "button", text: "Undo", onclick: () => changePriorities(restore, true) }));
        ctx.activity("You", summary);
      } finally {
        saving = false;
        for (const control of $("shutdown-matches").querySelectorAll("input[type=checkbox],button.primary")) control.disabled = false;
        renderPicked();
      }
    }
    function findChanged() {
      limit = 12; picked.clear(); renderFinder();
    }
    $("shutdown-find").addEventListener("input", findChanged);
    for (const key of ["mine", "unclassified"]) $("shutdown-" + key).addEventListener("click", () => {
      scope = scope === key ? "all" : key; findChanged();
    });
    $("shutdown-clear").addEventListener("click", () => {
      scope = "all"; $("shutdown-find").value = ""; findChanged(); $("shutdown-find").focus();
    });
    $("shutdown-more").addEventListener("click", () => { limit += 12; renderFinder(); });
    $("shutdown-add-selected").addEventListener("click", () => {
      const rows = ctx.resources().filter((row) => picked.has(row.key) && picked.get(row.key) === row.priorityRevision && !eligibility(row));
      void changePriorities(rows.map((row) => ({ row, priority: "non-essential" })));
    });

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
          ownerCell(row),
          h("td", {}, h("span", { class: "sd-reply", "data-reply": "kept", text: "Kept online" + (override.at ? " · " + fmtShort(override.at) : "") })),
          h("td", {}, h("span", { text: override.by || "Unknown" }), override.role !== "unknown" ? h("span", { class: "sd-role", text: override.role === "owner" ? "Owner" : "Editor" }) : null),
          h("td", { class: "sd-reason" }, override.reason ? h("span", { text: "“" + override.reason + "”" }) : h("span", { class: "muted", text: "No reason given" })),
          h("td", {}, ctx.accountBadge ? ctx.accountBadge(row.profile) : (accountLabels[row.profile] || row.profile)),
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
          canStop ? h("th", { scope: "col" }, h("span", { class: "sr-only", text: "Select" })) : null,
          ...["Instance", "Owner", "Lifecycle", "Owner reply", "State", "Plan"].map((label) => h("th", { scope: "col", text: label })),
          h("th", { scope: "col", class: "num", text: "Monthly" })));
        const body = h("tbody", {}, ...rows.map((row) => {
          const box = h("input", { type: "checkbox", "aria-label": "Select " + (row.name || row.resourceId), disabled: !(canStop && row.stoppable) || running });
          box.checked = selected.has(row.key);
          box.addEventListener("change", () => { if (box.checked) selected.add(row.key); else selected.delete(row.key); renderButtons(); });
          return h("tr", {},
            canStop ? h("td", {}, box) : null,
            h("th", { scope: "row" }, h("button", { type: "button", class: "sd-link", text: row.name || row.resourceId, onclick: () => ctx.openResource(row.key) }), h("div", { class: "sd-id muted", text: [row.name && row.resourceId, row.instanceType].filter(Boolean).join(" · ") }),
              ctx.accountBadge(row.profile, { region: row.region })),
            ownerCell(row),
            h("td", {}, ctx.lifecycleBadge(row)),
            h("td", {}, replyCell(row)),
            h("td", {}, h("span", { class: "badge", text: row.state })),
            h("td", {}, h("span", { class: "sd-plan", "data-plan": row.plan, text: PLAN_TEXT[row.plan] })),
            h("td", { class: "num", text: row.running ? money(row.monthly) : "—" }));
        }));
        const label = (shutdown.title || "Shutdown plan") + ": " + rows.length + " instance" + (rows.length === 1 ? "" : "s");
        $("shutdown-table").replaceChildren(h("table", { "aria-label": label }, head, body));
      }
      renderButtons();
    }
    // The same email editor is available in the plan and the fleet results.
    function ownerCell(row) {
      return h("td", {}, h("div", { class: "sd-owner" }, row.owner && row.owner !== row.ownerEmail ? h("span", { text: row.owner }) : null,
        ctx.ownerEmailEditor(row)));
    }
    const fmtShort = (iso) => iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
    function replyCell(row) {
      const reply = row.ownerReply;
      const text = row.reply === "confirmed" ? "OK to stop · " + fmtShort(reply.at) : row.reply === "awaiting" ? "Awaiting · notified " + fmtShort(row.notice.at) : "Not notified";
      const title = row.reply === "confirmed" ? "Confirmed by " + (reply.by || "owner") + (reply.reason ? ": " + reply.reason : "") : row.reply === "awaiting" ? "Webex notice sent by " + (row.notice.by || "an editor") : "No Webex notice sent from the dashboard yet";
      return h("span", { class: "sd-reply", "data-reply": row.reply, title, text });
    }
    function renderButtons() {
      const visible = visibleRows();
      ctx.assistantSelection?.({ visibleKeys: visible.map((row) => row.key) }, visible.length, selected);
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
      $("shutdown-notify").disabled = !plan.totals.running;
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
      renderWhen(); renderTiles(); renderAccess(); renderKept(); renderTable(); renderFinder();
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
    // Notify owners opens the page's shared Webex dialog with the plan's running instances.
    $("shutdown-notify").addEventListener("click", () => ctx.notify?.(plan.rows.filter((row) => row.running).map((row) => row.key), { scope: (shutdown.title || "Shutdown plan") + ": running Non-essential instances" }));
    // The header's Notify on Webex covers what this tab lists right now.
    ctx.notifyTargets?.(() => visibleRows().map((row) => row.key));

    // Owner reply: notice links open here (#view=shutdown&respond=i-…[&choice=stop|keep]; older links use keep=).
    // The owner answers OK to stop or Keep online per instance; the server checks the signed-in email against each owner email.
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
      const { ids, choice, row } = pendingKeep;
      pendingKeep = { ids: [], choice: null };
      const viewer = ctx.data().viewer || {};
      const writable = Boolean(ctx.canKeepOnline?.());
      keepChoices = lib.replyChoices(row ? [row] : ctx.resources(), ids, { viewerEmail: viewer.email, canEdit: ctx.canEditLabels(), choice });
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
    ctx.onReviewReply?.({
      canReview(row) {
        const { viewer, labelAccounts } = ctx.data();
        if (!ctx.canKeepOnline() || (labelAccounts && !labelAccounts.includes(row.profile))) return false;
        return lib.replyChoices([row], [row.resourceId], {
          viewerEmail: viewer?.email, canEdit: ctx.canEditLabels(),
        })[0].status === "eligible";
      },
      open(row) {
        pendingKeep = { ids: [row.resourceId], choice: null, row };
        openKeep();
      },
    });
    ctx.onLink?.((params) => { pendingKeep = linkRequest(params); openKeep(); });

    ctx.onLabels(update);
    ctx.onData((raw, resources) => { update(resources); openKeep(); });
    // Also refresh on navigation after power actions in other views.
    ctx.onShow(() => { if (ctx.resources().length) update(ctx.resources()); else renderWhen(); });
    if (ctx.resources().length) { update(ctx.resources()); openKeep(); }
    else { renderWhen(); renderTiles(); renderAccess(); renderTable(); }
  },
};

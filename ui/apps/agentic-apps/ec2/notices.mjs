/**
 * Owner messages for the Webex bot, one per owner email. Used by the server (which sends exactly
 * what it builds from its own scan) and by the page (to preview each message before sending).
 * Self-contained: it is sent to the browser with toString().
 *
 * Each row: { resourceId, name, profile, region, typeLabel, instanceType, state, monthly, ownerEmail,
 *             inPlan (running Non-essential instance), ownerReply, priority }.
 * A row in the shutdown plan asks OK to stop / Keep online; any other row asks the owner to review it.
 * options.intro, when set, replaces the default explanation above the plan rows (operator wording,
 * e.g. why and when instances stop); it should tell owners to use Keep online and give a reason.
 */
export function ownerMessages(rows, options) {
  const { title, stopDate, resumeDate, intro, reviewText, dashboardUrl, accountLabels, maxRows = 25, onlyAwaiting = false } = options || {};
  const text = (value, max) => {
    const clean = String(value ?? "").normalize("NFKC").replace(/[^\p{L}\p{N} ._:/()@+-]/gu, " ").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  // Operator wording: plain sentences only, so it cannot add links, emphasis or mentions.
  const introText = String(intro ?? "").normalize("NFKC").replace(/[\u0000-\u001f\u007f[\]()<>*_`#|\\~]/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
  const base = dashboardUrl ? String(dashboardUrl).replace(/[?#].*$/, "") : "";
  const replyUrl = (ids, choice) => base + "#view=shutdown&respond=" + ids.join(",") + (choice ? "&choice=" + choice : "");
  const openUrl = (id) => base + "?q=" + encodeURIComponent(id);
  const date = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const PRIORITY = { critical: "Critical", essential: "Essential", "non-essential": "Non-essential" };
  // During a shutdown, a running instance outside the plan says why it stays online.
  const shutdownNote = (row) => !stopDate || !/^i-/.test(row.resourceId) || row.state !== "running" ? ""
    : (row.priority ? " · " + (PRIORITY[row.priority] || text(row.priority, 20)) : " · no priority") +
      (row.ownerReply && row.ownerReply.decision === "keep" ? " · you chose Keep online" : "") + " · stays online";
  const money = (value) => typeof value === "number" && value > 0 ? "$" + Math.round(value).toLocaleString("en-US") + "/mo" : "";
  const details = (row) => text((accountLabels && accountLabels[row.profile]) || row.profile, 40) + " · " + row.region +
    (row.instanceType ? " · " + text(row.instanceType, 24) : row.typeLabel ? " · " + text(row.typeLabel, 24) : "");
  const describe = (row) => (row.name ? text(row.name, 60) + " (" + row.resourceId + ")" : row.resourceId) + " · " + details(row);
  const byEmail = new Map(); const missing = []; const answered = [];
  for (const row of rows) {
    if (onlyAwaiting && row.inPlan && row.ownerReply && row.ownerReply.decision === "stop") { answered.push(row); continue; }
    if (!row.ownerEmail) { missing.push(row); continue; }
    byEmail.set(row.ownerEmail, [...(byEmail.get(row.ownerEmail) || []), row]);
  }
  const label = text(title || "Shutdown plan", 60);
  const notices = [...byEmail.keys()].sort().map((email) => {
    const owned = byEmail.get(email);
    const plan = owned.filter((row) => row.inPlan);
    const review = owned.filter((row) => !row.inPlan);
    const lines = [];
    if (plan.length) {
      const shown = plan.slice(0, maxRows);
      lines.push(
        "**" + label + ": please confirm " + plan.length + " EC2 instance" + (plan.length === 1 ? "" : "s") + " slated to stop" + (stopDate ? " by " + date(stopDate) : "") + "**",
        "",
        introText || "You are listed as the owner of these running instances labeled Non-essential. To cut security alert noise and cost while they are not in use, we plan to stop them" + (stopDate ? " by " + date(stopDate) : "") + ". Disks are kept, and they can be started again" + (resumeDate ? " after " + date(resumeDate) : " later") + ".",
        "",
      );
      if (base && !introText) lines.push("Please answer for each one: **OK to stop**, or **Keep online** if you would like to keep it online during the break.", "");
      for (const row of shown) lines.push("- " + describe(row) + (base ? " · [OK to stop](" + replyUrl([row.resourceId], "stop") + ") · [Keep online](" + replyUrl([row.resourceId], "keep") + ")" : ""));
      if (plan.length > maxRows) lines.push("- …and " + (plan.length - maxRows) + " more in the dashboard");
      if (base && shown.length > 1) lines.push("", "[Review and answer all " + shown.length + "](" + replyUrl(shown.map((row) => row.resourceId)) + ")");
    }
    if (review.length) {
      const shown = review.slice(0, maxRows);
      if (lines.length) lines.push("");
      const spaceReview = stopDate && reviewText && shown.some((row) => /^i-/.test(row.resourceId));
      const [beforeList, afterList] = spaceReview && reviewText.includes("{resources}")
        ? reviewText.split("{resources}") : ["", reviewText];
      const shutdownReview = spaceReview || (stopDate && review.some((row) => shutdownNote(row)));
      const count = review.length + " AWS resource" + (review.length === 1 ? "" : "s");
      if (shutdownReview) {
        const heading = shown.every((row) => /^i-/.test(row.resourceId)) ? review.length + (review.length === 1 ? " VM" : " VMs") : count;
        const titleLine = label + " · " + heading;
        if (!beforeList.includes("{heading}")) lines.push("**" + titleLine + "**", "");
        if (beforeList.trim()) lines.push(beforeList.trim().replace("{heading}", titleLine), "");
      } else {
        lines.push("**Please review " + count + " you own**", "",
          "You are listed as the owner. Please check that each one is still needed and that its priority is right" + (base ? "; open it in the AWS Resource Dashboard to change it." : "."), "");
      }
      for (const row of shown) {
        const cost = money(row.monthly);
        const link = base ? " · [Open](" + openUrl(row.resourceId) + ")" : "";
        const status = (row.state ? " · " + text(row.state, 20) : "") + (spaceReview ? "" : shutdownNote(row));
        if (shutdownReview) {
          const name = text(row.name, 60);
          lines.push("- **" + (name || row.resourceId) + "**" + status + link +
            "  \n  " + (name ? row.resourceId + " · " : "") + details(row) + (cost ? " · " + cost : ""));
        } else {
          lines.push("- " + describe(row) + status + (cost ? " · " + cost : "") + link);
        }
      }
      if (review.length > maxRows) lines.push("- …and " + (review.length - maxRows) + " more in the dashboard");
      if (spaceReview) {
        if (afterList?.trim()) lines.push("", afterList.trim());
      } else if (shutdownReview) {
        lines.push("", "If a running instance can be stopped by " + date(stopDate) + ", ask a dashboard admin to mark it **Non-essential**.");
      }
    }
    return { email, owner: owned.find((row) => row.owner)?.owner || null, rows: owned, plan, review, markdown: lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n").trim() };
  });
  return { notices, missing, answered };
}

// Shared with the browser. Keep the exclusions visible, and rebuild each chunk so
// its reply links and resource counts cover exactly the targets in that message.
export function reviewNotices(rows, options, compose) {
  const { includeNotified, maxRows = 25 } = options;
  const skipped = [], groups = new Map();
  for (const row of rows) {
    const reason = row.ownerExclusion || (row.readOnly ? "Read-only account" :
      !row.ownerEmail ? "Missing email" :
      row.ownerReply?.decision === "keep" ? "Keep online" :
      row.ownerReply?.decision === "stop" ? "OK to stop" :
      row.notice && !includeNotified ? "Already notified" : null);
    if (reason) { skipped.push({ row, reason }); continue; }
    const email = row.ownerEmail.trim().toLowerCase();
    if (!groups.has(email)) groups.set(email, []);
    groups.get(email).push({ ...row, ownerEmail: email });
  }
  const notices = [];
  for (const email of [...groups.keys()].sort()) {
    const owned = groups.get(email);
    for (let offset = 0; offset < owned.length; offset += maxRows) {
      notices.push(...compose(owned.slice(offset, offset + maxRows), options).notices);
    }
  }
  return { notices, skipped };
}

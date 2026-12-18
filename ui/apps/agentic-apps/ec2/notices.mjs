/**
 * Owner messages for the Webex bot, one per owner email. Used by the server (which sends exactly
 * what it builds from its own scan) and by the page (to preview each message before sending).
 * Self-contained: it is sent to the browser with toString().
 *
 * Each row: { resourceId, name, profile, region, typeLabel, instanceType, state, monthly, ownerEmail,
 *             inPlan (running Non-essential instance), ownerReply, priority }.
 * A row in the shutdown plan asks OK to stop / Keep online; any other row asks the owner to review it.
 */
export function ownerMessages(rows, options) {
  const { title, stopDate, resumeDate, dashboardUrl, accountLabels, sender, maxRows = 25, onlyAwaiting = false } = options || {};
  const text = (value, max) => {
    const clean = String(value ?? "").normalize("NFKC").replace(/[^\p{L}\p{N} ._:/()@+-]/gu, " ").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  const base = dashboardUrl ? String(dashboardUrl).replace(/[?#].*$/, "") : "";
  const replyUrl = (ids, choice) => base + "#view=shutdown&respond=" + ids.join(",") + (choice ? "&choice=" + choice : "");
  const openUrl = (id) => base + "?q=" + encodeURIComponent(id);
  const date = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const money = (value) => typeof value === "number" && value > 0 ? "$" + Math.round(value).toLocaleString("en-US") + "/mo" : "";
  const describe = (row) => (row.name ? text(row.name, 60) + " (" + row.resourceId + ")" : row.resourceId) +
    " · " + text((accountLabels && accountLabels[row.profile]) || row.profile, 40) + " · " + row.region +
    (row.instanceType ? " · " + text(row.instanceType, 24) : row.typeLabel ? " · " + text(row.typeLabel, 24) : "");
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
        "You are listed as the owner of these running instances labeled Non-essential. To cut security alert noise and cost while they are not in use, we plan to stop them" + (stopDate ? " by " + date(stopDate) : "") + ". Disks are kept, and they can be started again" + (resumeDate ? " after " + date(resumeDate) : " later") + ".",
        "",
      );
      if (base) lines.push("Please answer for each one: **OK to stop**, or **Keep online** if you would like to keep it online during the break.", "");
      for (const row of shown) lines.push("- " + describe(row) + (base ? " · [OK to stop](" + replyUrl([row.resourceId], "stop") + ") · [Keep online](" + replyUrl([row.resourceId], "keep") + ")" : ""));
      if (plan.length > maxRows) lines.push("- …and " + (plan.length - maxRows) + " more in the dashboard");
      if (base && shown.length > 1) lines.push("", "[Review and answer all " + shown.length + "](" + replyUrl(shown.map((row) => row.resourceId)) + ")");
    }
    if (review.length) {
      const shown = review.slice(0, maxRows);
      if (lines.length) lines.push("");
      lines.push(
        "**Please review " + review.length + " AWS resource" + (review.length === 1 ? "" : "s") + " you own**",
        "",
        "You are listed as the owner. Please check that each one is still needed and that its priority is right" + (base ? "; open it in the AWS Resource Dashboard to change it." : "."),
        "",
      );
      for (const row of shown) lines.push("- " + describe(row) + (row.state ? " · " + text(row.state, 20) : "") + (money(row.monthly) ? " · " + money(row.monthly) : "") + (base ? " · [Open](" + openUrl(row.resourceId) + ")" : ""));
      if (review.length > maxRows) lines.push("- …and " + (review.length - maxRows) + " more in the dashboard");
    }
    lines.push("", sender ? "Questions? Reply to " + sender + "." : base ? "Questions? Open the AWS Resource Dashboard." : "");
    return { email, owner: owned.find((row) => row.owner)?.owner || null, rows: owned, plan, review, markdown: lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n").trim() };
  });
  return { notices, missing, answered };
}

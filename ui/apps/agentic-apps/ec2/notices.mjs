// Serialized for the browser preview and used by the sender. Priority never changes the message.
export function ownerMessages(rows, options = {}) {
  const { title, reviewText, dashboardUrl, accountLabels, maxRows = 25 } = options;
  const text = (value, max) => {
    const clean = String(value ?? "").normalize("NFKC").replace(/[^\p{L}\p{N} ._:/()@+-]/gu, " ").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  const base = dashboardUrl ? String(dashboardUrl).replace(/[?#].*$/, "") : "";
  const openUrl = (id) => base + "?q=" + encodeURIComponent(id);
  const money = (value) => typeof value === "number" && value > 0 ? "$" + Math.round(value).toLocaleString("en-US") + "/mo" : "";
  const details = (row) => text((accountLabels && accountLabels[row.profile]) || row.profile, 40) + " · " + row.region +
    (row.instanceType ? " · " + text(row.instanceType, 24) : row.typeLabel ? " · " + text(row.typeLabel, 24) : "");
  const byEmail = new Map(), missing = [];
  for (const row of rows) {
    if (!row.ownerEmail) { missing.push(row); continue; }
    if (!byEmail.has(row.ownerEmail)) byEmail.set(row.ownerEmail, []);
    byEmail.get(row.ownerEmail).push(row);
  }
  const notices = [...byEmail.keys()].sort().map((email) => {
    const owned = byEmail.get(email);
    const shown = owned.slice(0, maxRows);
    const isVm = (row) => row.resourceId.startsWith("i-");
    const count = owned.length + (owned.every(isVm) ? " VM" : " AWS resource") + (owned.length === 1 ? "" : "s");
    const custom = shown.some(isVm) && reviewText;
    const heading = custom ? text(title || "Ownership review", 60) + " · " + count : "Please review " + count + " you own";
    const template = custom || "Please check that each resource is still needed and that its priority is right.";
    const [before, after] = template.includes("{resources}") ? template.split("{resources}") : ["", template];
    const lines = [];
    if (!before.includes("{heading}")) lines.push("**" + heading + "**", "");
    if (before.trim()) lines.push(before.trim().replace("{heading}", heading), "");
    for (const row of shown) {
      const name = text(row.name, 60);
      const cost = money(row.monthly);
      const link = base ? " · [Open](" + openUrl(row.resourceId) + ")" : "";
      const state = row.state ? " · " + text(row.state, 20) : "";
      lines.push("- **" + (name || row.resourceId) + "**" + state + link +
        "  \n  " + (name ? row.resourceId + " · " : "") + details(row) + (cost ? " · " + cost : ""));
    }
    if (owned.length > maxRows) lines.push("- …and " + (owned.length - maxRows) + " more in the dashboard");
    if (after.trim()) lines.push("", after.trim());
    return { email, rows: owned, markdown: lines.join("\n").trim() };
  });
  return { notices, missing };
}

// Rebuild each chunk so the heading counts only the resources in that message.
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

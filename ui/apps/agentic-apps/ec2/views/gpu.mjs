// GPU instances: what is running, what it costs, and which ones look idle.

/** GPU model by EC2 instance family, from the AWS accelerated computing instance pages. */
function gpuModel(instanceType) {
  const family = String(instanceType || "").split(".")[0];
  const entry = "g3:NVIDIA M60,g3s:NVIDIA M60,g4dn:NVIDIA T4,g4ad:AMD Radeon Pro V520,g5:NVIDIA A10G,g5g:NVIDIA T4G,g6:NVIDIA L4,g6e:NVIDIA L40S,gr6:NVIDIA L4,p2:NVIDIA K80,p3:NVIDIA V100,p3dn:NVIDIA V100,p4d:NVIDIA A100,p4de:NVIDIA A100,p5:NVIDIA H100,p5e:NVIDIA H200,p5en:NVIDIA H200,p6:NVIDIA B200"
    .split(",").find((item) => item.split(":")[0] === family);
  return entry ? entry.split(":")[1] : "Other GPU";
}

/** GPU instances with model and idle flag, plus totals by model. */
function gpuFleet(resources, idleCpuPercent) {
  const threshold = Number.isFinite(idleCpuPercent) ? idleCpuPercent : 5;
  const rows = resources.filter((resource) => resource.type === "ec2-instance" && resource.gpu === true && resource.state !== "terminated").map((resource) => {
    const model = gpuModel(resource.instanceType);
    const avg = resource.usage && Number.isFinite(resource.usage.avgCpu) ? resource.usage.avgCpu : null;
    const idle = resource.state === "running" && ((avg !== null && avg < threshold) || resource.findings.some((finding) => finding.kind === "idle"));
    return { ...resource, model, avgCpu: avg, idle };
  }).sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || (b.monthly || 0) - (a.monthly || 0));
  const models = new Map();
  for (const row of rows) {
    const entry = models.get(row.model) || { model: row.model, total: 0, running: 0, idle: 0, monthly: 0 };
    entry.total += 1;
    if (row.state === "running") entry.running += 1;
    if (row.idle) entry.idle += 1;
    if (row.state === "running" && Number.isFinite(row.monthly)) entry.monthly += row.monthly;
    models.set(row.model, entry);
  }
  const running = rows.filter((row) => row.state === "running");
  return {
    rows,
    models: [...models.values()].sort((a, b) => b.monthly - a.monthly || b.total - a.total),
    totals: {
      total: rows.length, running: running.length, idle: rows.filter((row) => row.idle).length,
      monthly: running.reduce((sum, row) => sum + (Number.isFinite(row.monthly) ? row.monthly : 0), 0),
      idleMonthly: rows.filter((row) => row.idle).reduce((sum, row) => sum + (Number.isFinite(row.monthly) ? row.monthly : 0), 0),
    },
  };
}

export const gpuView = {
  id: "gpu",
  label: "GPU",
  styles: `
#view-gpu .gpu-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-block-end:14px}
#view-gpu .gpu-tile{padding:12px 14px}
#view-gpu .gpu-tile b{display:block;font-size:1.5rem;font-variant-numeric:tabular-nums;line-height:1.2}
#view-gpu .gpu-grid{display:grid;grid-template-columns:minmax(16rem,1fr) minmax(0,2.4fr);gap:14px;align-items:start}
@media (max-width:900px){#view-gpu .gpu-grid{grid-template-columns:1fr}}
#view-gpu .gpu-models{padding:14px}
#view-gpu .gpu-models h3{margin:0 0 10px;font-size:1rem}
#view-gpu .gpu-bar{display:grid;grid-template-columns:1fr auto;gap:2px 10px;margin-block-end:10px;font-size:.85rem}
#view-gpu .gpu-bar .gpu-track{grid-column:1/-1;block-size:8px;background:var(--track);border-radius:4px;overflow:hidden;display:flex;gap:2px}
#view-gpu .gpu-bar .gpu-fill{background:var(--c1);border-radius:0 4px 4px 0}
#view-gpu .gpu-bar .gpu-fill.gpu-idle{background:var(--warn)}
#view-gpu .gpu-bar span:last-child{font-variant-numeric:tabular-nums}
#view-gpu .gpu-table{overflow:auto;border:1px solid var(--line);border-radius:var(--radius);max-block-size:70vh}
#view-gpu table{border-collapse:collapse;inline-size:100%;font-size:.86rem;min-inline-size:52rem}
#view-gpu th,#view-gpu td{padding:8px 10px;border-block-end:1px solid var(--line);text-align:start}
#view-gpu thead th{position:sticky;inset-block-start:0;background:var(--raised);z-index:1}
#view-gpu .num{text-align:end;font-variant-numeric:tabular-nums}
#view-gpu .gpu-link{background:none;border:0;padding:0;color:var(--text);font:inherit;cursor:pointer;text-align:start;text-decoration:underline;text-decoration-color:var(--line-2);text-underline-offset:3px}
#view-gpu .gpu-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem}
#view-gpu .gpu-flag{color:var(--text)}
#view-gpu .gpu-flag::before{content:"!";display:inline-grid;place-items:center;inline-size:1.1em;block-size:1.1em;margin-inline-end:4px;border-radius:50%;background:var(--warn);color:var(--bg);font-weight:700;font-size:.75em}
#view-gpu .gpu-tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-block-end:10px}
#view-gpu .gpu-empty{padding:28px;text-align:center}
`,
  markup: `
<div class="gpu-tiles" id="gpu-tiles" aria-live="polite"></div>
<div class="gpu-grid">
  <section class="card gpu-models" aria-labelledby="gpu-models-title"><h3 id="gpu-models-title">Monthly cost by GPU model</h3><div id="gpu-models"></div>
    <details class="small"><summary>Show as table</summary><div id="gpu-models-table"></div></details></section>
  <section aria-label="GPU instances">
    <div class="gpu-tools">
      <label class="small" for="gpu-filter">Filter</label><input type="search" id="gpu-filter" placeholder="Name, ID, owner, model">
      <label class="small"><input type="checkbox" id="gpu-idle-only"> Idle only</label>
      <label class="small"><input type="checkbox" id="gpu-running-only" checked> Running only</label>
    </div>
    <div class="gpu-table" id="gpu-table"></div>
  </section>
</div>`,
  lib: { gpuModel, gpuFleet },
  init: function initGpuView(ctx) {
    const { h, lib, money } = ctx;
    const accountLabels = Object.fromEntries(ctx.boot.configuration.accounts.map((account) => [account.profile, account.label || account.profile]));
    const $ = (id) => ctx.root.querySelector("#" + id);
    let fleet = { rows: [], models: [], totals: {} };

    const tile = (label, value, sub) => h("div", { class: "card gpu-tile" }, h("span", { class: "small muted", text: label }), h("b", { text: String(value) }), sub ? h("span", { class: "small muted", text: sub }) : null);
    function renderTiles() {
      const t = fleet.totals;
      $("gpu-tiles").replaceChildren(
        tile("GPU instances", t.total || 0, (t.running || 0) + " running"),
        tile("Running cost", money(t.monthly || 0), "per month"),
        tile("Look idle", t.idle || 0, "average CPU under 5% or an idle finding"),
        tile("Idle cost", money(t.idleMonthly || 0), "per month"),
      );
    }
    function renderModels() {
      const max = Math.max(1, ...fleet.models.map((model) => model.monthly));
      $("gpu-models").replaceChildren(...(fleet.models.length ? fleet.models.slice(0, 8).map((model) => {
        const idleShare = model.running ? model.idle / model.running : 0;
        const width = (model.monthly / max) * 100;
        const busy = h("span", { class: "gpu-fill", style: "inline-size:" + (width * (1 - idleShare)).toFixed(2) + "%" });
        const idle = h("span", { class: "gpu-fill gpu-idle", style: "inline-size:" + (width * idleShare).toFixed(2) + "%" });
        const row = h("div", { class: "gpu-bar", title: model.model + ": " + model.running + " running, " + model.idle + " idle, " + money(model.monthly) + "/month" },
          h("span", { text: model.model + " · " + model.running + "/" + model.total }), h("span", { text: money(model.monthly) }),
          h("span", { class: "gpu-track", "aria-hidden": "true" }, busy, idle));
        return row;
      }) : [h("p", { class: "muted small", text: "No GPU instances found." })]));
      const head = h("thead", {}, h("tr", {}, ...["Model", "Instances", "Running", "Idle"].map((text) => h("th", { scope: "col", text })), h("th", { scope: "col", class: "num", text: "Monthly" })));
      const body = h("tbody", {}, ...fleet.models.map((model) => h("tr", {}, h("th", { scope: "row", text: model.model }), h("td", { text: String(model.total) }), h("td", { text: String(model.running) }), h("td", { text: String(model.idle) }), h("td", { class: "num", text: money(model.monthly) }))));
      $("gpu-models-table").replaceChildren(h("table", { "aria-label": "Monthly cost by GPU model" }, head, body));
    }
    // Owner email as the page's badge; GPU rows borrow it from the shared resource.
    function ownerCell(row) {
      const email = (ctx.resources().find((resource) => resource.key === row.key) || {}).ownerEmail || null;
      const name = row.owner && row.owner !== email ? h("div", { text: row.owner }) : null;
      return ctx.ownerBadge ? h("div", { class: "gpu-owner" }, name, ctx.ownerBadge(email)) : h("span", { text: row.owner || email || "—" });
    }
    let shown = [];
    function renderTable() {
      const text = $("gpu-filter").value.trim().toLowerCase();
      const idleOnly = $("gpu-idle-only").checked;
      const runningOnly = $("gpu-running-only").checked;
      const rows = fleet.rows.filter((row) => (!idleOnly || row.idle) && (!runningOnly || row.state === "running") &&
        (!text || [row.name, row.resourceId, row.owner, row.model, row.instanceType, accountLabels[row.profile], row.region].some((value) => String(value || "").toLowerCase().includes(text))));
      shown = rows;
      if (!rows.length) { $("gpu-table").replaceChildren(h("p", { class: "gpu-empty muted", text: fleet.rows.length ? "No GPU instances match these filters." : "No GPU instances found." })); return; }
      const head = h("thead", {}, h("tr", {}, ...["Instance", "GPU", "Type", "State", "Owner", "Account", "Avg CPU", "Priority"].map((label) => h("th", { scope: "col", text: label })), h("th", { scope: "col", class: "num", text: "Monthly" })));
      const body = h("tbody", {}, ...rows.map((row) => h("tr", {},
        h("th", { scope: "row" }, h("button", { type: "button", class: "gpu-link", text: row.name || row.resourceId, onclick: () => ctx.openResource(row.key) }), row.name ? h("div", { class: "gpu-id muted", text: row.resourceId }) : null),
        h("td", { text: row.model }),
        h("td", { text: row.instanceType || "—" }),
        h("td", {}, h("span", { class: "badge", text: row.state })),
        h("td", {}, ownerCell(row)),
        h("td", {}, ctx.accountBadge ? ctx.accountBadge(row.profile, { region: row.region }) : (accountLabels[row.profile] || row.profile) + " · " + row.region),
        h("td", {}, row.avgCpu === null ? h("span", { class: "muted", text: "—" }) : h("span", { class: row.idle ? "gpu-flag" : "", text: row.avgCpu + "%" })),
        h("td", { text: row.priority ? row.priority.replace("-", " ") : "—" }),
        h("td", { class: "num", text: row.state === "running" ? money(row.monthly) : "—" }))));
      $("gpu-table").replaceChildren(h("table", { "aria-label": "GPU instances: " + rows.length }, head, body));
    }
    function update(resources) { fleet = lib.gpuFleet(resources, 5); renderTiles(); renderModels(); renderTable(); }
    for (const id of ["gpu-filter", "gpu-idle-only", "gpu-running-only"]) $(id).addEventListener("input", () => { renderTable(); ctx.queryChanged?.(); });
    ctx.bindQuery?.({ q: "gpu-filter", idle: "gpu-idle-only", running: "gpu-running-only" }, renderTable);
    // The header's Notify on Webex covers the GPU instances these filters show.
    ctx.notifyTargets?.(() => shown.map((row) => row.key));
    ctx.onData((raw, resources) => update(resources));
    update(ctx.resources());
  },
};

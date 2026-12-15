export function renderEc2AwsTagControls(priorities) {
  const options = Object.entries(priorities).map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  return `<form id="awsPriorityForm" class="controls" hidden>
    <label>AWS Priority tag<select id="awsPriorityValue" required><option value="">Choose priority</option>${options}</select></label>
    <button id="reviewAwsPriority" type="submit">Review AWS tag change</button>
  </form>`;
}

export function renderEc2PowerDialog() {
  return `<dialog id="powerDialog" aria-labelledby="powerTitle" aria-describedby="powerImpact">
    <h2 id="powerTitle">Change instance power</h2>
    <p id="powerImpact" class="notice"></p>
    <div id="powerTarget" class="stop-target"></div>
    <form id="powerForm">
      <label class="notice">Type the instance ID to confirm<input id="powerConfirmation" autocomplete="off" spellcheck="false"></label>
      <p id="powerStatus" role="status" class="notice"></p>
      <div class="actions">
        <button id="closePower" type="button" autofocus>Cancel</button>
        <button id="powerLiveStatus" type="button" hidden>Check live status</button>
        <button id="confirmPower" class="stop-button" type="submit" disabled>Confirm</button>
      </div>
    </form>
  </dialog>`;
}

export function initializeEc2PowerControl({ enabled, getSelected, getBusy, route, readJson, priorities, onState }) {
  const byId = (id) => document.getElementById(id);
  const title = byId("powerTitle");
  const dialog = byId("powerDialog");
  const input = byId("powerConfirmation");
  const close = byId("closePower");
  const confirm = byId("confirmPower");
  const check = byId("powerLiveStatus");
  const status = byId("powerStatus");
  const targetField = byId("powerTarget");
  const impact = byId("powerImpact");
  let profiles = [];
  let tagging = false;
  let taggingTarget;
  let approval;
  let version = 0;
  let working = false;
  let outcome;

  async function request(body) {
    const response = await fetch(route("/api/power-request"), {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return (await readJson(response, "Power controls are unavailable.")).data;
  }
  function render() {
    const row = getSelected();
    for (const [id, state] of [["stopInstance", "running"], ["resumeInstance", "stopped"]]) {
      const button = byId(id);
      button.hidden = !row || row.state !== state || !profiles.includes(row.profile);
      button.disabled = working || getBusy();
    }
    const tagForm = byId("awsPriorityForm");
    const visible = tagging && row && profiles.includes(row.profile) && !["terminated", "shutting-down"].includes(row.state);
    tagForm.hidden = !visible;
    if (row?.instanceId !== taggingTarget) {
      taggingTarget = row?.instanceId;
      byId("awsPriorityValue").value = "";
    }
    byId("reviewAwsPriority").disabled = working || getBusy();
  }
  function reset() {
    if (dialog.open && !working) dialog.close();
  }
  async function open(action, priority) {
    const row = getSelected();
    if (!row || !profiles.includes(row.profile) || working) return;
    const current = ++version;
    const label = { stop: "Stop", resume: "Resume", tag: "Apply AWS Priority tag" }[action];
    const target = { profile: row.profile, accountId: row.accountId, region: row.region, instanceId: row.instanceId };
    approval = null;
    outcome = null;
    input.value = "";
    input.disabled = true;
    close.textContent = "Cancel";
    title.textContent = action === "tag" ? label + "?" : label + " instance?";
    confirm.textContent = action === "tag" ? "Apply tag" : "Confirm " + label.toLowerCase();
    confirm.disabled = true;
    confirm.hidden = false;
    check.hidden = true;
    impact.textContent = action === "stop"
      ? "Services on this instance will be interrupted. EBS storage remains, and temporary instance-store data can be lost."
      : action === "resume" ? "Starting this instance resumes compute charges. Its public IPv4 address may change."
        : "Set the EC2 Priority tag to " + priorities[priority] + ".";
    targetField.textContent = row.instanceId + " · " + row.accountId + " / " + row.region;
    status.textContent = "Verifying the live instance…";
    dialog.showModal();
    try {
      const reply = await request({ kind: "prepare", action, priority, ...target });
      if (!dialog.open || current !== version) return;
      if (reply.action !== action || Object.keys(target).some((key) => reply.target?.[key] !== target[key])) throw new Error("The confirmed target did not match the selected instance.");
      approval = reply;
      if (action === "tag") impact.textContent += " Current AWS value: " + (reply.previousPriority ?? "unset") + ".";
      const name = document.createElement("strong");
      name.textContent = reply.target.name;
      targetField.prepend(name);
      input.disabled = false;
      status.textContent = "The confirmation expires in two minutes.";
    } catch (error) {
      if (current === version) status.textContent = error.message;
    }
  }
  async function refresh() {
    const target = approval.target;
    const current = version;
    const row = await request({ kind: "status", ...target });
    if (current !== version || !dialog.open) return;
    if (!row || ["accountId", "region", "profile", "instanceId"].some((key) => row[key] !== target[key])) {
      throw new Error("AWS returned a different instance.");
    }
    onState(row);
    const prefix = outcome?.status === "accepted" ? "AWS accepted the request. "
      : "The submission outcome is unverified. ";
    status.textContent = prefix + (approval.action === "tag"
      ? "Live AWS Priority tag: " + (row.tags?.find((tag) => tag.key === "Priority")?.value || "unset") + "."
      : "Live state: " + row.state + ".");
  }
  async function refreshStatus() {
    check.disabled = true;
    try { await refresh(); }
    catch (error) { status.textContent = "Live state unavailable. " + error.message; }
    finally { check.disabled = false; }
  }
  byId("stopInstance").addEventListener("click", () => void open("stop"));
  byId("resumeInstance").addEventListener("click", () => void open("resume"));
  byId("awsPriorityForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const priority = byId("awsPriorityValue").value;
    if (tagging && Object.hasOwn(priorities, priority)) void open("tag", priority);
  });
  input.addEventListener("input", () => {
    confirm.disabled = !approval || input.value !== approval.target.instanceId || Date.parse(approval.expiresAt) <= Date.now();
  });
  byId("powerForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (confirm.disabled || !approval || working) return;
    working = true;
    confirm.disabled = true;
    input.disabled = true;
    close.disabled = true;
    render();
    status.textContent = "Submitting the confirmed request to AWS…";
    try {
      outcome = await request({ kind: "confirm", requestId: approval.requestId, confirmation: input.value });
      await refreshStatus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      working = false;
      close.disabled = false;
      close.textContent = "Close";
      close.focus();
      confirm.hidden = true;
      check.hidden = false;
      render();
    }
  });
  close.addEventListener("click", () => reset());
  check.addEventListener("click", () => void refreshStatus());
  dialog.addEventListener("cancel", (event) => { if (working) event.preventDefault(); });
  dialog.addEventListener("close", () => { version += 1; approval = null; });
  async function discover() {
    if (!enabled) return;
    try {
      const capability = await request({ kind: "capability" });
      if (Array.isArray(capability?.profiles)) profiles = capability.profiles;
      tagging = capability?.tagging === true;
    } catch {
      profiles = [];
    }
    render();
  }
  return { render, discover, reset, working: () => working };
}

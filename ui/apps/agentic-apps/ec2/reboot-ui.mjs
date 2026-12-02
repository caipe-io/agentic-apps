export function renderEc2RebootDialog() {
  return `<dialog id="rebootDialog" aria-labelledby="rebootTitle" aria-describedby="rebootDescription">
    <h1 id="rebootTitle">Reboot instance?</h1>
    <p id="rebootDescription" class="notice">This restarts the operating system and interrupts workloads and connections. A successful request does not confirm application recovery.</p>
    <p id="rebootTarget" class="stop-target"></p>
    <p id="rebootHint" class="small muted">Review the live instance and type its exact ID. Confirmation expires after two minutes.</p>
    <label for="rebootConfirmation">Instance ID</label><input id="rebootConfirmation" aria-describedby="rebootHint" spellcheck="false">
    <p id="rebootStatus" role="status" class="notice"></p>
    <div class="actions"><form method="dialog"><button type="submit" autofocus>Close</button></form><button id="confirmReboot" type="button" disabled>Confirm reboot</button></div>
  </dialog>`;
}

/** Serialized into the dashboard; all data and text stay outside HTML sinks. */
export function initializeEc2RebootControl({ enabled, getSelected, getBusy, route, readJson, onOutcome, matchesOwner }) {
  const byId = (id) => document.getElementById(id);
  const dialog = byId("rebootDialog");
  const button = byId("rebootInstance");
  const confirmation = byId("rebootConfirmation");
  const submit = byId("confirmReboot");
  let capability;
  let approval;
  let busy = false;
  let version = 0;
  let expiryTimer;
  const setStatus = (text) => { byId("rebootStatus").textContent = text; };
  function render() {
    const row = getSelected();
    button.hidden = !enabled || !capability?.allowed || row?.state !== "running" || !capability.profiles.includes(row?.profile) || !matchesOwner(row.tags, capability.ownershipTags);
    button.disabled = getBusy() || busy;
    if (approval && !busy && (row?.instanceId !== approval.target.instanceId || row.accountId !== approval.target.accountId || row.region !== approval.target.region)) dialog.close();
  }
  async function request(input) {
    const response = await fetch(route("/api/reboot-request"), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    return (await readJson(response, "Instance reboot request failed")).data;
  }
  function updateSubmit() {
    submit.disabled = busy || !approval || Date.parse(approval.expiresAt) <= Date.now() || confirmation.value !== approval.target.instanceId;
  }
  button.addEventListener("click", async () => {
    const row = getSelected();
    if (!row || button.hidden || busy) return;
    const current = ++version;
    approval = null; confirmation.value = ""; confirmation.disabled = false; updateSubmit();
    byId("rebootTarget").textContent = row.instanceId + " · " + row.profile + " · " + row.accountId + " · " + row.region;
    setStatus("Checking your ownership and the live instance…");
    dialog.showModal();
    try {
      const result = await request({ kind: "prepare", profile: row.profile, region: row.region, instanceId: row.instanceId });
      if (current !== version || !dialog.open) return;
      if (result.target?.instanceId !== row.instanceId || result.target.accountId !== row.accountId || result.target.profile !== row.profile || result.target.region !== row.region) throw new Error("The instance identity changed. Close and review it again.");
      approval = result;
      byId("rebootTarget").textContent = [result.target.name, row.instanceId, row.profile, row.accountId, row.region, result.target.instanceType].join(" · ");
      setStatus("Ownership verified. Review the instance before confirming.");
      expiryTimer = setTimeout(() => { updateSubmit(); setStatus("Confirmation expired. Close and review the instance again."); }, Math.max(0, Date.parse(result.expiresAt) - Date.now()));
      updateSubmit();
    } catch (error) { if (current === version) setStatus(error.message); }
  });
  confirmation.addEventListener("input", updateSubmit);
  dialog.addEventListener("close", () => { version++; approval = null; clearTimeout(expiryTimer); dialog.returnValue = ""; });
  submit.addEventListener("click", async () => {
    updateSubmit();
    if (submit.disabled) return;
    const current = version;
    const input = { kind: "confirm", requestId: approval.requestId, confirmation: confirmation.value };
    busy = true; confirmation.disabled = true; clearTimeout(expiryTimer); updateSubmit(); render();
    setStatus("Submitting the reboot request. You may close this dialog; closing does not cancel a submitted request.");
    let message;
    try {
      const result = await request(input);
      if (result.status !== "accepted" || result.requestId !== input.requestId) throw new Error("Reboot response could not be verified.");
      message = result.message + (result.awsRequestId ? " AWS request: " + result.awsRequestId : "");
    } catch (error) { message = error.message + " Check the instance before requesting another reboot. This action is never retried automatically."; }
    finally { busy = false; approval = null; updateSubmit(); render(); }
    if (current === version) setStatus(message);
    onOutcome(message);
  });
  if (enabled) void (async () => {
    try {
      const response = await fetch(route("/api/reboot-capability"), { credentials: "same-origin" });
      const result = await readJson(response, "Reboot capability unavailable");
      if (result.data?.allowed && Array.isArray(result.data.profiles) && Array.isArray(result.data.ownershipTags)) capability = result.data;
    } catch { console.warn("[ec2] Reboot capability unavailable; action remains disabled."); }
    render();
  })();
  return { render };
}

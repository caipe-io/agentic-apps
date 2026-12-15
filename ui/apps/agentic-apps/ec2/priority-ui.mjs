export function renderEc2PriorityPanel(priorities) {
  const options = Object.entries(priorities).map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  return `<section class="panel priority-panel" aria-labelledby="priorityTitle">
    <div class="row"><div><h3 id="priorityTitle">Workload priority</h3><p id="priorityEvidence" class="small muted"></p></div>
    <button id="reviewPriority" type="button">Review with EC2 Agent</button></div>
    <p id="priorityReviewStatus" class="small muted" role="status"></p>
    <section id="priorityReview" class="priority-review" aria-labelledby="priorityRecommendation" hidden>
      <h4 id="priorityRecommendation"></h4><ul id="priorityObservations"></ul><p id="priorityNextCheck"></p>
    </section>
    <p id="priorityAccess" class="small muted"></p>
    <form id="priorityForm" class="controls" hidden>
      <div class="priority-field"><label for="priorityValue">Priority</label><select id="priorityValue"><option value="">Unclassified</option>${options}</select></div>
      <button id="savePriority" class="primary" type="submit" disabled>Save priority</button>
    </form>
    <p id="prioritySaveStatus" class="small" role="status"></p>
  </section>`;
}

export function initializeEc2PriorityControl({
  priorities, signalFor, reviewInstance, getSelected, instanceKey, route, readJson, onSave,
}) {
  const element = (id) => document.getElementById(id);
  const text = (id, value) => { element(id).textContent = value; };
  const select = element("priorityValue");
  const saveButton = element("savePriority");
  const targetFor = ({ profile, accountId, region, instanceId }) => ({ profile, accountId, region, instanceId });
  let editorAccess = "unknown";
  let currentInstance;
  let revision;
  let review;
  let saving = false;
  let saveBlocked = false;

  function postPriority(input) {
    return fetch(route("/api/workload-priority"), {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  }

  async function checkEditorAccess() {
    editorAccess = "checking";
    try {
      const response = await postPriority({ kind: "capability" });
      if (response.ok) editorAccess = "allowed";
      else if ([401, 403].includes(response.status)) editorAccess = "denied";
      else editorAccess = "unavailable";
    } catch {
      editorAccess = "unavailable";
    }
    render();
  }

  function render() {
    const row = getSelected();
    const id = row ? instanceKey(row) : null;
    const rowRevision = row?.workloadPriority?.revision ?? null;
    if (id !== currentInstance) {
      currentInstance = id;
      review?.abort();
      review = null;
      element("priorityReview").hidden = true;
      text("priorityReviewStatus", "");
      text("prioritySaveStatus", "");
      saveBlocked = false;
    }
    if (!row) return;
    const currentValue = row.workloadPriority?.value ?? "";
    if (select.dataset.instance !== id || revision !== rowRevision) {
      select.dataset.instance = id;
      select.value = currentValue;
      revision = rowRevision;
      saveBlocked = false;
    }
    const label = priorities[currentValue];
    const hint = signalFor(row);
    text("priorityEvidence", (label ? "Confirmed priority: " + label + "." : row.priorityStatus === "unavailable"
      ? "Confirmed priority unavailable." : "No confirmed priority.") + (hint ? " " + hint : ""));
    element("reviewPriority").disabled = Boolean(review);
    if (row.priorityStatus === "ready" && editorAccess === "unknown") void checkEditorAccess();
    const allowed = row.priorityStatus === "ready" && editorAccess === "allowed";
    element("priorityForm").hidden = !allowed;
    text("priorityAccess", row.priorityStatus !== "ready" || editorAccess === "unavailable"
      ? "Shared priority labels are currently unavailable."
      : editorAccess === "denied" ? "Your app access permits viewing priority labels." : "");
    select.disabled = saving || saveBlocked;
    saveButton.disabled = !allowed || saving || saveBlocked || currentValue === select.value;
  }

  select.addEventListener("change", render);
  element("priorityForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const row = getSelected();
    if (!row || saveButton.disabled) return;
    const id = instanceKey(row);
    const submittedRevision = revision;
    const priority = select.value || null;
    saving = true;
    text("prioritySaveStatus", "Saving priority…");
    render();
    try {
      const response = await postPriority({ ...targetFor(row), priority, revision: submittedRevision });
      if (response.status === 409 && currentInstance === id) saveBlocked = true;
      const result = await readJson(response, "Could not save priority.");
      onSave(id, submittedRevision, result.data);
      if (currentInstance === id) text("prioritySaveStatus", priority ? "Saved " + priorities[priority] + "." : "Priority cleared.");
    } catch (error) {
      if (currentInstance === id) text("prioritySaveStatus", error.message);
    } finally {
      saving = false;
      render();
    }
  });

  element("reviewPriority").addEventListener("click", async () => {
    const row = getSelected();
    if (!row || review) return;
    const controller = new AbortController();
    review = controller;
    const { signal } = controller;
    element("priorityReview").hidden = true;
    text("priorityReviewStatus", "Checking AWS evidence for this instance…");
    render();
    try {
      const assessment = await reviewInstance(row, signal);
      if (signal.aborted) return;
      const recommendation = priorities[assessment.recommendation];
      text("priorityRecommendation", recommendation ? "Agent suggestion: " + recommendation : "Agent suggestion: Insufficient evidence");
      element("priorityObservations").replaceChildren(...assessment.observations.map((observation) => {
        const item = document.createElement("li");
        item.textContent = observation;
        return item;
      }));
      text("priorityNextCheck", "Next check: " + assessment.nextCheck);
      element("priorityReview").hidden = false;
      text("priorityReviewStatus", "Review complete.");
    } catch (error) {
      if (!signal.aborted) text("priorityReviewStatus", error.message);
    } finally {
      if (review === controller) {
        review = null;
        render();
      }
    }
  });
  return { render };
}


export async function runEc2PriorityReview(row, signal, { requestPlan, invoke, validateReview }) {
  const { profile, accountId, region, instanceId } = row;
  const plan = await requestPlan({ kind: "priority", profile, accountId, region, instanceId }, signal);
  if (["profile", "accountId", "region", "instanceId"].some((key) => plan.scope?.[key] !== row[key])) {
    throw new Error("The prepared review target does not match the selected instance.");
  }
  const result = await invoke({
    agentId: plan.agentId, appId: "ec2", title: "EC2 workload priority review",
    message: plan.prompt, signal,
    clientContext: { dashboardKind: "ec2-priority-review", scope: plan.scope, requestId: plan.requestId, response_format: plan.responseFormat },
  });
  if (result.mock) throw new Error("Live AWS evidence is unavailable in this preview.");
  if (result.structured_output_schema_id && result.structured_output_schema_id !== plan.responseFormat.schema_id) {
    throw new Error("The EC2 agent returned a different response format.");
  }
  return validateReview(result.structured_output ?? result.content, plan);
}

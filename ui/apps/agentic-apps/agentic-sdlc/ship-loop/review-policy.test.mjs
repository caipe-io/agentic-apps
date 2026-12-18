import { pullNumber } from "./src/lib/agentic-sdlc/review-target.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CONFORMANCE_SKILL, CONFORMANCE_SKILL_FILE, canRepairReviewSkill, reviewWorkspaceLink, reviewPrompt, reviewSystem, REVIEW_TOOLS, REVIEW_APP_TOOLS } from "./src/lib/agentic-sdlc/review-policy.ts";

const reviewerPolicies = [
  CONFORMANCE_SKILL,
  reviewSystem("example/repository"),
  reviewPrompt("example/repository", "review-task"),
];

test("the scanned file has a manifest while model prompts contain only the review instructions", () => {
  const [manifest, body] = CONFORMANCE_SKILL_FILE.split("\n---\n\n");
  assert.match(manifest, /^---\nname: sdlc-pr-conformance\ndescription: [^\n]+\nlicense: Apache-2\.0$/);
  assert.equal(body, CONFORMANCE_SKILL);
  for (const prompt of reviewerPolicies) assert.ok(!prompt.includes(manifest));
});

test("only an unscanned, unchanged template without an agent or task can be repaired", () => {
  const legacy = { skill_content: CONFORMANCE_SKILL, scan_status: "unscanned" };
  assert.equal(canRepairReviewSkill({}, legacy), true);
  for (const binding of [{ agent_id: "agent" }, { task_id: "task" }])
    assert.equal(canRepairReviewSkill(binding, legacy), false);
  for (const scan_status of ["passed", "failed", "blocked", undefined])
    assert.equal(canRepairReviewSkill({}, { ...legacy, scan_status }), false);
  for (const skill_content of [CONFORMANCE_SKILL_FILE, CONFORMANCE_SKILL + "custom", undefined])
    assert.equal(canRepairReviewSkill({}, { ...legacy, skill_content }), false);
});

test("an unconfigured workspace adds no link", () => {
  assert.equal(reviewWorkspaceLink(undefined, "example/repo"), "");
  assert.equal(reviewWorkspaceLink("  ", "example/repo"), "");
});

test("the workspace footer selects the reviewed repository and preserves Markdown parentheses", () => {
  const url = "https://review.example.test/apps/review(workspace)";
  assert.equal(
    reviewWorkspaceLink(url, "example/Repo.name-1"),
    `🔎 [Open in Agentic SDLC](<${url}?repo=example%2FRepo.name-1>)`,
  );
});

test("workspace links reject non-HTTPS URLs, credentials and private URL parameters", () => {
  for (const url of [
    "javascript:alert(1)",
    "http://review.example.test/",
    "https://user:password@review.example.test/",
    "https://review.example.test/?token=example",
    "https://review.example.test/?repo=other%2Frepo",
    "https://review.example.test/#secret",
    "not a URL",
  ]) assert.throws(() => reviewWorkspaceLink(url, "example/repo"));
});


test("reviewers have scoped runtime tools instead of general GitHub writes", () => {
  assert.deepEqual(REVIEW_APP_TOOLS, ["sdlc_review_plan", "sdlc_submit_review"]);
  assert.deepEqual(REVIEW_TOOLS.filter(name => /comment|write|create|update/.test(name)), []);
  for (const policy of reviewerPolicies) {
    assert.match(policy, /sdlc_review_plan before inspection/);
    assert.match(policy, /sdlc_submit_review once after complete inspection, including quiet heads/);
    assert.match(policy, /Account for every open key exactly once/);
    assert.doesNotMatch(policy, /update_issue_comment|pull_request_review_write|add_issue_comment/);
  }
});

test("inline suggestions replace only a safe, verified right-side range", () => {
  for (const policy of reviewerPolicies) {
    assert.match(policy, /🎯 Functional Correctness.*⚡ Quick win/);
    assert.match(policy, /one contiguous RIGHT-side range.*startLine with side RIGHT/);
    assert.ok(policy.includes("```suggestion"));
    assert.match(policy, /full replacement for exactly that range with correct indentation/);
    assert.match(policy, /Never apply it.*LEFT-side or ambiguous anchors.*prose instead/);
  }
});

test("manual re-review inspects an already reviewed commit without repeating public results", () => {
  const prompt = reviewPrompt("example/repository", "review-task");
  assert.match(prompt, /caipe-pr-manual-review-policy:v1/);
  assert.match(prompt, /_caipe_manual_request.source=authenticated_ui/);
  assert.match(prompt, /If the head changed, record skipped/);
  assert.match(prompt, /inspect the full source again even on the same head/);
  assert.match(prompt, /same head can publish only new distinct findings/);
});

test("gateway methods replace inline method copies without weakening publication guards", async () => {
  const { CONFORMANCE_SKILL } = await import("./src/lib/agentic-sdlc/review-policy.ts");
  for (const prompt of [CONFORMANCE_SKILL, reviewSystem("example/repository"), reviewPrompt("example/repository", "task")]) {
    assert.doesNotMatch(prompt, /caipe-pr-review-methods:v1|Discovery pass \(adapted from/);
    assert.doesNotMatch(prompt, /Privately inventory every changed file/);
    assert.match(prompt, /read all five original method entry files/);
    assert.match(prompt, /do not fall back to an old inline method copy/i);
    assert.match(prompt, /modified, missing or blocked pinned packages fail closed/i);
    assert.match(prompt, /Incomplete inspection is not a clean result/);
    assert.match(prompt, /at most five new inline findings/);
  }
});


test("skills replace the legacy methodology in all runtime prompt copies", async () => {
  const { CONFORMANCE_SKILL } = await import("./src/lib/agentic-sdlc/review-policy.ts");
  for (const prompt of [CONFORMANCE_SKILL, reviewSystem("example/repository"), reviewPrompt("example/repository", "task")]) {
    assert.doesNotMatch(prompt, /caipe-pr-inspection-policy:v2/);
    assert.doesNotMatch(prompt, /Focus on two kinds of actionable findings/);
    assert.match(prompt, /caipe-pr-review-runtime:v3/);
    assert.match(prompt, /caipe-pr-gateway-skills:v2/);
    assert.match(prompt, /code search is discovery/);
  }
});


test("a completed source review with missing current-head verification is incomplete", async () => {
  const { CONFORMANCE_SKILL, REVIEW_VERDICT_POLICY } = await import("./src/lib/agentic-sdlc/review-policy.ts");
  for (const policy of [CONFORMANCE_SKILL, reviewSystem("example/repository"), reviewPrompt("example/repository", "task")]) {
    assert.equal(policy.split(REVIEW_VERDICT_POLICY).length, 2);
    assert.match(policy, /Inspect check runs and commit status for the exact reviewed SHA/);
    assert.match(policy, /Pending, failed, skipped, missing, or stale required evidence must never yield no_findings/);
    assert.match(policy, /Checks that are optional or inapplicable to this PR do not block no_findings/);
    assert.match(policy, /Use findings when concrete actionable issues are verified, including earlier findings that still apply/);
    assert.match(policy, /verification=incomplete/);
    assert.match(policy, /In task history, record the security and code-style criteria that matter/);
    assert.match(policy, /equivalent rebases and CI alone never justify updates/);
  }
});

test("the walkthrough explains verified changes and inline comments require evidence", () => {
  for (const prompt of reviewerPolicies) {
    assert.match(prompt, /walkthrough one or two sentences.*what changed/);
    assert.match(prompt, /fallback behavior or rollout dependency and when it applies/);
    assert.match(prompt, /diff and source at the reviewed SHA/);
    assert.match(prompt, /Omit unsupported details.*PR description/);
    assert.match(prompt, /Keep the summary under 120 words/);
    assert.match(prompt, /Each finding needs a concrete trigger, changed code that causes the problem, observable impact and a minimal fix/);
  }
});

test("prior findings and attribution survive the handoff to the runtime", () => {
  for (const prompt of reviewerPolicies) {
    assert.match(prompt, /Do not call a finding fixed because its thread is resolved or outdated/);
    assert.match(prompt, /If an earlier finding cannot be rechecked.*incomplete privately/);
    assert.match(prompt, /Never infer skill use or discovery/);
    assert.match(prompt, /Every listed method must also appear in that review's used array/);
    assert.match(prompt, /not proof of a separate skill invocation/);
    assert.match(prompt, /Do not supply hidden markers or backfill old reports/);
  }
});

test("review layouts reserve alerts for real dependencies and keep routine updates private", () => {
  for (const policy of reviewerPolicies) {
    assert.match(policy, /level-three action heading/);
    assert.match(policy, /> \[!IMPORTANT\]\n> 🚀/);
    assert.match(policy, /Omit the alert when it does not apply/);
    assert.match(policy, /compact Markdown table grouping related paths by behavior/);
    assert.match(policy, /documentation explaining existing behavior.*Omit change entirely/);
  }
});

test("only one positive decimal PR number can trigger direct lookup", () => {
  assert.equal(pullNumber(new URLSearchParams("repo=example%2Frepo")), null);
  assert.equal(pullNumber(new URLSearchParams("pr=42")), 42);
  for (const query of ["pr=0", "pr=-1", "pr=01", "pr=1e3", "pr=4&pr=5", "pr=", "pr=12345678901"])
    assert.equal(pullNumber(new URLSearchParams(query)), 0);
});

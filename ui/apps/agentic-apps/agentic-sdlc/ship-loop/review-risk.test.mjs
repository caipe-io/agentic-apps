import assert from "node:assert/strict";
import test from "node:test";
import { readReviewCi } from "./src/lib/agentic-sdlc/review-ci.mjs";
import { mergeRiskSummary } from "./src/lib/agentic-sdlc/review-risk.mjs";

const file = (filename, changes = 2) => ({
  filename, status: "modified", additions: 1, deletions: 1, changes, patch: "@@ -1 +1 @@\n-old\n+new",
});

test("risk reflects the diff, findings, and CI independently of GitHub approval", () => {
  assert.match(mergeRiskSummary([file("docs/example.md")], "complete", 0, "passing"),
    /Merge risk 1\/5 · Minimal.*documentation-only changes.*no failures in reported CI/);
  const deploy = { ...file("docs/example.md", 500), previous_filename: "terraform/example.tf", status: "renamed" };
  assert.match(mergeRiskSummary([deploy], "complete", 1, "failing"),
    /Merge risk 5\/5 · Very high.*1 unresolved finding.*CI or deployment changes.*500 changed lines.*CI reports a failure/);
  assert.match(mergeRiskSummary([file("src/example.ts")], "incomplete", 1, "pending"),
    /Merge risk · Unrated.*1 unresolved finding.*CI checks are pending/);
});

test("CI reading uses the exact head and withholds a pass for missing or partial evidence", async () => {
  const head = "a".repeat(40);
  const scope = { owner: "example", repo: "repo", head };
  const run = { head_sha: head, status: "completed", conclusion: "success" };
  const status = { state: "success" };
  const checks = { total_count: 1, check_runs: [run] };
  const statuses = { sha: head, total_count: 1, statuses: [status] };
  const client = {
    checks: { listForRef: async ({ ref, filter }) => {
      assert.equal(ref, head);
      assert.equal(filter, "latest");
      return { data: checks };
    } },
    repos: { getCombinedStatusForRef: async ({ ref }) => {
      assert.equal(ref, head);
      return { data: statuses };
    } },
  };

  assert.equal(await readReviewCi(client, scope), "passing");
  checks.total_count = 101;
  assert.equal(await readReviewCi(client, scope), "unavailable");
  run.conclusion = "failure";
  assert.equal(await readReviewCi(client, scope), "failing");
  run.head_sha = "b".repeat(40);
  assert.equal(await readReviewCi(client, scope), "unavailable");
  status.state = "pending";
  assert.equal(await readReviewCi(client, scope), "pending");
  status.state = "failure";
  assert.equal(await readReviewCi(client, scope), "failing");
  statuses.sha = "c".repeat(40);
  assert.equal(await readReviewCi(client, scope), "unavailable");
});

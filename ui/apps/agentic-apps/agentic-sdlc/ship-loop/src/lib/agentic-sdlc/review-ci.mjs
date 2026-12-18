const failingConclusions = new Set([
  "failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale",
]);

/** @param {string | null} conclusion */
export function githubCheckFailed(conclusion) {
  return failingConclusions.has(conclusion ?? "");
}

/** @typedef {"passing" | "failing" | "pending" | "unreported" | "unavailable"} ReviewCi */

/**
 * @param {import("@octokit/rest").Octokit} client
 * @param {{owner: string, repo: string, head: string}} scope
 * @returns {Promise<ReviewCi>}
 */
export async function readReviewCi(client, { owner, repo, head }) {
  const ref = { owner, repo, ref: head, per_page: 100, request: { signal: AbortSignal.timeout(4000) } };
  const [checkResult, statusResult] = await Promise.allSettled([
    client.checks.listForRef({ ...ref, filter: "latest" }),
    client.repos.getCombinedStatusForRef(ref),
  ]);
  const checks = checkResult.status === "fulfilled" ? checkResult.value.data : undefined;
  const combined = statusResult.status === "fulfilled" && statusResult.value.data.sha === head
    ? statusResult.value.data
    : undefined;
  const runs = checks?.check_runs.filter(run => run.head_sha === head) ?? [];
  const statuses = combined?.statuses ?? [];

  // A confirmed failure on the reviewed head remains evidence when another
  // response is unavailable, but a partial result cannot support a pass.
  if (runs.some(run => githubCheckFailed(run.conclusion)) ||
    statuses.some(status => status.state === "failure" || status.state === "error")) return "failing";
  if (runs.some(run => run.status !== "completed") ||
    statuses.some(status => status.state === "pending")) return "pending";
  if (!checks || !combined || checks.total_count !== runs.length ||
    combined.total_count !== statuses.length) return "unavailable";
  if (runs.some(run => run.conclusion === "success") ||
    statuses.some(status => status.state === "success")) return "passing";
  return "unreported";
}

let fixture;
export function setFixture(value) {
  fixture = value;
}
export function reviewBindings() {
  return { findOne: async () => fixture.binding };
}
export async function getCollection(name) {
  if (name !== "sdlc_pr_review_state" || fixture.stateUnavailable)
    throw new Error("Review state unavailable");
  return { find: ({ _id, pending }) => ({
    toArray: async () => (fixture.states ?? []).filter(row =>
      _id.$in.includes(row._id) && (!pending || !Object.hasOwn(row, "pending"))),
  }) };
}
export async function getGitHubAccessToken() {
  return "fixture-token-no-network";
}
export class Octokit {
  users = { getAuthenticated: async () => ({ data: { login: "viewer" } }) };
  pulls = {
    get: async ({ pull_number }) => {
      if (pull_number !== fixture.pr.number) throw new Error("missing pull request");
      return { data: fixture.pr };
    },
    list: async () => ({ data: fixture.list ?? [fixture.pr] }),
    listReviews: async () => ({ data: fixture.reviews }),
    listReviewComments: async () => ({ data: fixture.comments }),
  };
  checks = {
    listForRef: async () => ({ data: { check_runs: [], total_count: 0 } }),
  };
  repos = { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }) };
}

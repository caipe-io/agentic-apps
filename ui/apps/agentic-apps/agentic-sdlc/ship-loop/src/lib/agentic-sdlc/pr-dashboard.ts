import {
  reviewSkillReport,
  findingSkillReport,
  stripSkillMetadata,
} from "./review-skills.mjs";
import { docsApprovalMarker } from "./review-approval.mjs";
import { githubCheckFailed } from "./review-ci.mjs";
import { reviewStateId, reviewWriteKey } from "./review-target.mjs";
import { reviewBindings } from "./review-bindings";
import type { ReviewState } from "./review-runtime";
import { getCollection } from "@/lib/mongodb";
import { Octokit } from "@octokit/rest";
import { getGitHubAccessToken } from "./agentic-sdlc-auth";

export type PrDashboardItem = {
  number: number;
  title: string;
  url: string;
  author: string;
  labels: string[];
  requested_reviewers: string[];
  reviewed_by: string[];
  agent_review: {
    status:
      | "no_findings"
      | "findings"
      | "incomplete"
      | "reviewed"
      | "stale"
      | "not_reviewed"
      | "unverified"
      | "unknown";
    url: string | null;
    quiet?: boolean;
    skills: ReturnType<typeof reviewSkillReport>;
  };
  state: string;
  draft: boolean;
  head_sha: string;
  updated_at: string;
  ci: {
    status: string;
    checks: Array<{
      name: string;
      status: string;
      conclusion: string | null;
      url: string | null;
    }>;
  };
  review_status: string;
  reviews: Array<{
    author: string;
    state: string;
    head_sha: string;
    current_head: boolean;
    review_key: string | null;
    url: string;
    task_id: string | null;
    body: string;
    body_truncated: boolean;
    submitted_at: string | null;
    skills: ReturnType<typeof reviewSkillReport> | null;
  }>;
  comments: Array<{
    id: number;
    author: string;
    body: string;
    path: string;
    line: number | null;
    outdated: boolean;
    url: string;
    skills: ReturnType<typeof findingSkillReport> | null;
  }>;
  missing_signals: string[];
};
export async function getPrDashboard(
  req: Request,
  owner: string,
  repo: string,
  state: "open" | "closed" | "all" = "open",
  number: number | null = null,
) {
  const token = await getGitHubAccessToken(req);
  const client = new Octokit({
    auth: token,
    baseUrl: process.env.AGENTIC_SDLC_GITHUB_API_URL,
    request: { timeout: 10000 },
  });
  // Identity comes from the caller's connected GitHub token, never browser input.
  const viewer = await client.users.getAuthenticated().then(
    ({ data }) => data.login,
    () => null,
  );
  const trustedReviewers = new Set(
    (process.env.AGENTIC_SDLC_REVIEWER_LOGINS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const trustedTasks = new Set(
    (process.env.AGENTIC_SDLC_REVIEW_TASK_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  // A linked PR may be closed or outside the latest dashboard page.
  const pulls = number
    ? [(await client.pulls.get({ owner, repo, pull_number: number })).data]
    : (await client.pulls.list({
        owner, repo, state, sort: "updated", direction: "desc", per_page: 20,
      })).data;
  const binding = pulls.length
    ? await (
        await reviewBindings()
      ).findOne({ repo_id: String(pulls[0].base.repo.id) })
    : null;
  const stateId = (pr: (typeof pulls)[number]) =>
    binding?.state === "enabled" && binding.runtime_version === 1 &&
    binding.task_id && binding.github_user_id && binding.binding_key &&
    binding.repo_id === String(pr.base.repo.id)
      ? reviewStateId(binding.repo_id, binding.binding_key, binding.task_id, binding.github_user_id, pr.number)
      : null;
  const stateIds = pulls.map(stateId).filter((id): id is string => id !== null);
  const reviewStates = new Map<string, NonNullable<ReviewState["completed"]>>();
  let stateUnavailable = false;
  if (stateIds.length) {
    try {
      const states = await getCollection<ReviewState>("sdlc_pr_review_state");
      const rows = await states.find({
        _id: { $in: stateIds }, pending: { $exists: false },
      }, { projection: {
        "completed.snapshot.head": 1, "completed.snapshot.base": 1,
        "completed.verdict": 1, "completed.published.head": 1,
      } }).toArray();
      for (const row of rows)
        if (row.completed) reviewStates.set(row._id, row.completed);
    } catch {
      stateUnavailable = true;
    }
  }
  const items: PrDashboardItem[] = [];
  for (let offset = 0; offset < pulls.length; offset += 3) {
    items.push(
      ...(await Promise.all(
        pulls.slice(offset, offset + 3).map(async (pr) => {
          const [reviewResult, checkResult, statusResult, commentResult] =
            await Promise.allSettled([
              client.pulls.listReviews({
                owner,
                repo,
                pull_number: pr.number,
                per_page: 100,
              }),
              client.checks.listForRef({
                owner,
                repo,
                ref: pr.head.sha,
                per_page: 100,
                filter: "latest",
              }),
              client.repos.getCombinedStatusForRef({
                owner,
                repo,
                ref: pr.head.sha,
                per_page: 100,
              }),
              client.pulls.listReviewComments({
                owner,
                repo,
                pull_number: pr.number,
                sort: "created",
                direction: "desc",
                per_page: 30,
              }),
            ]);
          const missing: string[] = [];
          const id = stateId(pr);
          if (id && stateUnavailable) missing.push("agent review state");
          if (reviewResult.status === "rejected") missing.push("reviews");
          if (checkResult.status === "rejected") missing.push("checks");
          if (statusResult.status === "rejected")
            missing.push("commit statuses");
          if (commentResult.status === "rejected")
            missing.push("inline comments");
          const reviews =
            reviewResult.status === "fulfilled" ? reviewResult.value.data : [];
          const checks =
            checkResult.status === "fulfilled"
              ? checkResult.value.data.check_runs
              : [];
          const statuses =
            statusResult.status === "fulfilled"
              ? statusResult.value.data.statuses
              : [];
          const comments =
            commentResult.status === "fulfilled"
              ? commentResult.value.data
              : [];
          const taskMarker = (r: (typeof reviews)[number]) => {
            const match = (r.body || "").match(
              /<!-- caipe-pr-review:task=([a-zA-Z0-9_-]+);head=([a-f0-9]{40}) -->/,
            );
            return match && match[2] === r.commit_id ? match : null;
          };
          const isTrustedAgent = (r: (typeof reviews)[number]) => {
            const marker = taskMarker(r);
            if (
              marker &&
              binding?.task_id === marker[1] &&
              binding.github_login.toLowerCase() ===
                (r.user?.login || "").toLowerCase()
            )
              return true;
            return Boolean(
              marker &&
                trustedReviewers.has((r.user?.login || "").toLowerCase()) &&
                trustedTasks.has(marker[1]),
            );
          };
          const isPilotApproval = (r: (typeof reviews)[number]) => {
            const marker = taskMarker(r);
            return Boolean(marker && ["APPROVED", "DISMISSED"].includes(r.state) &&
              r.body?.includes(docsApprovalMarker(marker[1], marker[2])));
          };
          const skillContext = (r: (typeof reviews)[number] | undefined) => ({
            trusted: Boolean(
              r &&
                isTrustedAgent(r) &&
                (r.state === "COMMENTED" || (r.state === "APPROVED" && isPilotApproval(r))) &&
                ((r.body || "").match(/<!-- caipe-pr-review:task=/g) || [])
                  .length === 1,
            ),
            taskId: r ? taskMarker(r)?.[1] || null : null,
            headSha: r?.commit_id || "",
          });
          // Keep non-agent GitHub decisions distinct from COMMENT-only agent reports and
          // from approvals on an older head. A dismissed decision revokes it.
          const latestByReviewer = new Map<string, string>();
          for (const r of reviews)
            if (
              r.user?.login &&
              !taskMarker(r) &&
              r.state !== "PENDING" &&
              r.state !== "COMMENTED"
            )
              latestByReviewer.set(
                r.user.login,
                r.commit_id === pr.head.sha ? r.state : "STALE",
              );
          const decisions = [...latestByReviewer.values()];
          const reviewStatus =
            reviewResult.status === "rejected" || reviews.length === 100
              ? "unknown"
              : decisions.includes("CHANGES_REQUESTED")
                ? "changes requested"
                : decisions.includes("APPROVED")
                  ? "approved review present"
                  : reviews.some(
                        (r) =>
                          !taskMarker(r) &&
                          r.commit_id === pr.head.sha &&
                          r.state === "COMMENTED",
                      )
                    ? "commented on current head"
                    : "awaiting review";
          const submittedAgentReviews = reviews.filter(
            (r) =>
              taskMarker(r) && r.state !== "PENDING" && r.state !== "DISMISSED",
          );
          const trustedAgentReviews =
            submittedAgentReviews.filter(isTrustedAgent);
          const latestAgent = trustedAgentReviews
            .filter((r) => r.commit_id === pr.head.sha)
            .at(-1);
          let agentStatus: PrDashboardItem["agent_review"]["status"] =
            reviewResult.status === "rejected" || reviews.length === 100
              ? "unknown"
              : latestAgent
                ? "reviewed"
                : trustedAgentReviews.length
                  ? "stale"
                  : submittedAgentReviews.length
                    ? "unverified"
                    : "not_reviewed";
          if (latestAgent && reviews.length < 100) {
            const marker = taskMarker(latestAgent)!;
            const verdicts = [
              ...(latestAgent.body || "").matchAll(
                /<!-- caipe-pr-verdict:v1;task=([a-zA-Z0-9_-]+);head=([a-f0-9]{40});result=(no_findings|findings|incomplete) -->/g,
              ),
            ];
            // Never infer clearance from prose, review presence, or a green CI.
            if (
              verdicts.length === 1 &&
              verdicts[0][1] === marker[1] &&
              verdicts[0][2] === pr.head.sha
            )
              agentStatus = verdicts[0][3] as
                | "no_findings"
                | "findings"
                | "incomplete";
          }
          const completed = id ? reviewStates.get(id) : undefined;
          // Only the bound runtime can persist a completed quiet review. Match
          // both sides of the reviewed diff and keep published history separate.
          const quiet = !latestAgent &&
            completed?.snapshot.head === pr.head.sha &&
            completed.snapshot.base === pr.base.sha &&
            Boolean(completed.published && completed.published.head !== pr.head.sha);
          if (quiet) agentStatus = completed.verdict;
          let ciStatus =
            checkResult.status === "rejected"
              ? "unknown"
              : checks.length === 0
                ? "no checks"
                : checks.some((c) => githubCheckFailed(c.conclusion))
                  ? "failing"
                  : checks.some((c) => c.status !== "completed")
                    ? "pending"
                    : "passing";
          if (
            statuses.some((s) => s.state === "failure" || s.state === "error")
          )
            ciStatus = "failing";
          else if (
            statuses.some((s) => s.state === "pending") &&
            ciStatus !== "failing"
          )
            ciStatus = "pending";
          else if (ciStatus === "no checks" && statuses.length)
            ciStatus = "passing";
          if (missing.includes("commit statuses") && ciStatus === "passing")
            ciStatus = "incomplete";
          if (
            checkResult.status === "fulfilled" &&
            checkResult.value.data.total_count > 100
          ) {
            missing.push("additional checks exceed page limit");
            if (ciStatus === "passing") ciStatus = "incomplete";
          }
          if (reviews.length === 100) missing.push("reviews exceed page limit");
          if (comments.length === 30)
            missing.push("inline comments may exceed page limit");
          return {
            number: pr.number,
            title: pr.title,
            url: pr.html_url,
            author: pr.user?.login || "unknown",
            labels: pr.labels
              .map((label) => label.name)
              .filter((name): name is string => Boolean(name)),
            requested_reviewers: (pr.requested_reviewers ?? []).map(
              (user) => user.login,
            ),
            reviewed_by: [
              ...new Set(
                reviews
                  .filter((r) => r.state !== "PENDING" && !taskMarker(r))
                  .map((r) => r.user?.login)
                  .filter((login): login is string => Boolean(login)),
              ),
            ],
            agent_review: {
              status: agentStatus,
              ...(quiet ? { quiet: true } : {}),
              skills:
                quiet
                  ? { status: "not_recorded", used: [] }
                  : reviews.length >= 100
                  ? { status: "unverified", used: [] }
                  : reviewSkillReport(
                      latestAgent?.body || "",
                      skillContext(latestAgent),
                    ),
              url:
                quiet ? null : (latestAgent || trustedAgentReviews.at(-1))?.html_url || null,
            },
            state: pr.merged_at ? "merged" : pr.state,
            draft: Boolean(pr.draft),
            head_sha: pr.head.sha,
            updated_at: pr.updated_at,
            ci: {
              status: ciStatus,
              checks: checks
                .map<{
                  name: string;
                  status: string;
                  conclusion: string | null;
                  url: string | null;
                }>((c) => ({
                  name: c.name,
                  status: c.status,
                  conclusion: c.conclusion,
                  url: c.html_url,
                }))
                .concat(
                  statuses.map((s) => ({
                    name: s.context,
                    status: s.state === "pending" ? "in_progress" : "completed",
                    conclusion: s.state === "pending" ? null : s.state,
                    url: s.target_url,
                  })),
                ),
            },
            review_status: reviewStatus,
            reviews: reviews
              .filter((r) => r.state !== "PENDING")
              .map((r) => {
                const marker = taskMarker(r);
                const visibleBody = stripSkillMetadata(r.body || "")
                    .replace(/<!-- sdlc-write:[a-f0-9-]+ -->/g, "")
                    .replace(/<!-- caipe-pr-approval:v1;task=[a-zA-Z0-9_-]+;head=[a-f0-9]{40} -->/g, "")
                    .replace(/^🔎 \[Open in Agentic SDLC\]\(<https:\/\/[^>\n]+>\)$/gm, "")
                    .replace(
                      /<!-- caipe-pr-(?:review:task=[a-zA-Z0-9_-]+;head=[a-f0-9]{40}|verdict:v1;task=[a-zA-Z0-9_-]+;head=[a-f0-9]{40};result=(?:no_findings|findings|incomplete)) -->/g,
                      "",
                    )
                    .trim();
                return {
                  skills: marker
                    ? reviewSkillReport(r.body || "", skillContext(r))
                    : null,
                  author: r.user?.login || "unknown",
                  state: r.state,
                  head_sha: r.commit_id || "",
                  current_head: r.commit_id === pr.head.sha,
                  review_key: skillContext(r).trusted ||
                    (r.state === "DISMISSED" && isTrustedAgent(r) && isPilotApproval(r))
                    ? reviewWriteKey(r.body || "") : null,
                  url: r.html_url,
                  task_id: marker?.[1] || null,
                  body: visibleBody.slice(0, 6000),
                  body_truncated: visibleBody.length > 6000,
                  submitted_at: r.submitted_at || null,
                };
              }),
            comments: comments.map((c) => {
              // GitHub may update commit_id when mapping an old comment onto a new
              // diff. Bind attribution to its submitted review/original commit.
              const parent = reviews.find(
                (r) => r.id === c.pull_request_review_id,
              );
              const marker = parent ? taskMarker(parent) : null;
              const context = {
                trusted: Boolean(
                  skillContext(parent).trusted &&
                    parent &&
                    c.original_commit_id === parent.commit_id &&
                    c.user?.login?.toLowerCase() ===
                      parent.user?.login?.toLowerCase(),
                ),
                taskId: marker?.[1] || null,
                headSha: parent?.commit_id || "",
              };
              const parentSkills = reviewSkillReport(
                parent?.body || "",
                context,
              );
              return {
                id: c.id,
                author: c.user?.login || "unknown",
                body: stripSkillMetadata(c.body).slice(0, 3000),
                path: c.path,
                line: c.line ?? null,
                outdated: c.line === null,
                url: c.html_url,
                skills:
                  marker || c.body.includes("<!-- caipe-pr-finding-skills:")
                    ? findingSkillReport(c.body, context, parentSkills)
                    : null,
              };
            }),
            missing_signals: missing,
          } satisfies PrDashboardItem;
        }),
      )),
    );
  }
  return {
    repository: `${owner}/${repo}`,
    generated_at: new Date().toISOString(),
    viewer_login: viewer,
    review_task_id: binding?.task_id || null,
    items,
    limits: {
      pull_requests: number ? 1 : 20,
      reviews_per_pr: 100,
      checks_per_head: 100,
      inline_comments_per_pr: 30,
    },
    note: "GitHub review signals and agent-reported verdicts are advisory, not merge permission or compliance certification. Approvals shown are for the current head. Inline comments may include resolved threads." + (number ? "" : " Newest 20 matching pull requests are shown."),
  };
}

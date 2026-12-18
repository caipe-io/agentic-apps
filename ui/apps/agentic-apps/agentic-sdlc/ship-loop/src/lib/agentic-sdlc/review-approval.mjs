/** @typedef {{name: string, appId: number}} PilotCheck */
/** @typedef {{checks: PilotCheck[]}} ApprovalPilot */

const unsupportedChecks = new Set([
  "workflows", "required_deployments", "code_scanning", "code_quality", "code_coverage",
]);

/**
 * Deployment-owned opt-in. Each configured check is bound to the GitHub App
 * expected to produce it. Model output and PR content cannot select a pilot.
 * @param {string} repository
 * @param {string} login
 * @param {string | undefined} setting
 * @returns {ApprovalPilot | undefined}
 */
export function docsApprovalPilot(repository, login, setting) {
  if (!setting) return;
  try {
    const entries = JSON.parse(setting);
    if (!entries || typeof entries !== "object" || !Object.hasOwn(entries, repository)) return;
    const entry = entries[repository];
    if (!entry || typeof entry.reviewer !== "string" || login !== entry.reviewer) return;
    if (!Array.isArray(entry.checks) || entry.checks.length === 0 || entry.checks.length > 20) return;
    if (!entry.checks.every(check => check && typeof check.name === "string" &&
      check.name.trim() === check.name && check.name.length > 0 && check.name.length <= 255 &&
      Number.isSafeInteger(check.appId) && check.appId > 0)) return;
    return { checks: entry.checks };
  } catch {
    return;
  }
}

/**
 * Limit the pilot to Markdown content. Instructions for automated tooling,
 * deletions, renames and mixed diffs stay comment-only.
 * @param {Array<{filename: string, status: string, previous_filename?: string, patch?: string, additions: number, deletions: number}>} files
 */
export function docsOnly(files) {
  return files.length > 0 && files.every(file => {
    const { filename, status, previous_filename, patch } = file;
    const markdown = filename === "README.md" ||
      /^docs\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.md$/.test(filename);
    if (!markdown || /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$/i.test(filename) ||
      (status !== "added" && status !== "modified") || previous_filename ||
      !patch?.startsWith("@@ ")) return false;
    const lines = patch.split("\n");
    return lines.filter(line => line.startsWith("+")).length === file.additions &&
      lines.filter(line => line.startsWith("-")).length === file.deletions;
  });
}

/**
 * Bind the reviewed file list to the immutable Git comparison and verify
 * file modes. A Markdown path alone cannot distinguish a file from a symlink.
 * @param {import("@octokit/rest").Octokit} client
 * @param {{owner: string, repo: string, base: string, head: string, files: Array<{filename: string, sha: string | null, status: string, patch?: string}>}} scope
 */
export async function docsApprovalFiles(client, { owner, repo, base, head, files }) {
  try {
    const repoRef = { owner, repo };
    const [{ data: comparison }, { data: commit }] = await Promise.all([
      client.repos.compareCommitsWithBasehead({ ...repoRef, basehead: base + "..." + head, per_page: 1 }),
      client.git.getCommit({ ...repoRef, commit_sha: head }),
    ]);
    if (commit.sha !== head || comparison.files?.length !== files.length) return false;
    const compared = new Map(comparison.files.map(file => [file.filename, file]));
    const [{ data: before }, { data: after }] = await Promise.all([
      client.git.getTree({ ...repoRef, tree_sha: comparison.merge_base_commit.commit.tree.sha, recursive: "1" }),
      client.git.getTree({ ...repoRef, tree_sha: commit.tree.sha, recursive: "1" }),
    ]);
    if (before.truncated || after.truncated) return false;
    const oldEntries = new Map(before.tree.map(entry => [entry.path, entry]));
    const newEntries = new Map(after.tree.map(entry => [entry.path, entry]));
    return files.every(file => {
      const exact = compared.get(file.filename);
      const old = oldEntries.get(file.filename);
      const current = newEntries.get(file.filename);
      return Boolean(file.sha) && exact?.sha === file.sha && exact.status === file.status && exact.patch === file.patch &&
        current?.sha === file.sha && current.type === "blob" && current.mode === "100644" &&
        (file.status === "added" ? !old : old?.type === "blob" && old.mode === "100644");
    });
  } catch {
    return false;
  }
}

/** @param {string} task @param {string} head */
export function docsApprovalMarker(task, head) {
  return `<!-- caipe-pr-approval:v1;task=${task};head=${head} -->`;
}

/**
 * Check GitHub's classic protection and effective rulesets independently.
 * When either source is unavailable, the approval must fail closed. Requiring
 * stale dismissal prevents a successful review from carrying over to new code.
 * @param {import("@octokit/rest").Octokit} client
 * @param {{owner: string, repo: string, branch: string, head: string, pilot: ApprovalPilot}} scope
 */
export async function docsApprovalChecks(client, { owner, repo, branch, head, pilot }) {
  try {
    const repoRef = { owner, repo };
    const [classic, rules, checks, statuses] = await Promise.all([
      client.repos.getBranchProtection({ ...repoRef, branch }),
      client.paginate(client.repos.getBranchRules, { ...repoRef, branch, per_page: 100 }),
      client.checks.listForRef({ ...repoRef, ref: head, per_page: 100, filter: "latest" }),
      client.repos.getCombinedStatusForRef({ ...repoRef, ref: head, per_page: 100 }),
    ]);
    const protection = classic.data;
    const stale = protection.required_pull_request_reviews?.dismiss_stale_reviews === true ||
      rules.some(rule => rule.type === "pull_request" && rule.parameters?.dismiss_stale_reviews_on_push === true);
    if (!stale || rules.some(rule =>
      rule.type === "required_status_checks" && !rule.parameters?.required_status_checks.length,
    )) return false;
    // These rules require evidence beyond check runs and commit statuses.
    if (rules.some(rule => unsupportedChecks.has(rule.type)))
      return false;
    const configured = protection.required_status_checks;
    const required = [
      ...pilot.checks,
      ...(configured?.checks?.map(check => ({ name: check.context, appId: check.app_id })) ?? []),
      ...(configured?.contexts?.map(name => ({ name, appId: null })) ?? []),
      ...rules.flatMap(rule => rule.type === "required_status_checks"
        ? rule.parameters?.required_status_checks.map(check => ({ name: check.context, appId: check.integration_id })) ?? []
        : []),
    ];
    if (checks.data.total_count !== checks.data.check_runs.length ||
      statuses.data.total_count !== statuses.data.statuses.length || statuses.data.sha !== head) return false;
    return required.every(({ name, appId }) => {
      const runs = checks.data.check_runs.filter(run => run.name === name &&
        (!(appId && appId > 0) || run.app?.id === appId));
      const legacy = statuses.data.statuses.filter(status => status.context === name);
      // GitHub requires both when a commit status and a check have the same name.
      // An App-pinned requirement must be verified by a check from that App.
      return (runs.length > 0 || (!(appId && appId > 0) && legacy.length > 0)) &&
        runs.every(run => run.head_sha === head && run.status === "completed" && run.conclusion === "success") &&
        legacy.every(status => status.state === "success");
    });
  } catch {
    return false;
  }
}

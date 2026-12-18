import { createHash, randomUUID } from "node:crypto";
import type { Octokit } from "@octokit/rest";
import type { Collection } from "mongodb";
import { z } from "zod";
import { docsApprovalChecks, docsApprovalFiles, docsApprovalMarker, docsOnly, type ApprovalPilot } from "./review-approval.mjs";
import { readReviewCi } from "./review-ci.mjs";
import { mergeRiskSummary } from "./review-risk.mjs";
import { REVIEW_SKILL_CATALOG } from "./review-skills.mjs";
import { reviewStateId } from "./review-target.mjs";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const path = z.string().min(1).max(4096);
const text = z.string().trim().min(1).max(4000).refine(s => !/<!--\s*(?:caipe-pr-|sdlc-write:)/i.test(s));
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,95}$/);
const skills = z.array(z.enum(REVIEW_SKILL_CATALOG.map(s => s.id))).max(5)
  .refine(ids => new Set(ids).size === ids.length);

export const reviewScope = z.strictObject({
  repository: z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/).max(160),
  task: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(200),
  number: z.number().int().positive(),
  head: sha,
});

export const reviewSubmission = reviewScope.extend({
  plan: z.string().regex(/^[a-f0-9]{64}$/),
  // Omit the report only to reconcile an interrupted publication.
  report: z.strictObject({
    inspected: z.array(path).max(400),
    verification: z.enum(["complete", "incomplete"]),
    evidence: text,
    walkthrough: text,
    change: text.optional(),
    used: skills,
    findings: z.array(z.strictObject({
      key, title: text.refine(t => t.length <= 200), body: text, found_by: skills, verified_by: skills,
      anchor: z.strictObject({
        path, line: z.number().int().positive(), side: z.enum(["LEFT", "RIGHT"]),
        startLine: z.number().int().positive().optional(),
      }).optional(),
    })).max(5),
    fixed: z.array(z.strictObject({ key, evidence: text })).max(100),
    remaining: z.array(key).max(100),
  }).optional(),
});

type Scope = z.infer<typeof reviewScope>;
type Report = NonNullable<z.infer<typeof reviewSubmission>["report"]>;
type File = Awaited<ReturnType<Octokit["pulls"]["listFiles"]>>["data"][number];
type Snapshot = { head: string; base: string; files: { path: string; digest: string }[] };
type Finding = { key: string; title: string; head: string; url: string };
type Outcome = "findings" | "no_findings" | "incomplete";
type Completed = {
  snapshot: Snapshot;
  open: Finding[];
  verdict: Outcome;
  lastChangeDigest?: string;
  published?: { head: string; id: number; url: string };
};
type Walkthrough = { id: number; digest: string };
type Pending = {
  stage: "review" | "walkthrough";
  next: Completed;
  walkthrough: string;
  reviewDigest: string;
  event?: "COMMENT" | "APPROVE";
};
export type ReviewState = {
  _id: string;
  revision: number;
  completed?: Completed;
  walkthrough?: Walkthrough;
  pending?: Pending;
};

export type ReviewContext = {
  scope: Scope;
  client: Octokit;
  states: Collection<ReviewState>;
  bindingKey: string;
  repoId: string;
  userId: number;
  checkBinding: () => Promise<void>;
  footer: (reviewKey: string) => string;
  approvalPilot?: ApprovalPilot;
};

export class ReviewConflict extends Error {}
function requireReview(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ReviewConflict(reason);
}
function rejectedWrite(error: unknown) {
  return [400, 401, 403, 404, 422].includes((error as { status: number }).status);
}
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Two PR file inventories also capture paths that disappeared from the PR,
// including reverted changes that a current-head file list alone would miss.
export function selectReviewFiles(previous: Snapshot | undefined, current: Snapshot) {
  const prior = new Map(previous?.files.map(file => [file.path, file.digest]));
  const full = !previous || previous.base !== current.base;
  const paths = [];
  for (const file of current.files) {
    if (full || prior.get(file.path) !== file.digest) paths.push(file.path);
    prior.delete(file.path);
  }
  return { mode: full ? "full" : "incremental", paths, removed: [...prior.keys()] };
}

function sameKeys(expected: string[], actual: string[]) {
  const keys = new Set(actual);
  return keys.size === actual.length && expected.length === actual.length &&
    expected.every(item => keys.has(item));
}

function disclosure(label: string, content: string) {
  return `<details><summary>${label}</summary>\n\n${content}\n\n</details>`;
}

// Older saved reviewers can send just a paragraph. Derive a compact inventory
// from GitHub when the reviewer hasn't supplied a more useful behavior table.
function changeInventory(files: File[]) {
  const groups = new Map<string, { count: number; added: number; deleted: number }>();
  for (const file of files) {
    if (!Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions)) return "";
    const folder = file.filename.includes("/") ? file.filename.split("/")[0] : "";
    // Never interpolate an arbitrary repository path into Markdown or a marker.
    const label = !folder ? "Root files" : /^[a-zA-Z0-9_.-]{1,64}$/.test(folder) ? `\`${folder}/\`` : "Other paths";
    const group = groups.get(label) ?? { count: 0, added: 0, deleted: 0 };
    group.count++;
    group.added += file.additions;
    group.deleted += file.deletions;
    groups.set(label, group);
  }
  const rows = [...groups].sort(([, a], [, b]) => b.count - a.count);
  if (rows.length > 6) {
    const rest = rows.splice(5);
    rows.push(["Remaining areas", rest.reduce((sum, [, group]) => ({
      count: sum.count + group.count, added: sum.added + group.added, deleted: sum.deleted + group.deleted,
    }), { count: 0, added: 0, deleted: 0 })]);
  }
  return [
    "## 📦 Changes",
    "",
    "| Area | Files | Added | Deleted |",
    "| --- | ---: | ---: | ---: |",
    ...rows.map(([label, group]) => `| ${label} | ${group.count} | +${group.added} | −${group.deleted} |`),
  ].join("\n");
}

function walkthroughBody(marker: string, summary: string, files: File[]) {
  const hasTable = /^\s*\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}/m.test(summary);
  return [
    marker + "\n# 📝 Walkthrough",
    summary,
    files.length >= 5 && !hasTable && changeInventory(files),
  ].filter(Boolean).join("\n\n");
}

function reviewBody(
  scope: Scope, report: Report, next: Completed,
  fresh: Report["findings"], footer: string, approved: boolean, risk: string,
) {
  const { head, task } = scope;
  const open = next.open.length - fresh.length;
  const headline = [
    fresh.length && (fresh.length + " new finding" + (fresh.length === 1 ? "" : "s")),
    open && (open + " previously reported " + (open === 1 ? "finding remains" : "findings remain")),
    !fresh.length && open && "0 new",
    next.verdict === "incomplete" && "Verification incomplete",
    next.verdict === "no_findings" && "No actionable findings in the reviewed scope",
  ].filter(Boolean).join(" · ");
  const status = { findings: "🔎", incomplete: "🟡", no_findings: "🟢" }[next.verdict];
  const methods = REVIEW_SKILL_CATALOG.filter(skill => report.used.includes(skill.id))
    .map(skill => `- **${skill.role}** · ${skill.name}`);
  const details = [
    `Reviewed \`${head.slice(0, 12)}\` · ${report.inspected.length} file${report.inspected.length === 1 ? "" : "s"} inspected`,
    report.evidence,
    methods.length && "### 🧠 Review methods\n\n" + methods.join("\n"),
  ].filter(Boolean).join("\n\n");
  return [
    approved ? "## ✅ Approved · docs-only pilot" : `## ${status} ${headline}`,
    approved && "The required checks passed on the reviewed commit.",
    next.verdict === "findings" && report.verification === "incomplete" && "> 🟡 Verification incomplete",
    report.change && "### 🔄 What changed\n\n" + report.change,
    risk,
    ...fresh.filter(f => !f.anchor).map(f => "### 🆕 " + f.title + "\n\n" + f.body),
    ...report.fixed.map(f => "✅ " + f.evidence),
    disclosure("📋 Review details", details),
    `<!-- caipe-pr-review:task=${task};head=${head} -->`,
    `<!-- caipe-pr-verdict:v1;task=${task};head=${head};result=${next.verdict} -->`,
    `<!-- caipe-pr-skills:v1 ${JSON.stringify({ task, head, used: report.used })} -->`,
    approved && docsApprovalMarker(task, head),
    footer,
  ].filter(Boolean).join("\n\n");
}


function inlineComments(scope: Scope, report: Report, fresh: Report["findings"], files: File[]) {
  return fresh.flatMap(f => {
    const a = f.anchor;
    if (!a) return [];
    const file = files.find(file => file.filename === a.path);
    requireReview(file, "Inline path is outside the pull request.");
    requireReview(!a.startLine || (a.startLine < a.line && a.side === "RIGHT"), "Invalid inline range.");
    if (/`{3,}suggestion/i.test(f.body)) {
      const ranges = [...(file.patch ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)];
      const insideHunk = ranges.some(([, start, count]) =>
        (a.startLine ?? a.line) >= Number(start) && a.line < Number(start) + Number(count ?? 1));
      requireReview(a.side === "RIGHT" && insideHunk &&
        (f.body.match(/^```suggestion\r?$/gm) ?? []).length === 1 &&
        /^```suggestion\r?\n[\s\S]*?^```\r?$/m.test(f.body),
        "Use a single suggestion on a verified right-side hunk or use prose.");
    }
    const { task, head } = scope;
    const { found_by, verified_by } = f;
    requireReview([...found_by, ...verified_by].every(id => report.used.includes(id)), "Invalid skill attribution.");
    const attribution = "Found by: " + (found_by.join(", ") || "Not recorded") +
      " · Verified by: " + (verified_by.join(", ") || "Not recorded");
    const marker = `<!-- caipe-pr-finding-skills:v1 ${JSON.stringify({ task, head, found_by, verified_by })} -->`;
    return [{
      path: a.path, line: a.line, side: a.side,
      ...(a.startLine ? { start_line: a.startLine, start_side: a.side } : {}),
      body: [f.body, attribution, marker].join("\n\n"),
    }];
  });
}

export async function runReview(ctx: ReviewContext, submission?: z.infer<typeof reviewSubmission>) {
  const { scope, client, states, userId } = ctx;
  const { repository, task, head, number } = scope;
  const [owner, repo] = repository.split("/");
  const pull = { owner, repo, pull_number: number };
  const issue = { owner, repo, issue_number: number };
  const id = reviewStateId(ctx.repoId, ctx.bindingKey, task, ctx.userId, number);
  const marker = `<!-- caipe-pr-walkthrough:v1;task=${task};repo=${repository};pr=${number} -->`;
  const state = await states.findOne({ _id: id }) ?? { _id: id, revision: 0 };
  const previous = state.completed;

  async function currentPull(base?: string) {
    await ctx.checkBinding();
    const { data: pr } = await client.pulls.get(pull);
    requireReview(pr.state === "open" && pr.draft === false && !pr.merged &&
      String(pr.base.repo.id) === ctx.repoId && pr.head.sha === head &&
      (!base || pr.base.sha === base), "Pull request changed or is no longer eligible.");
    return pr;
  }

  // Revision is the write fence. Persist intent before dispatch, including
  // on the first ever run where concurrent inserts race on Mongo's unique _id.
  async function save(fields: Partial<ReviewState>) {
    const revision = state.revision + 1;
    const next = { ...state, ...fields, revision };
    if (!next.pending) delete next.pending;
    if (revision === 1) {
      try {
        await states.insertOne(next);
      } catch (error) {
        if ((error as { code?: number }).code === 11000)
          throw new ReviewConflict("Another run claimed this review. Refresh the plan.");
        throw error;
      }
    } else {
      const updated = await states.replaceOne({ _id: id, revision: state.revision }, next);
      requireReview(updated.matchedCount, "Review state advanced. Refresh the plan.");
    }
    Object.assign(state, fields, { revision });
  }

  const pr = await currentPull();
  const reviews = await client.paginate(client.pulls.listReviews, { ...pull, per_page: 100 });
  const own = reviews.filter(r => r.user?.id === userId);
  const trusted = own.filter(r => r.commit_id &&
    (r.state === "COMMENTED" ||
      (["APPROVED", "DISMISSED"].includes(r.state) &&
        r.body?.includes(docsApprovalMarker(task, r.commit_id)))) &&
    (r.body?.match(/<!-- caipe-pr-review:task=/g) ?? []).length === 1 &&
    r.body?.includes(`<!-- caipe-pr-review:task=${task};head=${r.commit_id} -->`));
  const latest = trusted.at(-1);
  if (previous?.published && !state.pending)
    requireReview(latest?.id === previous.published.id, "Published review history changed. Reconcile before continuing.");
  requireReview(pr.changed_files <= 200, "PR exceeds the review inventory limit.");
  const files = await client.paginate(client.pulls.listFiles, { ...pull, per_page: 100 });
  requireReview(files.length === pr.changed_files && files.length <= 200 &&
    new Set(files.map(f => f.filename)).size === files.length, "Incomplete or oversized PR inventory.");
  const snapshot: Snapshot = {
    head, base: pr.base.sha,
    files: files.map(f => ({
      path: f.filename,
      digest: digest([f.sha, f.status, f.previous_filename, f.patch]),
    })).sort((a, b) => a.path.localeCompare(b.path)),
  };
  const incremental = selectReviewFiles(previous?.snapshot, snapshot);
  const pilot = ctx.approvalPilot;
  const eligibleDocs = pilot && pr.base.ref === pr.base.repo.default_branch &&
    pr.head.repo?.id === pr.base.repo.id && !!pr.user?.id && pr.user.id !== userId && docsOnly(files);
  // An approval requires current inspection of every changed document, even
  // when this repository already has an incremental review baseline.
  const delta = eligibleDocs
    ? { mode: "full", paths: snapshot.files.map(f => f.path), removed: incremental.removed }
    : incremental;
  const plan = digest([id, state.revision, snapshot, latest?.id, ctx.userId, !!eligibleDocs]);
  await currentPull(snapshot.base);
  if (!submission) {
    const patches = [];
    if (!state.pending && !latest && !previous) {
      // GitHub deduplicates the same user's reaction on retried first runs.
      try {
        await client.reactions.createForIssue({ ...issue, content: "eyes" });
      } catch {
        console.warn("Review start reaction unavailable", { repoId: ctx.repoId, number });
      }
    }
    const from = previous?.snapshot.head;
    if (!state.pending && from && from !== head && delta.mode === "incremental" &&
        (delta.paths.length || delta.removed.length)) {
      // The snapshots define required coverage. Compare is only a bounded
      // source of hunks: a force-push can change GitHub's merge base.
      try {
        const { data } = await client.repos.compareCommitsWithBasehead({
          owner, repo, basehead: from + "..." + head, per_page: 1,
        });
        if (data.merge_base_commit.sha === from) {
          let budget = 24000;
          for (const file of data.files ?? []) {
            if (!file.patch || !delta.paths.includes(file.filename)) continue;
            const bytes = Buffer.byteLength(file.patch);
            if (bytes > budget) continue;
            patches.push({ path: file.filename, patch: file.patch });
            budget -= bytes;
          }
        }
      } catch (error) {
        if (![404, 409, 422].includes((error as { status: number }).status)) throw error;
      }
    }
    return {
      patches,
      plan, ...delta, head, base: snapshot.base,
      last_inspected: previous?.snapshot.head, last_published: latest?.commit_id,
      open: previous?.open ?? [], recover: Boolean(state.pending),
      reviewed: trusted.some(r => r.commit_id === head),
    };
  }
  requireReview(plan === submission.plan, "Review plan changed. Inspect the new plan.");
  requireReview(!own.some(r => r.state === "PENDING"), "A pending review must be left untouched.");

  async function lookupWalkthrough() {
    const comments = await client.paginate(client.issues.listComments, { ...issue, per_page: 100 });
    const matches = comments.filter(c => c.user?.id === userId && c.body?.startsWith(marker + "\n"));
    requireReview(matches.length <= 1, "Ambiguous walkthrough ownership.");
    const match = matches[0];
    if (state.walkthrough) {
      requireReview(match?.id === state.walkthrough.id, "The saved walkthrough was removed or replaced.");
    }
    return match;
  }

  async function complete(pending: Pending) {
    const { next, walkthrough } = pending;
    const result = { verdict: next.verdict, review: next.published?.url };
    const match = await lookupWalkthrough();
    const expected = digest(walkthrough);
    if (pending.stage === "walkthrough") {
      requireReview(match && digest(match.body) === expected, "Walkthrough write uncertain. Inspect GitHub before retrying.");
      await save({ completed: next, walkthrough: { id: match.id, digest: expected }, pending: undefined });
      return { ...result, status: "recovered", walkthrough: match.html_url };
    }
    if (head !== next.snapshot.head || pr.base.sha !== next.snapshot.base) {
      await save({ completed: next, pending: undefined });
      return { ...result, status: "superseded", replan: true };
    }
    requireReview(state.walkthrough ? digest(match?.body) === state.walkthrough.digest : !match,
      "The walkthrough has external edits or unknown ownership.");
    if (state.walkthrough?.digest === expected) {
      await save({ completed: next, pending: undefined });
      return { ...result, status: "published", walkthrough: match?.html_url };
    }
    await currentPull(snapshot.base);
    await save({ pending: { ...pending, stage: "walkthrough" } });
    const { data } = await (match
      ? client.issues.updateComment({ owner, repo, comment_id: match.id, body: walkthrough })
      : client.issues.createComment({ ...issue, body: walkthrough })).catch(async error => {
        if (rejectedWrite(error)) await save({ pending });
        throw error;
      });
    requireReview(data.user?.id === userId && (!match || data.id === match.id) &&
      digest(data.body) === expected, "Walkthrough readback failed.");
    await save({ completed: next, walkthrough: { id: data.id, digest: expected }, pending: undefined });
    return { ...result, status: "published", walkthrough: data.html_url };
  }

  // A disconnected client cannot tell whether GitHub accepted a POST. Only
  // positive, author-bound readback can advance an outstanding write.
  if (state.pending) {
    const pending = state.pending;
    const found = trusted.filter(r => r.commit_id === pending.next.snapshot.head &&
      (pending.event === "APPROVE" ? ["APPROVED", "DISMISSED"].includes(r.state) : r.state === "COMMENTED") &&
      digest(r.body) === pending.reviewDigest);
    requireReview(found.length === 1, "Review write uncertain. Inspect GitHub before retrying.");
    const review = found[0];
    requireReview(latest?.id === review.id, "A newer review already exists.");
    pending.next.published = { head: pending.next.snapshot.head, id: review.id, url: review.html_url };
    for (const f of pending.next.open) if (!f.url) f.url = review.html_url;
    return complete(pending);
  }

  const report = submission.report;
  requireReview(report, "A review report is required.");
  requireReview(sameKeys([...delta.paths, ...delta.removed], report.inspected),
    "Coverage must include all selected and reverted paths.");
  const open = previous?.open ?? [];
  const fixed = new Set(report.fixed.map(f => f.key));
  requireReview(sameKeys(open.map(f => f.key), [...report.remaining, ...report.fixed.map(f => f.key)]),
    "Recheck each open finding exactly once.");
  const fresh = report.findings.filter(f => !open.some(old => old.key === f.key));
  requireReview(new Set(fresh.map(f => f.key)).size === fresh.length, "Duplicate finding key.");
  requireReview(!report.findings.some(f => fixed.has(f.key)), "Conflicting finding dispositions.");
  const remaining = open.filter(f => !fixed.has(f.key));
  requireReview(remaining.length + fresh.length <= 100, "Too many open findings for a complete recheck.");
  const next: Completed = {
    snapshot,
    open: [...remaining, ...fresh.map(f => ({ key: f.key, title: f.title, head, url: "" }))],
    verdict: remaining.length || fresh.length ? "findings" :
      report.verification === "complete" ? "no_findings" : "incomplete",
    published: previous?.published,
    lastChangeDigest: previous?.lastChangeDigest,
  };
  const sameHead = latest?.commit_id === head;
  const changed = incremental.paths.length + incremental.removed.length > 0;
  const first = !latest && !previous?.published;
  const change = !first && !sameHead && changed && report.change &&
    digest(report.change) !== previous?.lastChangeDigest ? report.change : undefined;
  if (change) next.lastChangeDigest = digest(change);
  requireReview(!fixed.size || (changed && !sameHead), "A fix requires a new source delta.");
  const approvalWasPosted = trusted.some(r => r.commit_id === head &&
    r.body?.includes(docsApprovalMarker(task, head)));
  const decisions = new Map<number, string>();
  for (const review of reviews) {
    if (review.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
      decisions.set(review.user.id, review.state);
  }
  const approval = Boolean(pilot && eligibleDocs && next.verdict === "no_findings" &&
    !report.findings.length && !approvalWasPosted && ![...decisions.values()].includes("CHANGES_REQUESTED") &&
    await docsApprovalChecks(client, { owner, repo, branch: pr.base.ref, head, pilot }) &&
    await docsApprovalFiles(client, { owner, repo, base: snapshot.base, head, files }));
  if (!first && !fresh.length && !change && !fixed.size && !approval) {
    await save({ completed: next });
    return { status: "quiet", verdict: next.verdict };
  }
  const existing = await lookupWalkthrough();
  requireReview(state.walkthrough ? digest(existing?.body) === state.walkthrough.digest : !existing,
    "Walkthrough ownership or content changed.");
  // GitHub assigns its review ID after publication. Reuse the unique write
  // marker to link this specific review without a second GitHub mutation.
  const nonce = randomUUID();
  const publicReport = {
    ...report,
    change,
    fixed: report.fixed.map(f => {
      const prior = open.find(old => old.key === f.key)!;
      return { key: f.key, evidence: "[Verified fix](" + prior.url + ") " + f.evidence };
    }),
  };
  const ci = approval ? "required-passing" : await readReviewCi(client, { owner, repo, head });
  const risk = mergeRiskSummary(files, report.verification, next.open.length, ci);
  const body = reviewBody(scope, publicReport, next, fresh, ctx.footer(nonce), approval, risk) +
    "\n<!-- sdlc-write:" + nonce + " -->";
  const comments = inlineComments(scope, report, fresh, files);
  requireReview(Buffer.byteLength(body) < 65000, "Review summary is too large.");
  const pending: Pending = {
    stage: "review", next, reviewDigest: digest(body),
    event: approval ? "APPROVE" : "COMMENT",
    walkthrough: existing?.body && !publicReport.change && !fixed.size ? existing.body : walkthroughBody(marker, report.walkthrough, files),
  };
  await currentPull(snapshot.base);
  await save({ pending });
  if (approval && pilot) {
    try {
      requireReview(await docsApprovalChecks(client, { owner, repo, branch: pr.base.ref, head, pilot }),
        "Required checks or approval protection changed. Refresh the plan.");
      await currentPull(snapshot.base);
    } catch (error) {
      // There has been no GitHub write yet.
      await save({ pending: undefined });
      throw error;
    }
  }
  const { data: review } = await client.pulls.createReview({
    ...pull, commit_id: head, event: pending.event, body, comments,
  }).catch(async error => {
    // A definitive validation rejection created no review. A lost response
    // or server error must retain the fence until positive readback.
    if (rejectedWrite(error))
      await save({ pending: undefined });
    throw error;
  });
  requireReview(review.user?.id === userId && review.state === (approval ? "APPROVED" : "COMMENTED") &&
    review.commit_id === head && digest(review.body) === pending.reviewDigest, "Review readback failed.");
  next.published = { head, id: review.id, url: review.html_url };
  for (const f of next.open) if (!f.url) f.url = review.html_url;
  return complete(pending);
}

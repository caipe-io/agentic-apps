import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerHooks } from "node:module";
import { setReviewFixture } from "./fixtures/review-tools.mjs";
import { reviewSubmission, runReview } from "./src/lib/agentic-sdlc/review-runtime.ts";
import { reviewSkillReport, findingSkillReport } from "./src/lib/agentic-sdlc/review-skills.mjs";

const user = { id: 17 };
const file = (filename, sha) => ({ filename, sha, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" });
const finding = {
  key: "missing-check", title: "Restore the check", body: "Missing check on a new path.",
  anchor: { path: "a.ts", line: 1, side: "RIGHT" },
  found_by: ["sentry-find-bugs"], verified_by: [],
};

function fixture() {
  const scope = { repository: "example/repository", task: "example-task", number: 3, head: "a".repeat(40) };
  const files = [file("a.ts", "1"), file("b.ts", "2")];
  const reviews = [], comments = [], writes = [];
  const reactions = [], ciReads = [];
  let saved;
  const states = {
    findOne: async filter => saved?._id === filter._id ? structuredClone(saved) : null,
    async insertOne(doc) {
      if (saved) throw Object.assign(new Error("Duplicate key"), { code: 11000 });
      saved = structuredClone(doc);
    },
    async replaceOne(filter, doc) {
      if (saved.revision !== filter.revision || saved._id !== filter._id) return { matchedCount: 0 };
      saved = structuredClone(doc);
      return { matchedCount: 1 };
    },
  };
  const pr = { state: "open", merged: false, draft: false, head: {}, base: { repo: { id: 10 }, sha: "b".repeat(40) } };
  const client = {
    reactions: { createForIssue: async input => { reactions.push(input); } },
    checks: { listForRef: async ({ ref }) => {
      ciReads.push(ref);
      return { data: { total_count: 0, check_runs: [] } };
    } },
    paginate: async method => structuredClone(method),
    pulls: {
      listReviews: reviews, listFiles: files,
      get: async () => ({ data: { ...pr, head: { sha: scope.head, ...pr.head }, changed_files: files.length } }),
      async createReview(input) {
        assert.equal(input.event, "COMMENT");
        writes.push("review");
        const data = { ...input, user, state: "COMMENTED", id: reviews.length + 1, html_url: "https://example.test/review" };
        reviews.push(data);
        return { data };
      },
    },
    repos: {
      getCombinedStatusForRef: async ({ ref }) => ({ data: { sha: ref, total_count: 0, statuses: [] } }),
      compareCommitsWithBasehead: async ({ basehead }) => ({
        data: { merge_base_commit: { sha: basehead.split("...")[0] }, files },
      }),
    },
    issues: {
      listComments: comments,
      async createComment({ body }) {
        writes.push("create");
        const data = { id: 14, user, body, html_url: "https://example.test/comment" };
        comments.push(data);
        return { data };
      },
      async updateComment({ body, comment_id }) {
        assert.equal(comment_id, 14);
        writes.push("edit");
        const data = comments.find(c => c.id === comment_id);
        data.body = body;
        return { data };
      },
    },
  };
  const ctx = { client, scope, states, userId: user.id, repoId: "10", bindingKey: "test", checkBinding: async () => {}, footer: () => "" };
  const plan = () => runReview(ctx);
  async function submit(fields = {}, selected) {
    const result = selected ?? await plan();
    const report = {
      inspected: [...result.paths, ...result.removed], verification: "complete",
      evidence: "Checks passed.", walkthrough: "The setting now defaults to off.",
      used: ["sentry-find-bugs"], findings: [], fixed: [], remaining: [], ...fields,
    };
    return runReview(ctx, reviewSubmission.parse({ ...scope, plan: result.plan, report }));
  }
  return { ctx, plan, submit, reviews, comments, writes, scope, files, pr, client, reactions, ciReads };
}

test("signals pickup and publishes an advisory score only with qualifying feedback", async () => {
  const f = fixture();
  const plan = await f.plan();
  assert.deepEqual(f.reactions, [{ owner: "example", repo: "repository", issue_number: 3, content: "eyes" }]);
  assert.deepEqual(f.ciReads, []);
  await f.submit({}, plan);
  assert.match(f.reviews[0].body, /Merge risk 2\/5 · Low.*no successful CI results reported/);
  assert.deepEqual(f.ciReads, [f.scope.head]);

  f.scope.head = "c".repeat(40);
  assert.equal((await f.submit()).status, "quiet");
  assert.equal(f.reactions.length, 1);
  assert.equal(f.ciReads.length, 1);
  assert.deepEqual(f.writes, ["review", "create"]);
});

test("unavailable CI does not block an incomplete review or imply a passing score", async () => {
  const f = fixture();
  f.client.checks.listForRef = async () => { throw new Error("Unavailable"); };
  const result = await f.submit({ verification: "incomplete" });
  assert.equal(result.status, "published");
  assert.match(f.reviews[0].body, /Verification incomplete[\s\S]*Merge risk · Unrated.*CI evidence unavailable/);
});

test("persists a private baseline across quiet commits and selects only the new delta", async () => {
  const f = fixture();
  assert.equal((await f.plan()).mode, "full");
  await f.submit();
  f.scope.head = "c".repeat(40);
  f.files[0].sha = "3";
  const plan = await f.plan();
  assert.deepEqual(plan.paths, ["a.ts"]);
  assert.deepEqual(plan.patches.map(p => p.path), ["a.ts"]);
  await assert.rejects(f.submit({ inspected: [] }), /Coverage/);
  assert.equal((await f.submit()).status, "quiet");
  f.scope.head = "d".repeat(40);
  f.files.pop();
  const after = await f.plan();
  assert.equal(after.last_inspected, "c".repeat(40));
  assert.equal(after.last_published, "a".repeat(40));
  assert.deepEqual(after.paths, []);
  assert.deepEqual(after.removed, ["b.ts"]);
  await f.submit({ change: "Reverted a dependency.", walkthrough: "The previous dependency is active." });
  assert.deepEqual(f.writes, ["review", "create", "review", "edit"]);
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0].body, /previous dependency/);
  f.pr.base.sha = "e".repeat(40);
  assert.equal((await f.plan()).mode, "full");
});

test("unchanged heads are quiet and a checked fix retires its stable finding key", async () => {
  const f = fixture();
  await f.submit({ findings: [finding] });
  const first = f.reviews[0];
  const context = { trusted: true, taskId: f.scope.task, headSha: f.scope.head };
  const used = reviewSkillReport(first.body, context);
  assert.equal(used.status, "reported");
  assert.equal(findingSkillReport(first.comments[0].body, context, used).status, "reported");
  assert.match(first.body, /1 new finding/);
  await assert.rejects(f.submit(), /Recheck each/);
  const repeated = { remaining: [finding.key], findings: [finding], change: "Repeat" };
  assert.equal((await f.submit(repeated)).status, "quiet");
  f.scope.head = "c".repeat(40);
  assert.equal((await f.submit(repeated)).verdict, "findings");
  assert.deepEqual(f.writes, ["review", "create"]);
  f.files[0].sha = "4";
  f.scope.head = "d".repeat(40);
  await f.submit({ fixed: [{ key: finding.key, evidence: "The guard now checks this path." }] });
  assert.match(f.reviews[1].body, /✅.*Verified fix.*guard/);
  assert.deepEqual((await f.plan()).open, []);
  assert.deepEqual(f.writes, ["review", "create", "review"]);
});

test("later edits cannot replay the previous public change summary", async () => {
  const f = fixture();
  await f.submit();
  const change = "Enables retries for transient errors.";
  f.scope.head = "c".repeat(40);
  f.files[0].sha = "3";
  await f.submit({ change });
  f.scope.head = "d".repeat(40);
  f.files[1].sha = "4";
  assert.equal((await f.submit({ change })).status, "quiet");
  assert.equal(f.reviews.length, 2);
  f.scope.head = "e".repeat(40);
  f.files[1].sha = "5";
  await f.submit({ change, findings: [finding] });
  assert.equal(f.reviews.length, 3);
  assert.ok(!f.reviews.at(-1).body.includes(change));
  assert.equal(f.reviews.at(-1).comments.length, 1);
});

test("competing submissions share one publication fence and reject stale plans", async () => {
  const f = fixture();
  const plan = await f.plan();
  const results = await Promise.allSettled([f.submit({}, plan), f.submit({}, plan)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(f.writes, ["review", "create"]);
  await assert.rejects(f.submit({}, plan), /plan changed/);
});

for (const kind of ["deleted", "replaced", "edited", "wrong author", "duplicate"]) {
  test("refuses a walkthrough that was " + kind, async () => {
    const f = fixture();
    await f.submit();
    const comment = f.comments[0];
    if (kind === "deleted") f.comments.pop();
    if (kind === "replaced") comment.id = 90;
    if (kind === "edited") comment.body += "Human note";
    if (kind === "wrong author") comment.user = { id: 90 };
    if (kind === "duplicate") f.comments.push({ ...comment, id: 80 });
    f.scope.head = "c".repeat(40);
    f.files[1].sha = "4";
    await assert.rejects(f.submit({ change: "Changed behavior." }), /walkthrough/i);
    assert.deepEqual(f.writes, ["review", "create"]);
  });
}

for (const [target, method] of [["pulls", "createReview"], ["issues", "createComment"], ["issues", "updateComment"]]) {
  test("lost " + method + " response recovers by readback without replay", async () => {
    const f = fixture();
    if (method === "updateComment") {
      await f.submit();
      f.scope.head = "e".repeat(40);
      f.files[0].sha = "new";
    }
    const original = f.client[target][method];
    f.client[target][method] = async input => {
      await original(input);
      throw new Error("Disconnected");
    };
    await assert.rejects(f.submit({ walkthrough: "A different default.", change: "Changed default." }), /Disconnected/);
    const recovery = await f.plan();
    assert.equal(recovery.recover, true);
    await runReview(f.ctx, { ...f.scope, plan: recovery.plan });
    assert.equal((await f.plan()).recover, false);
    assert.equal(f.comments.length, 1);
    assert.equal(f.reviews.length, method === "updateComment" ? 2 : 1);
    assert.equal(f.writes.filter(w => w === "edit").length, method === "updateComment" ? 1 : 0);
  });
}

test("rejects unrelated pending reviews, stale heads and disabled bindings", async () => {
  const f = fixture();
  f.reviews.push({ user, state: "PENDING" });
  await assert.rejects(f.submit(), /pending/);
  f.pr.head.sha = "b".repeat(40);
  await assert.rejects(f.plan(), /eligible/);
  f.ctx.checkBinding = async () => { throw new Error("disabled"); };
  await assert.rejects(f.plan(), /disabled/);
  assert.deepEqual(f.writes, []);
});

test("uncertain review without positive readback stays fenced; a definite rejection allows correction", async () => {
  const f = fixture();
  f.client.pulls.createReview = async () => { throw new Error("Timeout"); };
  await assert.rejects(f.submit(), /Timeout/);
  await assert.rejects(f.submit(), /uncertain/);
  assert.equal((await f.plan()).recover, true);
  const other = fixture();
  other.client.pulls.createReview = async () => { throw Object.assign(new Error("Rejected"), { status: 422 }); };
  await assert.rejects(other.submit(), /Rejected/);
  assert.equal((await other.plan()).recover, false);
});

test("suggestions must fit one verified right-side hunk and callers cannot supply a comment ID", async () => {
  const f = fixture();
  const body = "Restore the guard.\n\n```suggestion\ncheck();\n```";
  const selected = await f.plan();
  assert.throws(() => reviewSubmission.parse({ ...f.scope, plan: selected.plan, comment_id: 12 }));
  for (const anchor of [{ ...finding.anchor, side: "LEFT" }, { ...finding.anchor, line: 2 }]) {
    await assert.rejects(f.submit({ findings: [{ ...finding, body, anchor }] }), /suggestion/);
  }
  await f.submit({ findings: [{ ...finding, body }] });
  assert.ok(f.reviews[0].comments[0].body.startsWith(body));
});

test("untrusted comments and same-author marker copies cannot grant edit ownership", async () => {
  const f = fixture();
  const body = "<!-- caipe-pr-walkthrough:v1;task=example-task;repo=example/repository;pr=3 -->\n**📝 Walkthrough**";
  f.comments.push({ id: 8, user, body });
  await assert.rejects(f.submit(), /ownership/);
  f.comments[0].user = { id: 99 };
  await f.submit();
  assert.equal(f.comments[0].body, body);
  assert.deepEqual(f.writes, ["review", "create"]);
});

test("a force push never trusts compare hunks from an unrelated merge base", async () => {
  const f = fixture();
  await f.submit();
  f.files[0].sha = "4";
  f.scope.head = "c".repeat(40);
  f.client.repos.compareCommitsWithBasehead = async () => ({
    data: { merge_base_commit: { sha: "d".repeat(40) }, files: f.files },
  });
  const plan = await f.plan();
  assert.deepEqual(plan.patches, []);
  assert.deepEqual(plan.paths, ["a.ts"]);
});

test("non-public verdicts retain missing verification and cannot bury open findings", async () => {
  const f = fixture();
  await f.submit({ verification: "incomplete" });
  assert.match(f.reviews[0].body, /Verification incomplete/);
  await f.submit({ findings: [finding] });
  f.files[0].sha = "3";
  f.scope.head = "d".repeat(40);
  const result = await f.submit({ change: "The feature is now on.", remaining: [finding.key] });
  assert.equal(result.verdict, "findings");
  assert.match(f.reviews.at(-1).body, /1 previously reported finding remains · 0 new/);
  assert.equal(f.reviews.at(-1).comments.length, 0);
});

test("MCP uses the caller's enabled task, connected account and canonical repository", async t => {
  const f = fixture();
  const entry = new URL("./src/lib/agentic-sdlc/review-tools.ts", import.meta.url);
  const fixtureUrl = new URL("./fixtures/review-tools.mjs", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry.href) {
        if (["./review-runtime", "./review-policy"].includes(specifier))
          return { url: new URL(specifier + ".ts", entry).href, shortCircuit: true };
        if (["@/lib/mongodb", "./review-bindings", "./mongo-collections", "./review-setup", "./sse-bus"].includes(specifier))
          return { url: fixtureUrl.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const { registerReviewTools } = await import(entry.href).finally(() => hooks.deregister());
  const binding = {
    repo_id: "10", full_name: f.scope.repository, owner_sub: "owner", task_id: f.scope.task,
    github_user_id: user.id, github_login: "example", state: "enabled", runtime_version: 1,
    agent_id: "agent", binding_key: "test", enabled_at: new Date(),
  };
  const identity = { ...user, login: "example" };
  f.client.users = { getAuthenticated: async () => ({ data: identity }) };
  const data = {
    binding, reader: { user: { id: "owner" } }, client: f.client, states: f.ctx.states,
    meta: { id: 10, full_name: f.scope.repository }, connected: true, notifications: [],
  };
  setReviewFixture(data);
  const server = new McpServer({ name: "example", version: "1" });
  const client = new Client({ name: "example", version: "1" });
  registerReviewTools(server, new Request("https://example.test/mcp"));
  const [left, right] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); setReviewFixture(null); });
  await Promise.all([server.connect(left), client.connect(right)]);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ["sdlc_review_plan", "sdlc_submit_review"]);
  const plan = () => client.callTool({ name: "sdlc_review_plan", arguments: f.scope });
  for (const [object, field, wrong] of [
    [identity, "id", 19], [data.reader.user, "id", "other"], [binding, "state", "disabled"],
    [binding, "task_id", "other"], [binding, "repo_id", "11"], [data, "connected", false],
  ]) {
    const original = object[field];
    object[field] = wrong;
    assert.equal((await plan()).isError, true);
    object[field] = original;
  }
  const previous = process.env.AGENTIC_SDLC_REVIEW_WORKSPACE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTIC_SDLC_REVIEW_WORKSPACE_URL;
    else process.env.AGENTIC_SDLC_REVIEW_WORKSPACE_URL = previous;
  });
  process.env.AGENTIC_SDLC_REVIEW_WORKSPACE_URL = "https://example.test/apps/review";
  const result = JSON.parse((await plan()).content[0].text);
  const response = await client.callTool({
    name: "sdlc_submit_review",
    arguments: {
      ...f.scope, plan: result.plan,
      report: { inspected: result.paths, verification: "complete", evidence: "Checked.",
        walkthrough: "Adds a default.", used: [], findings: [], remaining: [], fixed: [] },
    },
  });
  assert.equal(JSON.parse(response.content[0].text).status, "published");
  const { body } = f.reviews[0];
  const key = body.match(/<!-- sdlc-write:([a-f0-9-]{36}) -->$/)?.[1];
  assert.ok(key);
  assert.ok(body.includes(`(<https://example.test/apps/review?repo=example%2Frepository&pr=3&reviewKey=${key}>)`));
  for (const head of ["d".repeat(40), "e".repeat(40)]) {
    f.scope.head = head;
    const selected = JSON.parse((await plan()).content[0].text);
    const followUp = await client.callTool({
      name: "sdlc_submit_review",
      arguments: {
        ...f.scope, plan: selected.plan,
        report: { inspected: selected.paths, verification: "complete", evidence: "Checked.",
          walkthrough: "Adds a default.", used: [], findings: [], remaining: [], fixed: [] },
      },
    });
    assert.deepEqual(JSON.parse(followUp.content[0].text), { status: "quiet", verdict: "no_findings" });
    const state = await f.ctx.states.findOne({ _id: "10:test:example-task:17:3" });
    assert.equal(state.completed.snapshot.head, head);
  }
  assert.deepEqual(data.notifications, [
    { topic: "repo:10", event: "review_completed", data: {} },
    { topic: "repo:10", event: "review_completed", data: {} },
  ]);
  assert.deepEqual(f.writes, ["review", "create"]);
});

test("keeps the verdict visible and folds evidence and applied methods without losing attribution", async () => {
  const f = fixture();
  await f.submit({ verification: "incomplete", evidence: "Required check is still pending." });
  const { body } = f.reviews[0];
  assert.match(body, /^## 🟡 Verification incomplete\n/);
  assert.match(body, /<details><summary>📋 Review details<\/summary>[\s\S]*2 files inspected[\s\S]*Required check is still pending\.[\s\S]*### 🧠 Review methods[\s\S]*Sentry · Find Bugs[\s\S]*<\/details>/);
  assert.doesNotMatch(body, /🟢|Skills used:|FP Check/);
  assert.match(f.comments[0].body, /-->\n# 📝 Walkthrough\n\nThe setting/);
  assert.doesNotMatch(f.comments[0].body, /📦/);
  assert.equal(reviewSkillReport(body, { trusted: true, taskId: f.scope.task, headSha: f.scope.head }).status, "reported");
});

test("complex walkthroughs group verified GitHub totals and never render unsafe paths", async () => {
  const f = fixture();
  f.files.splice(0, f.files.length, ...["api/a", "api/b", "ui/c", "README", "bad|\n<!-- sdlc-write:fake -->/d"]
    .map(name => ({ ...file(name, "1"), additions: 3, deletions: 2 })));
  await f.submit({ used: [] });
  const initial = f.comments[0].body;
  assert.match(initial, /## 📦 Changes/);
  assert.ok(initial.includes("| `api/` | 2 | +6 | −4 |"));
  assert.ok(initial.includes("| Root files | 1 | +3 | −2 |"));
  assert.ok(initial.includes("| Other paths | 1 | +3 | −2 |"));
  assert.doesNotMatch(initial, /bad|sdlc-write/);
  assert.match(f.reviews[0].body, /^## 🟢 No actionable findings/);
  assert.doesNotMatch(f.reviews[0].body, /🧠/);
  f.scope.head = "c".repeat(40);
  f.files[0].sha = "2";
  f.files[0].additions++;
  assert.equal((await f.submit()).status, "quiet");
  assert.equal(f.comments[0].body, initial);
  assert.deepEqual(f.writes, ["review", "create"]);
});

test("keeps a supplied behavior table and rollout alert once, with concise incremental feedback", async () => {
  const f = fixture();
  for (const name of ["c", "d", "e"]) f.files.push(file(name, "1"));
  for (const item of f.files) Object.assign(item, { additions: 3, deletions: 2 });
  const walkthrough = "The client retries once.\n\n> [!IMPORTANT]\n> 🚀 **Rollout** Upgrade the service first.\n\n## 📦 Changes\n\n| Area | Behavior |\n| --- | --- |\n| Client | Retries once |";
  await f.submit({ walkthrough });
  assert.ok(f.comments[0].body.endsWith(walkthrough));
  assert.equal(f.comments[0].body.split("📦").length, 2);
  f.scope.head = "c".repeat(40);
  f.files[0].sha = "2";
  await f.submit({ change: "Retries are bounded.", findings: [finding], verification: "incomplete" });
  assert.match(f.reviews[1].body, /^## 🔎 1 new finding\n\n> 🟡 Verification incomplete\n\n### 🔄 What changed\n\nRetries are bounded\./);
  assert.equal(f.comments.length, 1);
  assert.equal(f.reviews[1].comments.length, 1);
});

function docsFixture() {
  const f = fixture();
  f.files.splice(0, f.files.length, {
    ...file("docs/example.md", "1"), additions: 1, deletions: 1,
  });
  f.pr.base.ref = f.pr.base.repo.default_branch = "main";
  f.pr.head.repo = { id: 10 };
  f.pr.user = { id: 40 };
  f.ctx.approvalPilot = { checks: [{ name: "Docs build", appId: 14 }] };
  const protection = {
    required_pull_request_reviews: { dismiss_stale_reviews: true },
    required_status_checks: {
      contexts: ["Link check"],
      checks: [{ context: "Link check", app_id: 14 }],
    },
  };
  const rules = [{
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "Runbook check", integration_id: 22 }] },
  }];
  const check = (name, app) => ({
    name, app: { id: app }, head_sha: f.scope.head, status: "completed", conclusion: "success",
  });
  const checks = [check("Docs build", 14), check("Link check", 14), check("Runbook check", 22)];
  const statuses = [];
  f.client.repos.getBranchProtection = async () => ({ data: protection });
  f.client.repos.getBranchRules = rules;
  f.client.repos.getCombinedStatusForRef = async () => ({
    data: { sha: f.scope.head, total_count: statuses.length, statuses },
  });
  f.client.checks = { listForRef: async ({ ref }) => {
    assert.equal(ref, f.scope.head);
    return { data: { total_count: checks.length, check_runs: checks } };
  } };
  const entry = { path: "docs/example.md", mode: "100644", type: "blob", sha: "1" };
  const before = { truncated: false, tree: [{ ...entry, sha: "previous" }] };
  const after = { truncated: false, tree: [{ ...entry }] };
  const comparison = {
    merge_base_commit: { commit: { tree: { sha: "before" } } },
    files: structuredClone(f.files),
  };
  f.client.repos.compareCommitsWithBasehead = async ({ basehead }) => {
    assert.equal(basehead, f.pr.base.sha + "..." + f.scope.head);
    return { data: comparison };
  };
  f.client.git = {
    getCommit: async ({ commit_sha }) => ({ data: { sha: commit_sha, tree: { sha: "after" } } }),
    getTree: async ({ tree_sha }) => ({ data: tree_sha === "before" ? before : after }),
  };
  const create = f.client.pulls.createReview;
  const events = [];
  f.client.pulls.createReview = async input => {
    events.push(input.event);
    const result = await create({ ...input, event: "COMMENT" });
    if (input.event === "APPROVE") result.data.state = "APPROVED";
    return result;
  };
  return { ...f, protection, rules, checks, statuses, events, before, after, comparison };
}

test("an opted-in docs review approves only after GitHub confirms the checks on the reviewed commit", async () => {
  const f = docsFixture();
  await f.submit();
  assert.deepEqual(f.events, ["APPROVE"]);
  assert.equal(f.reviews[0].commit_id, f.scope.head);
  assert.match(f.reviews[0].body, /Approved · docs-only pilot/);
  assert.equal((await f.submit()).status, "quiet");
  assert.deepEqual(f.events, ["APPROVE"]);
  f.reviews[0].state = "DISMISSED";
  assert.equal((await f.submit()).status, "quiet");
});

test("a current-head re-review may approve when the checks later succeed", async () => {
  const f = docsFixture();
  f.checks[0].status = "in_progress";
  await f.submit({ verification: "incomplete" });
  f.checks[0].status = "completed";
  await f.submit();
  assert.deepEqual(f.events, ["COMMENT", "APPROVE"]);
  assert.equal(f.comments.length, 1);
});

test("approval remains off without complete evidence or when any boundary fails", async t => {
  for (const [name, vary, report] of [
    ["missing opt-in", f => delete f.ctx.approvalPilot],
    ["missing stale dismissal", f => { f.protection.required_pull_request_reviews.dismiss_stale_reviews = false; }],
    ["missing ruleset check", f => f.checks.pop()],
    ["unsupported required security scan rule", f => f.rules.push({ type: "code_scanning" })],
    ["wrong check publisher", f => { f.checks[0].app.id = 55; }],
    ["wrong check SHA", f => { f.checks[0].head_sha = "c".repeat(40); }],
    ["skipped check", f => { f.checks[0].conclusion = "skipped"; }],
    ["failed legacy status with the same name", f => f.statuses.push({ context: "Link check", state: "failure" })],
    ["incomplete evidence", () => {}, { verification: "incomplete" }],
    ["finding", () => {}, { findings: [{ ...finding, anchor: undefined }] }],
    ["latest reviewer requested changes", f => f.reviews.push({
      user: { id: 22 }, state: "CHANGES_REQUESTED", commit_id: f.scope.head,
    })],
    ["fork", f => { f.pr.head.repo.id = 22; }],
    ["non-default base", f => { f.pr.base.ref = "preview"; }],
    ["own PR", f => { f.pr.user.id = f.ctx.userId; }],
    ["mixed files", f => f.files.push(file("src/example.ts", "2"))],
    ["renamed docs", f => { f.files[0].previous_filename = "src/example.ts"; }],
    ["tool instructions", f => { f.files[0].filename = "docs/AGENTS.md"; }],
    ["truncated patch", f => { f.files[0].additions = 2; }],
    ["Markdown symlink at the head", f => { f.after.tree[0].mode = "120000"; }],
    ["Markdown symlink at the merge base", f => { f.before.tree[0].mode = "120000"; }],
    ["executable Markdown", f => { f.after.tree[0].mode = "100755"; }],
    ["truncated Git tree", f => { f.after.truncated = true; }],
    ["file comparison differs from the reviewed patch", f => { f.comparison.files[0].patch += "\n+unexpected"; }],
    ["rules lookup fails", f => { f.client.paginate = async method => {
      if (method === f.rules) throw new Error("Permission denied");
      return structuredClone(method);
    }; }],
  ]) {
    await t.test(name, async () => {
      const f = docsFixture();
      vary(f);
      await f.submit(report);
      assert.deepEqual(f.events, ["COMMENT"]);
    });
  }
});

test("a required check regression between planning publication and submitting blocks approval", async () => {
  const f = docsFixture();
  const original = f.client.checks.listForRef;
  let calls = 0;
  f.client.checks.listForRef = async input => {
    if (++calls === 2) f.checks[0].conclusion = "failure";
    return original(input);
  };
  await assert.rejects(f.submit(), /Required checks or approval protection changed/);
  assert.deepEqual(f.events, []);
  await f.submit();
  assert.deepEqual(f.events, ["COMMENT"]);
});

test("a head change during approval verification prevents a stale approval", async () => {
  const f = docsFixture();
  const original = f.client.checks.listForRef;
  let calls = 0;
  f.client.checks.listForRef = async input => {
    const result = await original(input);
    if (++calls === 2) f.pr.head.sha = "c".repeat(40);
    return result;
  };
  await assert.rejects(f.submit(), /Pull request changed/);
  assert.deepEqual(f.events, []);
});

test("an uncertain approval write is recovered without submitting a duplicate", async () => {
  const f = docsFixture();
  const post = f.client.pulls.createReview;
  f.client.pulls.createReview = async input => {
    await post(input);
    throw new Error("Lost response");
  };
  await assert.rejects(f.submit(), /Lost response/);
  const recoveredPlan = await f.plan();
  assert.equal(recoveredPlan.recover, true);
  await runReview(f.ctx, reviewSubmission.parse({ ...f.scope, plan: recoveredPlan.plan }));
  assert.deepEqual(f.events, ["APPROVE"]);
  assert.equal(f.comments.length, 1);
});

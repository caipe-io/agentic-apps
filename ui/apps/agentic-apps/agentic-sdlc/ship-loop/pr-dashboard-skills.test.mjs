import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { setFixture } from "./fixtures/pr-dashboard.mjs";
const sourceUrl = new URL(
  "./src/lib/agentic-sdlc/pr-dashboard.ts",
  import.meta.url,
).href;
const fixtureUrl = new URL("./fixtures/pr-dashboard.mjs", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL === sourceUrl &&
      ["./review-bindings", "./agentic-sdlc-auth", "@/lib/mongodb", "@octokit/rest"].includes(
        specifier,
      )
    )
      return { url: fixtureUrl, shortCircuit: true };
    return next(specifier, context);
  },
});
let getPrDashboard;
try {
  ({ getPrDashboard } = await import("./src/lib/agentic-sdlc/pr-dashboard.ts"));
} finally {
  hooks.deregister();
}
const head = "a".repeat(40),
  old = "b".repeat(40);
function fixture() {
  const usage = `<!-- caipe-pr-skills:v1 ${JSON.stringify({ task: "task", head, used: ["sentry-find-bugs", "trailofbits-fp-check"] })} -->`;
  return {
    binding: { task_id: "task", github_login: "bot" },
    pr: {
      number: 1,
      title: "Example",
      html_url: "https://github.com/example/repo/pull/1",
      user: { login: "author" },
      base: { repo: { id: 1 } },
      head: { sha: head },
      labels: [],
      state: "open",
      updated_at: "2026-11-03T12:00:00Z",
    },
    reviews: [
      {
        id: 10,
        user: { login: "bot" },
        state: "COMMENTED",
        commit_id: head,
        html_url: "https://github.com/example/repo/pull/1#pullrequestreview-10",
        body: `<!-- caipe-pr-review:task=task;head=${head} -->\n${usage}\nA finding.`,
      },
    ],
    comments: [
      {
        id: 20,
        pull_request_review_id: 10,
        user: { login: "bot" },
        commit_id: head,
        original_commit_id: head,
        path: "route.js",
        line: 2,
        html_url: "https://github.com/example/repo/pull/1#discussion_r20",
        body: `Evidence\n<!-- caipe-pr-finding-skills:v1 ${JSON.stringify({ task: "task", head, found_by: ["sentry-find-bugs"], verified_by: ["trailofbits-fp-check"] })} -->`,
      },
    ],
  };
}
async function project(f) {
  setFixture(f);
  return (
    await getPrDashboard(new Request("https://example.test"), "example", "repo")
  ).items[0];
}

test("dashboard projects recorded current-head usage and original finding attribution", async () => {
  const row = await project(fixture());
  assert.equal(row.agent_review.skills.status, "reported");
  assert.equal(row.reviews[0].skills.used.length, 2);
  assert.equal(row.comments[0].skills.foundBy[0].id, "sentry-find-bugs");
  assert.equal(row.comments[0].body, "Evidence");
  assert.equal(row.reviews[0].body, "A finding.");
});

test("an old comment mapped onto a newer diff retains original attribution", async () => {
  const f = fixture();
  f.pr.head.sha = old;
  f.comments[0].commit_id = old;
  const row = await project(f);
  assert.equal(row.agent_review.skills.status, "not_recorded");
  assert.equal(row.comments[0].skills.headSha, head);
});

function quietFixture() {
  const f = fixture();
  Object.assign(f.binding, {
    repo_id: "1", binding_key: "binding", github_user_id: 17, runtime_version: 1, state: "enabled",
  });
  f.pr.base.sha = "c".repeat(40);
  f.pr.head.sha = old;
  f.states = [{
    _id: "1:binding:task:17:1",
    completed: {
      snapshot: { head: old, base: f.pr.base.sha },
      published: { head, id: 10, url: f.reviews[0].html_url },
      verdict: "no_findings",
    },
  }];
  return f;
}

test("each persisted quiet follow-up advances the agent badge while GitHub history stays on the earlier head", async () => {
  const f = quietFixture();
  const initial = await project({ ...f, pr: { ...f.pr, head: { sha: head } } });
  for (const sha of [old, "d".repeat(40)]) {
    f.pr.head.sha = f.states[0].completed.snapshot.head = sha;
    const row = await project(f);
    assert.equal(row.head_sha, sha);
    assert.deepEqual(row.agent_review, {
      status: "no_findings", quiet: true, url: null, skills: { status: "not_recorded", used: [] },
    });
    assert.equal(row.review_status, initial.review_status);
    assert.deepEqual(row.reviews, initial.reviews.map(review => ({ ...review, current_head: false })));
    assert.deepEqual(row.comments, initial.comments);
  }
  for (const verdict of ["incomplete", "findings"]) {
    f.states[0].completed.verdict = verdict;
    assert.equal((await project(f)).agent_review.status, verdict);
  }
});

test("quiet outcomes require a completed state for the live binding and exact diff", async () => {
  for (const change of [
    f => { f.states[0].pending = {}; },
    f => { f.states[0].completed.snapshot.head = head; },
    f => { f.states[0].completed.snapshot.base = head; },
    f => { f.states[0].completed.published.head = old; },
    f => { f.states[0]._id = "1:other:task:17:1"; },
    f => { f.binding.state = "disabled"; },
  ]) {
    const f = quietFixture();
    change(f);
    const row = await project(f);
    assert.equal(row.agent_review.status, "stale");
    assert.equal(row.agent_review.quiet, undefined);
  }
  const f = quietFixture();
  f.stateUnavailable = true;
  const row = await project(f);
  assert.equal(row.agent_review.status, "stale");
  assert.ok(row.missing_signals.includes("agent review state"));
});

test("spoofed authors, absent parent reviews and wrong original commits cannot claim attribution", async () => {
  for (const change of [
    (f) => {
      f.reviews[0].user.login = "intruder";
    },
    (f) => {
      f.comments[0].user.login = "intruder";
    },
    (f) => {
      f.comments[0].pull_request_review_id = 99;
    },
    (f) => {
      f.comments[0].original_commit_id = old;
    },
    (f) => {
      f.reviews[0].body += `<!-- caipe-pr-review:task=task;head=${head} -->`;
    },
  ]) {
    const f = fixture();
    change(f);
    const row = await project(f);
    assert.equal(row.comments[0].skills.status, "unverified");
    assert.deepEqual(row.comments[0].skills.foundBy, []);
  }
});

test("legacy reviews do not inherit the configured catalog as used skills", async () => {
  const f = fixture();
  f.reviews[0].body = `<!-- caipe-pr-review:task=task;head=${head} --> Legacy review`;
  f.comments[0].body = "Legacy finding";
  const row = await project(f);
  assert.equal(row.agent_review.skills.status, "not_recorded");
  assert.equal(row.comments[0].skills.status, "not_recorded");
});

test("pending, dismissed and approval reviews do not establish skill attribution", async () => {
  for (const state of ["PENDING", "DISMISSED", "APPROVED"]) {
    const f = fixture();
    f.reviews[0].state = state;
    const row = await project(f);
    assert.equal(row.comments[0].skills.status, "unverified");
  }
});

test("a capped review page cannot claim the latest current-head skill report", async () => {
  const f = fixture();
  f.reviews = Array.from({ length: 100 }, (_, i) => ({
    ...f.reviews[0],
    id: i + 10,
  }));
  const row = await project(f);
  assert.equal(row.agent_review.skills.status, "unverified");
  assert.ok(row.missing_signals.includes("reviews exceed page limit"));
});


test("hidden provenance does not cause a false summary-truncated notice", async () => {
  const f = fixture(); f.reviews[0].body += "x".repeat(5800);
  const row = await project(f);
  assert.ok(row.reviews[0].body.length < 6000);
  assert.equal(row.reviews[0].body_truncated, false);
});

test("direct lookup opens a closed PR outside the list and matches only its trusted publication", async () => {
  const f = fixture();
  f.pr.state = "closed";
  f.pr.head.sha = old;
  f.list = [];
  const key = "4a639d9f-cb52-48d8-b623-2721424b2654";
  f.reviews[0].body += `\n🔎 [Open in Agentic SDLC](<https://example.test/?pr=1&reviewKey=${key}>)\n<!-- sdlc-write:${key} -->`;
  f.reviews.push({ ...f.reviews[0], id: 11, user: { login: "other" } });
  setFixture(f);
  const req = new Request("https://example.test");
  assert.deepEqual((await getPrDashboard(req, "example", "repo")).items, []);
  const { items: [row] } = await getPrDashboard(req, "example", "repo", "open", 1);
  assert.equal(row.state, "closed");
  assert.equal(row.reviews[0].current_head, false);
  assert.equal(row.reviews[0].review_key, key);
  assert.equal(row.reviews[0].body, "A finding.");
  assert.equal(row.reviews[1].review_key, null);
  await assert.rejects(getPrDashboard(req, "example", "repo", "open", 2), /missing pull/);
});

test("approved and later dismissed pilot reviews keep their exact deep link", async () => {
  const f = fixture();
  const review = f.reviews[0];
  const key = "4a639d9f-cb52-48d8-b623-2721424b2654";
  review.state = "APPROVED";
  review.body += `\n<!-- caipe-pr-approval:v1;task=task;head=${head} -->\n<!-- sdlc-write:${key} -->`;
  const approved = await project(f);
  assert.equal(approved.reviews[0].review_key, key);
  assert.doesNotMatch(approved.reviews[0].body, /caipe-pr-approval/);
  review.state = "DISMISSED";
  f.pr.head.sha = old;
  const historical = await project(f);
  assert.equal(historical.reviews[0].current_head, false);
  assert.equal(historical.reviews[0].review_key, key);
  assert.equal(historical.agent_review.status, "not_reviewed");
});

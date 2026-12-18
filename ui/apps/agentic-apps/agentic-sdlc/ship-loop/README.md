# Agentic SDLC Ship Loop

Full repository-delivery UI extracted from the Apache-2.0 mirror implementation
at the revision recorded in `SOURCE.json`. This includes the overview animation,
repository onboarding, configurable delivery panels, metrics, event feed and
Epic views. It adds a source-backed PR review dashboard.

## Runtime boundary

This is an embedded **CAIPE application**, not a second CAIPE host. It owns its
Next.js UI/API runtime and MongoDB collections. CAIPE supplies app launch,
policy enforcement, navigation, connected credentials and the assistant.
The app publishes page context through `RuntimeBridge`; CAIPE owns the single
assistant launcher and chat panel. Do not render a second floating launcher in
the embedded app.
No TOME code, organization data, shared GitHub token or deployment secrets are
included. The previous Node reference server remains for compatibility with
existing contract fixtures; the published app image now builds this runtime.

- Port: 3030; base path: `/apps/agentic-sdlc`.
- Host registration: preserve the mount path and use the explicit trusted
  `forward-user-access-token` mode. Keep the origin private.
- Verify the original access token against OIDC JWKS, issuer and configured
  audiences. Identity is the stable subject, not an email claim.
- Resolve only the current caller's GitHub connection through CAIPE's
  server-only credential exchange. Repository API/data and stream access are
  checked against that caller's GitHub permissions.
- Use an app-owned MongoDB database and a user restricted to that database.
  Existing platform, credential and other-app databases are not required.
- Forward original GitHub bytes, signature, event and delivery ID to the
  internal webhook route. Every accepted event, including ping, requires a
  valid HMAC. Unknown repositories are rejected. A unique delivery index
  prevents replayed events from creating additional stored events.
- Persist before acknowledgement. Recovery polls unprojected events after a
  restart, with bounded retries and processing leases. Use one runtime replica
  initially because the live notification bus is process-local.

## Configuration

| Variable                            | Purpose                                                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `AGENTIC_SDLC_OIDC_ISSUER`          | Expected OIDC issuer                                                                                                         |
| `AGENTIC_SDLC_OIDC_AUDIENCES`       | Comma-separated accepted audiences                                                                                           |
| `AGENTIC_SDLC_OIDC_JWKS_URL`        | Optional private JWKS URL; issuer verification remains unchanged                                                             |
| `AGENTIC_SDLC_CAIPE_API_ORIGIN`     | Trusted private CAIPE BFF origin for credential exchange and caller-authorized setup                                         |
| `AGENTIC_SDLC_MONGODB_URI`          | App-only database credential                                                                                                 |
| `AGENTIC_SDLC_MONGODB_DATABASE`     | Database name; default `agentic_sdlc`                                                                                        |
| `GITHUB_WEBHOOK_SECRET`             | Server-side signing key shared with the public receiver                                                                      |
| `AGENTIC_SDLC_GITHUB_WEBHOOK_URL`   | Approved public webhook URL; no raw key reaches the browser                                                                  |
| `AGENTIC_SDLC_GITHUB_API_URL`       | Optional GitHub Enterprise REST API base                                                                                     |
| `AGENTIC_SDLC_REVIEW_WORKSPACE_URL` | Optional trusted HTTPS workspace URL used once in published review summaries; no credentials, query or fragment               |
| `AGENTIC_SDLC_REVIEWER_LOGINS`      | Comma-separated GitHub logins allowed to report agent outcomes                                                               |
| `AGENTIC_SDLC_REVIEW_TASK_IDS`      | Comma-separated trusted autonomous review task IDs                                                                           |
| `AGENTIC_SDLC_AUTONOMOUS_ORIGIN`    | Private native Autonomous service origin for signed task hooks; management uses the caller-authorized BFF instead            |
| `AGENTIC_SDLC_REVIEW_MODEL_ID`      | Operator-approved Dynamic Agents model ID for opted-in reviewers                                                             |
| `AGENTIC_SDLC_REVIEW_EXECUTION`     | Set `app` for native autonomous tasks with app-managed review state. Unset requires checkpointed review execution v1. |
| `AGENTIC_SDLC_GITHUB_MCP_ID`        | GitHub MCP server ID; default `mcp-github`                                                                                   |
| `AGENTIC_SDLC_MANAGED_REVIEW_TASKS` | JSON object mapping lowercase `owner/repo` to an existing externally managed task ID; blocks duplicate provisioning/dispatch |
| `SHIP_LOOP_ENABLED`                 | Explicit `false` disables domain routes                                                                                      |

## PR view

Set the runtime environment variable `AGENTIC_SDLC_VIEW=pull_requests` for a
focused PR workspace. The landing page opens the first authorized repository
with a repository selector, current-head review/CI summaries, searchable PRs,
inline feedback and a PR-only activity feed. It hides the issue/Epic, deployment,
simulation and panel-configuration views. Direct Epic links return to the
repository workspace. Leave this variable unset to retain the full Ship Loop.
The original animated delivery-loop graphic remains as a compact 360px header illustration. The workspace keeps the PR list and does not add visual boards. One caller-identity GitHub request supports personal filters.

This is a presentation choice, not an authorization boundary or ingestion filter.
All existing webhook ingestion, persisted history, credentials and MCP routes
remain available under their existing access checks.

The focused activity query filters PR events and PR-linked comments/checks
before pagination. The feed reports its bounded scan window. Review bodies
remain plain text, with source links and truncation notices. Earlier-head reviews
and outdated comments stay available through an explicit history toggle.

Open a repository and use the PR section to inspect draft/open/closed/merged
state, head SHA, current-head check runs and commit statuses, reviews, inline
comments and CAIPE task markers. Review and CI signals do not establish merge
permission. Comments can include resolved/outdated history. Results are bounded
and the UI reports incomplete or unavailable signals, never a fabricated pass.

Webhook projection updates trigger a debounced refresh. Manual GitHub refresh
is also available. The existing repository sync reconciles current GitHub
issues and PRs after missed deliveries. PR review and CI details are read live.
Optional legacy synthetic insight panels return unavailable responses until
source-backed providers are configured. Simulation is absent from this runtime.

## Build

```sh
npm ci --ignore-scripts
npm run build
```

The application image uses `build/Dockerfile.agentic-sdlc`. The standard
multi-application build/release matrix selects it from `apps.manifest.json`.
Never disable JWT verification or use a shared fallback GitHub token to make a
private repository appear connected. Keep webhook ingestion on a separate
queue from autonomous execution so both consumers receive their events.

## Developer review filters

The compact toolbar combines these filters within the newest 20 PRs in the
selected state. It is not a repository-wide GitHub search. A visible count and
empty state retain that scope; label choices come from this same snapshot.

- **My involvement:** My PRs, review requested directly from my connected GitHub
  login, or human reviews submitted by me (including history). Team review
  requests are not expanded. Personal filters are disabled if caller identity
  cannot be retrieved. Agent-marked reviews do not count as human reviews.
- **GitHub review:** current-head approval present, changes requested, awaiting
  review, or comment present. Dismissed and earlier-head approvals never count
  as approval of the current head. These are review signals, not a complete
  branch protection evaluation or permission to merge.
- **Agent review:** no findings, findings raised, incomplete, reviewed without
  a verdict, stale after new commits, absent, or unavailable/unverified.
- **Author / reviewer handles:** select a suggested handle or type an exact
  GitHub login, with optional `@` and case-insensitive matching. Author selects
  PRs authored by that login. Reviewer selects direct review requests, submitted
  non-agent reviews (including history), or either. Author and reviewer combine
  with AND and with the other filters. Suggestions come from the loaded snapshot;
  typing an absent handle yields no matches within that snapshot. Team requests
  are not expanded. These controls add no GitHub API requests.
- **Filters:** author/reviewer handles, PR state, label and check status, plus
  free-text search over PR number, title, author and labels. Clear filters restores
  the default open view and clears handles and reviewer role. Handles also reset
  when switching repositories.

CI, review and inline-comment counts share one disclosure line per PR. Selecting
a count expands its existing evidence in place. History stays available without
an always-visible extra row. The original header animation remains compact.

### Docs approval pilot

The server-side `AGENTIC_SDLC_DOCS_APPROVAL_PILOT` setting defaults to empty.
Each entry names an exact repository and the reviewer login bound to its
existing Agentic SDLC task. Pin at least one current CI check to the GitHub App
that publishes it. Use environment-owned deployment configuration to opt in.

```json
{
  "example/docs": {
    "reviewer": "example-bot",
    "checks": [{ "name": "Docs build", "appId": 12345 }]
  }
}
```

- The pilot covers same-repository PRs to the default branch with only added or
  modified regular Markdown files under `docs/` or the root README. Tool
  instruction files, symlinks, executable files and partial diffs are excluded.
- A fresh review must inspect every changed document and finish without findings.
  An outstanding request for changes keeps the review comment-only.
- GitHub must dismiss stale approvals on new pushes. The runtime reads classic
  protection and active rulesets, checks the configured CI checks and every
  named required check on the reviewed SHA, and rechecks the PR before writing.
  Missing, pending, skipped, failed or unsupported evidence keeps the review
  comment-only. GitHub still applies its own merge rules.
- The normal PR event starts inspection. Use **Re-review** after CI finishes if
  the first review ran while checks were pending. Re-review can publish the
  first approval of that SHA. Repeat reviews of an already approved SHA stay
  quiet, including after a human dismisses the approval.
- To stop the pilot, remove its entry from the deployment configuration.
  Existing GitHub reviews remain in the PR history.

### Agent outcome protocol

The first completed inspection normally publishes a concise GitHub **COMMENT** review
and one **📝 Walkthrough** conversation comment. The walkthrough explains the
current behavior, affected users and any verified fallback or rollout dependency.
The runtime adds the walkthrough heading and a text-labeled verdict. Open
**📋 Review details** for verification evidence and the methods applied.
A green verdict requires completed verification. Yellow indicates a gap.

Published reviews include an advisory merge-risk score from 1 to 5. The
runtime starts at 1 and adds one point each for changes beyond documentation,
edits in deployment, access control, migration or dependency files, and diffs
with at least 15 files or 500 changed lines. Unresolved findings and failing
CI on the reviewed commit add two points each, capped at 5. Incomplete
verification appears as **Unrated**. GitHub branch protection governs merging,
and CI changes alone leave the review quiet.

Complex walkthroughs can group paths by behavior in a **📦 Changes** table.
For five or more files without a supplied table, the runtime groups GitHub
line counts into at most six rows. A verified rollout or fallback can appear
in an **Important** alert. Existing tasks receive the renderer on deployment.
Saved prompt and skill changes require a separate owner update and scan.

| Subsequent commit | Public feedback |
| --- | --- |
| New verified defect | 🆕 New finding with evidence and a minimal fix inline when possible |
| Meaningful behavior, contract or rollout change | 🔄 Describe the change since the last published review |
| Previously reported defect verified fixed in source | ✅ Link the original thread and cite the correction |
| Equivalent rebase, formatting, CI alone or unchanged findings | No GitHub writes |

Combine qualifying updates in one review. Edit the walkthrough in place only
when its content changes. Select files since the last completed inspection,
including quiet pushes. Summarize public changes since the last published
review. Record every verdict in task history. The
dashboard continues to require a submitted review for the current SHA, so a
quiet push can leave the prior GitHub verdict marked stale.
The advisory verdict is separate from non-agent GitHub approval and live CI.
Never infer no findings from review presence, prose or a passing check.

Configure both reviewer-login and task-ID allowlists. The review must be from
one of those logins and contain the existing task marker with a head matching
GitHub's review `commit_id`. A current-head verdict additionally requires exactly
one marker of this form in the same review body:

```text
<!-- caipe-pr-review:task=TASK_ID;head=HEAD_SHA -->
<!-- caipe-pr-verdict:v1;task=TASK_ID;head=HEAD_SHA;result=no_findings -->
```

Allowed results are `no_findings`, `findings`, and `incomplete`. Task and head
must agree across both markers and the current PR head. `no_findings` means no
actionable findings after source inspection and applicable current-head
verification. Pending, failed, skipped, missing, or stale required evidence
produces `incomplete` when there are no actionable findings. If essential source
or prior review history is unavailable, record the limitation in task history.
Verified actionable findings produce `findings`, including findings reported
in the summary because inline publication failed.
The latest submitted trusted report for the current head wins. New commits
invalidate an earlier report; old prose-only reviews remain reviewed without a
verdict. A missing allowlist never grants trusted attribution. Review author and
markers are an attribution boundary, not cryptographic proof of model execution.

## Connect a repository and optionally enable reviews

The compact PR workspace retains explicit onboarding through **Add repository**,
**Connection & agent**, and an in-app **Connection guide**. Registration is never
inferred from a webhook or from the repositories a user can see.

1. Connect GitHub in the host's Credentials page and authorize organization SSO
   when required. The connected account needs repo admin access and permission
   to read/manage repository webhooks. Do not paste a token or webhook secret
   into this app.
2. Find a repository using that account or enter exact `owner/repo`, explicitly
   select it, and connect. The server verifies current admin permission, creates
   or updates only the hook matching the configured public URL, and registers
   the canonical GitHub repository ID. Other hooks, existing subscribed events,
   app history, label mappings and review settings are preserved on reconnect.
3. Setup loads current GitHub state and requests GitHub's test **push** delivery
   through the public receiver. This creates no commit and does not fire a
   PR-only reviewer. Signed receipt evidence is separate from mere hook creation.
   Empty repositories or unavailable test delivery may wait for a normal event;
   the UI reports this as unverified. The receiver must fan out the configured
   event types, including `push`, to the app's independent queue.
4. Review activation is a separate, default-off action. Select an owner team and
   explicitly enable it. The current repo administrator must also have host
   Autonomous entitlement, owner-team/agent/tool permissions, and the configured
   model. The conformance skill must pass its security scan. All resource
   management uses the original caller bearer through normal host authorization;
   this app never impersonates ownership headers or uses an admin service token.
5. Setup creates a private scanned conformance skill, a team-owned repository
   reviewer with a narrow GitHub tool allowlist, and a user-owned native webhook
   task. Future non-draft `pull_request.opened`, `pull_request.synchronize` and
   `pull_request.ready_for_review` events can post a concise **COMMENT** review
   with up to five new inline findings using the enabling user's connected
   GitHub credentials. Grant read access to contents, PRs, checks and statuses,
   plus permission to submit reviews and create and edit conversation comments.
   Registration, refresh and synchronization do not trigger retroactive reviews.
6. Turn future reviews off in **Connection & agent**. This stops app dispatch
   first, then disables the owner's native task. An already-running review can
   finish; historical feedback remains. The task owner can also stop/manage runs
   through Autonomous. Other administrators cannot take over a binding silently.

Review outcomes remain advisory and tied to the actual current head. Security
and documented style evidence may be `Not verified`; a missing scan is not a
pass. The agent cannot approve, request changes, change code/workflows, merge or
deploy. Native runtime permissions remain authoritative at every run. Team
members able to edit the agent can change its behavior through normal host
permissions; operators should restrict that access appropriately.

Drafts are skipped. Deduplicate inline findings across commits and all prior
human and automated feedback. Require a concrete trigger, changed-code cause,
impact and minimal fix. Keep the walkthrough and review summary each under 120
words and each inline finding under 150 words plus a small suggested patch.

For a self-contained fix on one contiguous range of the new diff, include a
GitHub `suggestion` block with the complete replacement and original indentation.
Use prose for deleted lines, uncertain ranges and multi-part changes. The
reviewer never applies suggestions. Label category and, when clear, effort
(e.g. **🎯 Functional Correctness** · **⚡ Quick win**).

Published findings use labeled Unicode severity cues: 🔴 Critical, 🟠 Major,
🟡 Minor, and 🔵 Review info for relevant context. Minor still means an evidenced
logic defect; optional test/style suggestions stay suppressed. A summary includes
one workspace footer when `AGENTIC_SDLC_REVIEW_WORKSPACE_URL` is configured.
The runtime adds the verified repository (`repo`), pull request number (`pr`) and
publication identifier (`reviewKey`) to the configured base URL. The workspace
fetches that PR directly with the viewer's GitHub connection, including closed
PRs. It expands the matching trusted review, including earlier commits. If the
review is unavailable, the workspace links to GitHub for the full history.
The identifier grants no access. Repository-only links still open the list.
Dashboard status badges use the same semantic color families with text labels
and readable light/dark variants; a generic findings status does not infer severity.
When the bound reviewer completes a quiet follow-up, the dashboard shows its
saved verdict for that head and base. Earlier published feedback remains in the
review history.

The public receiver must verify the original GitHub HMAC and preserve event,
delivery ID and signed payload when forwarding to the app. Configure preexisting
reviewers in `AGENTIC_SDLC_MANAGED_REVIEW_TASKS` **before enabling onboarding** to
avoid a second review path for the same repo. Their existing queue/task/skill is
preserved and managed in Autonomous rather than by this app. An example mapping
is `{"example/repository":"existing-review-task-id"}`.

### Durable review dispatch and recovery

Only registered, signed `opened`/`synchronize`/`ready_for_review` events for an
open, non-draft PR and an enabled binding create a review outbox entry in the
same persisted event document. The app signs
its serialization with that task's separate high-entropy secret and preserves
the original delivery ID. Native per-task HMAC validation, structured repo/action
filters and durable delivery deduplication remain enabled. Manual repo sync
creates no review outbox entry. Dispatch acceptance is not review completion.

Recovery runs every 15 seconds with leases, bounded batches, exponential retry
and an eight-attempt cap. Failures/uncertain final attempts remain inspectable in
the stored event; the connection panel exposes the binding's latest delivery
status, while actual findings and run results belong in Autonomous/GitHub. Review
prompts also guard duplicate findings across heads, draft/stale heads and a connected
user's unrelated pending review. A repo rename requires reconnect plus explicit
disable/re-enable before reviews target the new canonical name.

The saved conformance file includes a SKILL.md manifest. If setup stopped
before agent and task creation because the original generated file lacked
a manifest, retry setup as its owner. Only the exact unscanned template is
repaired in place. The saved file must match and pass scanning before setup
continues. Customized skills require explicit migration.

Existing reviewers retain their saved policy after an app update. Adopting the
new defaults involves the private skill's `skill_content` and task `llm_prompt`
(followed by a passing security rescan), the autonomous task's `prompt` and
`trigger.filter`, and the agent's `system_prompt` and `updated_at` cache version.
Use the templates in `review-policy.ts` and `review-eligibility.ts`. The
reviewer needs the exact GitHub read allowlist in `REVIEW_TOOLS` and only
`sdlc_review_plan` and `sdlc_submit_review` from `agentic_sdlc`. Remove direct
GitHub comment, reaction and review writes. Keep the general app assistant
on its two read tools. Update and rescan the private skill, update the agent
prompt and tools, then have the owner re-enable the binding through setup
to pin the numeric GitHub account and runtime version. An image update alone
does not migrate saved reviewers. Resolve any existing walkthrough manually
before adopting this runtime. It never claims a comment by marker alone.

### Persistent review state

The app MCP endpoint uses the verified caller and connected GitHub account.
Both must match the enabled owner binding, task and registered repository.
The runtime checks PR eligibility and the requested commit before writing.

- `sdlc_review_plan` accepts repository, task, PR number and head SHA. A
  best-effort 👀 reaction marks first pickup. It fingerprints each PR
  file's blob, status, previous path and patch. A new base requires full
  inspection. Otherwise it returns changed paths, paths dropped from the PR,
  open finding keys and up to 24 KB of comparison hunks. Read omitted patches
  at the pinned commits. Truncated inventories or more than 200 files stop
  the review.
- `sdlc_submit_review` checks the plan revision, exact file coverage and a
  disposition for every tracked finding. The agent supplies evidence and
  stable root-cause keys. The runtime suppresses repeated keys, exact
  repeats of the last published change summary and quiet
  updates, renders the verdict and attribution, and sends a single COMMENT
  review with inline findings. It accepts no GitHub comment ID from the model.
- `sdlc_pr_review_state` stores the latest completed file fingerprints,
  published review reference and change digest, open finding keys and titles, and walkthrough
  ID and body digest per repository, binding, task, GitHub account and PR.
  It stores the intended walkthrough temporarily while a write is pending.
  MongoDB revision checks serialize competing submissions.
- A walkthrough edit requires the saved ID, numeric author, unchanged body
  digest and one matching task/repository/PR marker in that PR's comments.
  Deleted, replaced, ambiguous or manually edited comments block the edit.
- After an interrupted write, request a new plan. If `recover` is true, submit
  that plan without a report. The runtime checks GitHub for the exact prior
  write before continuing. If the outcome remains unknown, inspect the
  review and comment history before reconciling the pending record. Never
  blindly retry a create or clear the record while a write may be in flight.

Published reviews include the reviewed SHA, outcome marker, coverage and actual
CI/inspection limits. Retries must not duplicate task/head markers.
Incomplete inspections remain in task history and must not claim no findings.
Earlier unresolved findings must be rechecked against the current code. Neither
a no-findings result nor silence is GitHub approval.

`sdlc_review_bindings` lives only in the app database. Task
secrets are AES-256-GCM encrypted, bound to the immutable connection key, using an
HKDF-derived key from the server-managed webhook secret. Raw task keys never
reach the browser. Back up this database and its operator-managed master key
together. **Before rotating the webhook master key**, disable bindings and
rewrap their secrets or explicitly re-enable them with the new key; do not
silently rotate it underneath active review bindings. Do not connect this app's
review dispatcher to a public unauthenticated management API.

GitHub's test-delivery behavior is documented in the
[repository webhook REST API](https://docs.github.com/en/rest/repos/webhooks#test-the-push-repository-webhook).

### Re-review from the PR dashboard

Each PR card has **Re-review** for its displayed commit. Open, non-draft PRs
can be submitted to the existing configured reviewer; the list remains visible
while inline status tracks submission, queueing and execution. Completion means
the run finished, not that GitHub approved the PR or that no defects exist.
The current-head verdict and task history remain the review evidence.

The app server re-fetches the PR, rejects changed heads, and verifies the enabled
repository binding. It returns a PR snapshot and non-secret task identifiers;
it does not impersonate the bot or submit a run. The browser then uses the
host's session-authorized Autonomous API to check the task and submit that
snapshot. Only the task owner or a platform administrator with Autonomous access
can run it. Delegated app bearer tokens do not inherit browser-session admin
privileges and are not used for these task operations. Signing keys and browser
session credentials are never forwarded to the app server.

Retries reuse a request UUID to avoid duplicate submissions. Status polling uses
the same host session and stops after 20 minutes; the run can continue in
Autonomous history. An older deployment or saved policy returns an availability
message, not a request to grant the user broader permissions.

Rollout order: deploy Autonomous with `manual_run_context_version: 1`, then
this app. Existing saved reviewers need the manual-review task policy marker
`caipe-pr-manual-review-policy:v1` and the current publication policy in their saved task,
agent and private skill prompts, followed by a passing private-skill scan.
Do not overwrite customized prompts or tool scopes. Until migrated, the button
returns a setup message rather than running an older task without PR context.
Newly configured reviewers use the updated policy automatically.

Manual re-review inspects an already reviewed commit again. Previously reported
findings and unchanged clean summaries are not posted again; a new distinct
finding can be published after all normal identity, draft and current-head checks.


### Reloading a saved reviewer policy

Save Autonomous task updates through the authenticated task update API
(`PUT /api/autonomous/tasks/{id}`), preserving the complete task configuration,
ownership, agent, metadata, enabled state and webhook signing key. This API also
re-registers the task in the running webhook/scheduler registry. Direct MongoDB
updates alone leave the old task prompt active in that registry until reload.
If a migration already updated the database, re-save that same configuration
through the API; do not rotate the signing key or restart unrelated tasks.

Verify the runtime registration and the next genuine run's `request_prompt`
against the expected policy version or prompt hash. A database read or a passing
skill scan alone does not prove which task prompt the live receiver will use.
Do not trigger a public review merely to test configuration reload. Existing run
snapshots remain historical evidence and must not be rewritten.

### Running version

A sticky bar at the top of every Agentic SDLC view displays the running image's
release version and short commit SHA. Hover over it for the full commit SHA.
The release pipeline supplies `APP_BUILD_VERSION` and `APP_BUILD_REVISION` to
the image; the server reads them at runtime, so preview and production show
their own deployed build. Missing metadata is explicitly shown as unavailable.
The indicator uses the selected appearance theme's colors.

### Review inspection policy

The versioned inspection policy requires tracing the changed execution path and
checking guarantees when a route/helper/provider is replaced. Relevant controls
may live in unchanged callers or middleware. Mocked boundary tests do not prove
that those controls still apply. Before a clean result, inspect concrete
change-specific failure scenarios and recheck unresolved prior findings.

See `evals/` for read-only defect/control calibration cases. Deploying an app
image does not update saved skills, system prompts or task prompts. Migrate
compatible saved reviewers explicitly, run the private-skill security scan,
save the task through the canonical API to reload its runtime, and verify the
version in actual run evidence. Preserve custom instructions, tools and models.


## Review skill provenance

New review connections attach **original upstream files unchanged** from GitHub
Skill Hubs. No shortened method bodies are copied into prompts or a per-repository
skill. `review-upstream-lock.json` records exact repository commits, entry paths
and Git blob IDs for every original method and supporting file. The gateway
imports and scans the full packages; onboarding checks those bytes before
attaching stable Hub IDs. Agent-owned SHA-256 pins make changed, missing or
unscanned packages fail closed at runtime. URLs are attribution, not a request
for the model to download instructions during a review.

Register these GitHub hubs through the gateway's Skills administration, pinning
the revisions in the lock file and granting the reviewer owner team access:

- `getsentry/skills`: include `skills/find-bugs/`.
- `trailofbits/skills`: include `plugins/differential-review/skills/`,
  `plugins/fp-check/skills/`, and `plugins/variant-analysis/skills/`.
- `anthropics/claude-plugins-official`: include `plugins/code-review/commands/`;
  additionally select the original entry `plugins/code-review/commands/code-review.md`.
  This is command Markdown upstream, not a rewritten SKILL.md.

Refresh and scan before enabling reviews. Required references, CodeQL templates
and SVG text assets remain unchanged and are included in the package pins.
Native plugin dependencies and tool names do not grant new execution authority;
record an incomplete pass when essential verification is unavailable. CAIPE's
repository, read-only phase and publication guards remain a separate wrapper.

Existing/customized reviewers need an explicit scoped migration. Preserve
ownership, tools, model and trigger/signing key. Verify actual original-file
reads in a fresh read-only calibration, then detach and delete only the old
adapted methods that have no remaining agent references. Keep the orchestration
skill and historical evaluation records. An image rollout alone does not update
saved reviewer attachments or policies.

### Bounded execution and review presentation

Set `AGENTIC_SDLC_REVIEW_EXECUTION=app` to run review planning before
inspection on a host with standard autonomous webhook and manual context v1
support. The app MCP server needs forwarded caller identity, credential exchange
and an app database. This mode has no host phase checkpoints or resume action.

By default the review service must advertise `review_execution_version=1`
before new connections activate. The host performs full read-only inspection
before the publication coordinator calls the runtime tools. The incremental
plan narrows publication work in this mode. The host retains its full inventory,
token-sized related-file groups,
cross-group verification and a single publication phase. Inspection phases have
narrowed read-only tools and fresh contexts. Failed multi-file groups split;
completed groups are persisted and can resume without repeating them. Every
phase has a time/report budget; large files are read in pages and incomplete
coverage never becomes a clean result. Checkpoints expire after seven days.

The UI distinguishes completed, incomplete, skipped, failed and unavailable
outcomes, including legacy transport-success runs with incomplete verdicts.
**Resume review** uses the authenticated task owner's checkpoint and is disabled
after an uncertain publication. A new Re-review request inspects again.

GitHub findings use Unicode severity and text labels, short titles, and optional
collapsed evidence/details. The dashboard renders a safe Markdown subset with
light/dark semantic colors, without executing comment HTML or embedded images.

The calibration runner now requires an exported, scanned original Hub catalog
snapshot. It never falls back to local adapted prompts. See `evals/README.md`.

Each PR card lists **Skills used · reviewer reported** for its latest trusted
current-head review. Individual review details keep historical reports, and
inline findings separate attributed discovery from verification. Links point to
an allowlisted catalog of the five pinned original Sentry, Trail of Bits and
Anthropic skills. These are methods within a combined reviewer, not independent
plugin invocations; the metadata does not prove causal ownership of an issue.

The reviewer records a compact visible skill line plus a hidden JSON marker:

```text
<!-- caipe-pr-skills:v1 {"task":"review-task","head":"<40-character reviewed SHA>","used":["sentry-find-bugs","trailofbits-fp-check"]} -->
<!-- caipe-pr-finding-skills:v1 {"task":"review-task","head":"<same SHA>","found_by":["sentry-find-bugs"],"verified_by":["trailofbits-fp-check"]} -->
```

Only the existing trusted reviewer/task binding can establish a report. The
parser requires an exact task and review SHA, unique markers, bounded payloads,
allowlisted IDs and finding attribution contained in the parent review's used
set. Inline comments must match the original submitted COMMENT review's ID,
author and original commit; GitHub remapping a comment to a newer diff must not
relabel its original attribution. Pending/dismissed reviews and incomplete review
pages cannot establish latest usage. Unknown IDs, bad bindings or ambiguous
metadata show as unverified. Marker data never authorizes tools or actions.

Legacy reviews show **Not recorded**; do not infer usage from category, current
configuration or an earlier run, and do not rewrite old comments to add tags.
Roll out the UI/parser before migrating persisted reviewer prompts to the new
reporting policy. New default reviewers include it; existing customized prompts
need a scoped, scanned migration through the canonical task API. Review/comment
publication and per-head deduplication rules still apply. No production
credentials or live review writes are needed for the fixture tests.

UI rendering checks run with `npm run test:ui` and are also required by the
app's build command, so the existing CI/release build jobs run them after
installing the pinned UI dependencies. Root `npm test` covers parsing and
projection without needing UI dependencies in the general test job.

## Appearance

- Follows Grid light/dark mode and validated host palette updates without reloading.
- Standalone pages follow the system preference. The external `public/theme.js` initializes before paint and validates the same-origin parent handshake.
- Neutral surfaces, teal outlined stage icons, and section dividers share Grid’s visual language. Status colors adapt to both modes.
- Run `npm run test:ui`, `npm run typecheck`, and `npm run build` to verify the frontend.

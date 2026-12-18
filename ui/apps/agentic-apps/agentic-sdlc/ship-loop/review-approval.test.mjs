import assert from "node:assert/strict";
import test from "node:test";
import { docsApprovalPilot, docsOnly } from "./src/lib/agentic-sdlc/review-approval.mjs";

const optIn = '{"example/docs":{"reviewer":"example-bot","checks":[{"name":"Docs build","appId":14}]}}';
test("deployment configuration opts in an exact repository and authenticated reviewer only", () => {
  assert.deepEqual(docsApprovalPilot("example/docs", "example-bot", optIn),
    { checks: [{ name: "Docs build", appId: 14 }] });
  assert.equal(docsApprovalPilot("example/infra", "example-bot", optIn), undefined);
  assert.equal(docsApprovalPilot("example/docs", "test-user", optIn), undefined);
  for (const bad of [undefined, "invalid", '[]', optIn.replace("14", "0"),
    '{"example/docs":{"reviewer":"example-bot","checks":[]}}'])
    assert.equal(docsApprovalPilot("example/docs", "example-bot", bad), undefined);
});

test("only complete Markdown file patches qualify", () => {
  const f = { filename: "docs/guide/start.md", status: "modified", additions: 1, deletions: 1,
    patch: "@@ -2 +2 @@\n-previous\n+current" };
  assert.equal(docsOnly([f]), true);
  assert.equal(docsOnly([]), false);
  for (const filename of ["docs/settings.yaml", "docs/.github/workflows/build.md",
    "docs/../file.md", ".github/README.md", "docs/AGENTS.md"])
    assert.equal(docsOnly([{ ...f, filename }]), false);
  assert.equal(docsOnly([{ ...f, status: "removed" }]), false);
  assert.equal(docsOnly([{ ...f, additions: 2 }]), false);
});

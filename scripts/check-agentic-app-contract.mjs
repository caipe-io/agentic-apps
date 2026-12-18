import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const apps = [
  ["agentic-sdlc", "Agentic SDLC", "/apps/agentic-sdlc"],
  ["finops", "FinOps Command Center", "/apps/finops"],
  ["weather", "Weather Lab", "/apps/weather"],
  ["litellm", "LiteLLM Usage Dashboard", "/apps/litellm"],
  ["ec2", "AWS Resource Dashboard", "/apps/ec2"],
  ["secops", "SecOps Review", "/apps/secops"],
  ["oss-repo-management", "OSS Repo Report Card", "/apps/oss-repo-management"],
  ["jira-project-dashboard", "Jira Project Dashboard", "/apps/jira-project-dashboard"],
];

const sourceRoot = "ui/apps/agentic-apps";

for (const [appId, expectedName, expectedMountPath] of apps) {
  const appRoot = join(sourceRoot, appId);
  const manifestModule = await import(pathToFileURL(join(appRoot, "manifest.mjs")));
  const manifest = Object.values(manifestModule).find(
    (value) => value && typeof value === "object" && value.id === appId,
  );
  assert.ok(manifest, `${appId}: manifest export is missing`);
  assert.equal(manifest.displayName, expectedName, `${appId}: display name drifted`);
  assert.equal(manifest.runtime.mountPath, expectedMountPath, `${appId}: mount path drifted`);
  assert.equal(manifest.runtime.chrome, "iframe", `${appId}: runtime must use the iframe chrome contract`);
  assert.equal(manifest.ui.surface, "hosted", `${appId}: UI surface must be hosted`);
  assert.equal(manifest.assistant?.enabled, true, `${appId}: assistant must be enabled`);
  assert.ok(manifest.assistant?.agentId, `${appId}: assistant agent binding is missing`);
  const expectedHealthEndpoint = manifest.runtime.preserveMountPath
    ? `${expectedMountPath}/health/ready`
    : "/health/ready";
  assert.equal(manifest.health?.endpoint, expectedHealthEndpoint, `${appId}: readiness endpoint drifted`);

  const registration = JSON.parse(await readFile(join(appRoot, "deploy/caipe/agentic-app.json"), "utf8"));
  assert.equal(registration.runtime?.type, "remote", `${appId}: runtime type must be remote`);
  assert.ok(registration.runtime?.target, `${appId}: runtime target is missing`);
  assert.equal(registration.visibility, "private", `${appId}: registration must default to private visibility`);
  assert.equal(registration.createdBy, "deployment-owner", `${appId}: registration owner is missing`);
  assert.equal(registration.assistant?.name, manifest.assistant.agentName, `${appId}: assistant name drifted`);
  assert.ok(registration.assistant?.label, `${appId}: assistant popup label is missing`);
  assert.deepEqual(
    registration,
    {
      ...registration,
      id: appId,
      name: expectedName,
      runtime: { ...registration.runtime, mountPath: expectedMountPath },
      assistant: {
        ...registration.assistant,
        agentId: manifest.assistant.agentId,
        contextEndpoint: "/api/context",
      },
      healthEndpoint: expectedHealthEndpoint,
    },
    `${appId}: registration shape is invalid`,
  );
  assert.deepEqual(
    [...registration.requiredScopes].sort(),
    [...manifest.access.tokenScopes].sort(),
    `${appId}: registration scopes do not match the manifest`,
  );

  const server = await readFile(join(appRoot, "server.mjs"), "utf8");
  const contractSource = appId === "ec2"
    ? server + (await import(pathToFileURL(join(appRoot, "command-center.mjs")))).renderCommandCenter({ compact: true, basePath: expectedMountPath, appPath: expectedMountPath, configuration: { accounts: [{ profile: "primary", accountId: "111111111111" }], regions: ["us-east-1"], agentId: manifest.assistant.agentId, powerProfiles: [], labelsEnabled: false, resourceExplorer: true, shutdown: { title: "Shutdown plan", stopDate: null, resumeDate: null } } })
    : appId === "secops"
    ? server + (await import(pathToFileURL(join(appRoot, "dashboard.mjs")))).renderSecopsDashboard({ basePath: expectedMountPath, appPath: expectedMountPath, configuration: { accounts: [], regions: [], repos: [], assistantId: manifest.assistant.agentId } })
    : appId === "finops"
    ? server + (await import(pathToFileURL(join(appRoot, "dashboard.mjs")))).renderFinopsDashboard({ compact: true, basePath: expectedMountPath, appPath: expectedMountPath, configuration: { accounts: [{ profile: "primary", accountId: "111111111111" }], cacheTtlMs: 28800000 }, agentId: manifest.assistant.agentId })
    : appId === "litellm"
    ? server + (await import(pathToFileURL(join(appRoot, "dashboard.mjs")))).renderLiteLlmDashboard({
        compact: true,
        basePath: expectedMountPath,
        appPath: expectedMountPath,
        agentId: manifest.assistant.agentId,
      })
    : server;
  for (const requiredText of [
    '"/health/live", "/health/ready", "/healthz"',
    'url.pathname === "/api/context"',
    "caipe.agenticApp.context.v1",
    // These dashboards rely on the host launcher and still publish the current context.
    ...(["litellm", "ec2"].includes(appId) ? [] : ["caipe.agenticApp.assistant.open.v1"]),
    'version: "1.0"',
    "window.location.origin",
  ]) {
    assert.ok(contractSource.includes(requiredText), `${appId}: missing ${requiredText}`);
  }

  if (appId === "jira-project-dashboard") {
    assert.ok(
      server.includes("response_format:"),
      `${appId}: dashboard invocation must provide its structured response schema`,
    );
    assert.ok(
      !server.includes("ensureStructuredResponseAgent"),
      `${appId}: runtime agent metadata must not block a request-scoped response format`,
    );
  }
}

// Presentation Generator uses the canonical v2 app contract and shared native
// tools for any authorized agent; it does not require a dedicated popup agent.
const { PRESENTATIONS_MANIFEST: presentation } = await import('../ui/apps/agentic-apps/presentations/manifest.mjs');
assert.equal(presentation.id, 'presentations');
assert.equal(presentation.apiVersion, '2.0');
assert.equal(presentation.runtime.mountPath, '/apps/presentations');
assert.equal(presentation.auth.mode, 'forward-user-access-token');
assert.deepEqual(presentation.provides.mcp, ['presentations']);
console.log(`Validated ${apps.length} popup registrations and the v2 Presentation Generator contract.`);

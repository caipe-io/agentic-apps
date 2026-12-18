import { spawn } from "node:child_process";

const apps = [
  ["ec2", 3043, "ui/apps/agentic-apps/ec2/server.mjs", "EC2_APP_PORT", "AGENTIC_APP_EC2_JWT_DISABLED"],
  ["secops", 3045, "ui/apps/agentic-apps/secops/server.mjs", "SECOPS_APP_PORT", "AGENTIC_APP_SECOPS_JWT_DISABLED"],
  ["finops", 3010, "ui/apps/agentic-apps/finops/server.mjs", "FINOPS_APP_PORT", "AGENTIC_APP_FINOPS_JWT_DISABLED"],
  ["weather", 3020, "ui/apps/agentic-apps/weather/server.mjs", "WEATHER_APP_PORT", "AGENTIC_APP_WEATHER_JWT_DISABLED"],
  ["agentic-sdlc", 3030, "ui/apps/agentic-apps/agentic-sdlc/server.mjs", "AGENTIC_SDLC_APP_PORT", "AGENTIC_APP_AGENTIC_SDLC_JWT_DISABLED"],
  ["litellm", 3042, "ui/apps/agentic-apps/litellm/server.mjs", "LITELLM_APP_PORT", "AGENTIC_APP_LITELLM_JWT_DISABLED"],
  ["oss-repo-management", 3040, "ui/apps/agentic-apps/oss-repo-management/server.mjs", "OSS_REPO_MANAGEMENT_APP_PORT", "AGENTIC_APP_OSS_REPO_MANAGEMENT_JWT_DISABLED"],
  ["jira-project-dashboard", 3041, "ui/apps/agentic-apps/jira-project-dashboard/server.mjs", "JIRA_PROJECT_DASHBOARD_APP_PORT", "AGENTIC_APP_JIRA_PROJECT_DASHBOARD_JWT_DISABLED"],
];

const children = [];
const failures = [];

try {
  for (const [name, port, command, portVariable, jwtVariable] of apps) {
    const child = spawn(process.execPath, [command], {
      env: { ...process.env, NODE_ENV: "test", FINOPS_BACKGROUND_REFRESH_ENABLED: "false", EC2_BACKGROUND_REFRESH_ENABLED: "false", [portVariable]: String(port), [jwtVariable]: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    children.push({ name, port, child, getOutput: () => output });
  }

  for (const entry of children) {
    let response;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        response = await fetch(`http://127.0.0.1:${entry.port}/healthz`);
        if (response.ok) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!response?.ok) {
      failures.push(`${entry.name}: /healthz did not become ready\n${entry.getOutput()}`);
      continue;
    }
    const readiness = await fetch(`http://127.0.0.1:${entry.port}/health/ready`);
    if (!readiness.ok) failures.push(`${entry.name}: /health/ready returned HTTP ${readiness.status}`);
    const context = await fetch(`http://127.0.0.1:${entry.port}/api/context`);
    if (!context.ok) failures.push(`${entry.name}: /api/context returned HTTP ${context.status}`);
    const page = await fetch(`http://127.0.0.1:${entry.port}/`);
    if (!page.ok) {
      failures.push(`${entry.name}: / returned HTTP ${page.status}`);
    } else {
      const html = await page.text();
      // These dashboards publish context and use the host launcher.
      const messageTypes = ["litellm", "ec2"].includes(entry.name) ? ["caipe.agenticApp.context.v1"] : ["caipe.agenticApp.context.v1", "caipe.agenticApp.assistant.open.v1"];
      for (const messageType of messageTypes) {
        if (!html.includes(messageType)) failures.push(`${entry.name}: missing ${messageType}`);
      }
      if (entry.name === "oss-repo-management") {
        if (html.includes('class="example-link"')) failures.push("oss-repo-management: sample entry is still exposed");
        const legacy = await fetch(`http://127.0.0.1:${entry.port}/example?repo=example/project&tab=activity`, { redirect: "manual" });
        if (legacy.status !== 303 || legacy.headers.get("location") !== "./?repo=example/project&tab=activity") {
          failures.push("oss-repo-management: legacy example does not redirect to the real report with its query intact");
        } else {
          const real = await fetch(new URL(legacy.headers.get("location"), legacy.url));
          const content = await real.text();
          if (!real.ok || !content.includes('id="reportNav"') || content.includes("STATIC EXAMPLE") || content.includes("CAS authorization path")) {
            failures.push("oss-repo-management: legacy example still renders sample content");
          }
        }
      }
      if (entry.name === "weather" && /\bagentId:\s*defaultAgentId\b/.test(html)) {
        failures.push("weather: rendered browser script references server-only defaultAgentId");
      }
      if (!failures.some((failure) => failure.startsWith(`${entry.name}:`))) {
        console.log(`${entry.name}: readiness, context, root, and popup contract passed`);
      }
    }
  }
} finally {
  for (const { child } of children) child.kill("SIGTERM");
}

if (failures.length) {
  console.error(failures.join("\n\n"));
  process.exitCode = 1;
}

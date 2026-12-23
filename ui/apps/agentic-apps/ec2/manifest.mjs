import { EC2_PRIORITY_WRITE_SCOPE } from "./priority.mjs";
import { EC2_POWER_SCOPE } from "./power-contract.mjs";

export const EC2_APP_ID = "ec2";

export const EC2_MANIFEST = {
  id: EC2_APP_ID,
  displayName: "AWS Resource Dashboard",
  description: "AWS Resource Explorer inventory and EC2 workload details, cost estimates, and priority reviews.",
  apiVersion: "1.0",
  runtime: { kind: "proxied-next-zone", mountPath: "/apps/ec2", chrome: "iframe" },
  ui: {
    contractVersion: "1.0", surface: "hosted", routes: ["/"],
    preferences: { schemaVersion: "1.0", fields: [
      { key: "density", label: "Dashboard density", type: "enum", default: "comfortable", options: [{ label: "Compact", value: "compact" }, { label: "Comfortable", value: "comfortable" }] },
      { key: "textScale", label: "Text size", type: "enum", default: "default", options: [{ label: "Small", value: "small" }, { label: "Default", value: "default" }, { label: "Large", value: "large" }, { label: "Extra large", value: "xl" }] },
    ] },
  },
  authorization: { resourceType: "agentic_app", launchAction: "use" },
  surfaces: { showInHub: true, showInTopNav: false, navOrder: 26, homeEligible: false, overlays: ["chat", "generative-ui"] },
  access: {
    requiredRoles: ["user"], tokenScopes: ["ec2:reboot", EC2_POWER_SCOPE, "ec2:read", "ec2:agent:invoke", "agents:invoke", EC2_PRIORITY_WRITE_SCOPE], canUseCustomAgents: true,
    policyActions: [
      { action: "proxy:GET", description: "Read EC2 dashboard pages and configured scope", defaultEffect: "allow", requiredScopes: ["ec2:read"] },
      { action: "proxy:HEAD", description: "Probe EC2 dashboard pages", defaultEffect: "allow", requiredScopes: ["ec2:read"] },
      { action: "ec2.dashboard.read", method: "POST", path: "/mcp", description: "Query the read-only dashboard tools", defaultEffect: "allow", requiredScopes: ["ec2:read"] },
      { action: "ec2.anomalies.prepare", method: "POST", path: "/api/anomaly-request", description: "Prepare EC2 review requests", defaultEffect: "allow", requiredScopes: ["ec2:agent:invoke"] },
      { action: "ec2.inventory.prepare", method: "POST", path: "/api/inventory-request", description: "Prepare EC2 review requests", defaultEffect: "allow", requiredScopes: ["ec2:agent:invoke"] },
      { action: "ec2.priority.write", method: "POST", path: "/api/workload-priority", description: "Save shared workload priority labels", defaultEffect: "deny", requiredScopes: ["ec2:read", EC2_PRIORITY_WRITE_SCOPE] },
      { action: "ec2.power", method: "POST", path: "/api/power-request", description: "Confirm a Grid administrator’s stop or resume of one instance", defaultEffect: "deny", requiredScopes: ["ec2:read", EC2_POWER_SCOPE] },
      { action: "ec2.reboot", method: "POST", path: "/api/reboot-request", description: "Confirm reboot of one instance owned by the signed-in caller", defaultEffect: "deny", requiredScopes: ["ec2:reboot"] },
      { action: "agent.invoke.ec2", description: "Ask the EC2 agent for dashboard and AWS evidence", defaultEffect: "allow", requiredScopes: ["ec2:agent:invoke", "agents:invoke"] },
    ],
  },
  assistant: { enabled: true, agentId: "agent-ec2", schemaVersions: ["1.0"], maxContextBytes: 8192, capability: "contextual-chat", suggestions: true, label: "Ask AWS", agentName: "EC2 Assistant" },
  agents: [{ id: "ec2-agent", displayName: "EC2 Assistant", required: true, dynamicAgentId: "agent-ec2", capabilities: ["aws-ec2-inventory", "aws-pricing", "instance-tags", "ec2-review-signals"] }],
  provides: { mcp: ["mcp-ec2-dashboard"] },
  data: { apiBasePath: "/api/ec2", eventChannels: ["ec2.inventory.updated"] },
  health: { endpoint: "/health/ready", timeoutMs: 1500, blockLaunchWhen: ["degraded", "unreachable"] },
  catalog: { categories: ["aws", "infrastructure", "finops"], capabilities: ["aws-ec2-inventory", "instance-tags", "on-demand-cost-estimates", "ec2-review-signals", "assistant-context-bridge"] },
};

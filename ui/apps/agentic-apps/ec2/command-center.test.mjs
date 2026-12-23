import assert from "node:assert/strict";
import test from "node:test";
import { ownerEmailSuggestions, renderCommandCenter } from "./command-center.mjs";
import { normalizeOwnerEmail } from "./labels.mjs";

test("owner email suggestions deduplicate, prioritize configured mailboxes and rank by use", () => {
  const normalize = new Function("return " + normalizeOwnerEmail.toString())();
  const suggest = new Function("return " + ownerEmailSuggestions.toString())();
  const rows = ["one@example.org", " Team@Example.org ", "team@example.org", "group@example.org",
    "another@example.org", null].map((ownerEmail) => ({ ownerEmail }));
  const presets = [{ ownerEmail: "GROUP@example.org" }, { ownerEmail: "shared@example.org" }];
  assert.deepEqual(suggest(rows, presets, (value) => normalize(value), true), [
    "group@example.org", "shared@example.org", "team@example.org", "another@example.org", "one@example.org",
  ]);
});

test("owner email suggestions respect exclusions, allowed domains and tag constraints", () => {
  const rows = [
    { ownerEmail: "excluded@example.org", ownerExclusion: "EKS node" },
    { ownerEmail: "outside@example.com" }, { ownerEmail: "invalid..address@example.org" },
    { ownerEmail: "percent%name@example.org" }, { ownerEmail: "team+alerts@example.org" },
  ];
  const normalize = (value) => normalizeOwnerEmail(value, ["example.org"]);
  const presets = [{ ownerEmail: "outside@example.com" }];
  assert.deepEqual(ownerEmailSuggestions(rows, presets, normalize, true), ["team+alerts@example.org"]);
  assert.deepEqual(ownerEmailSuggestions(rows, presets, normalize, false), ["percent%name@example.org", "team+alerts@example.org"]);
  assert.deepEqual(ownerEmailSuggestions([], [], normalize, true), []);
});

test("the landing page embeds escaped configuration and the shared clients", () => {
  const html = renderCommandCenter({ basePath: "/apps/ec2", appPath: "/apps/ec2", compact: true, configuration: {
    accounts: [{ profile: "dev", accountId: "111111111111", label: "</script><b>dev" }], regions: ["us-east-1"], agentId: "agent", powerProfiles: ["dev"], labelsEnabled: true, resourceExplorer: false,
  } });
  assert.match(html, /<body class="compact" data-view="workspace">/);
  assert.equal(html.includes("</script><b>dev"), false);
  assert.match(html, /\\u003c\/script>\\u003cb>dev/);
  assert.match(html, /invokeAgenticApp/);
  assert.equal(html.match(/<datalist id="owner-email-options">/g)?.length, 1);
  for (const id of ["workspace-team-email", "bulk-email", "label-owner-email"]) {
    assert.match(html, new RegExp(`<input id="${id}"[^>]*list="owner-email-options"`));
  }
  assert.match(html, /caipe\.microfrontend\.initialize\.v1/);
  assert.match(html, /<option value="recheck-6m">Recheck in 6 months<\/option>/);
  assert.match(html, /id="scan-status" role="status"/);
  assert.match(html, /<button type="button"[^>]+id="rescan"[^>]*>.*Rescan/);
  assert.match(html, /<button type="button"[^>]+id="force-refresh"[^>]*>Force refresh from AWS<\/button>/);
  // The serialized client must parse on its own.
  const script = html.slice(html.lastIndexOf("<script>(") + 8, html.lastIndexOf(");</script>") + 2);
  assert.doesNotThrow(() => new Function(script));
});

test("fleet overview starts with breakdowns and keeps search results hidden until a query", () => {
  const html = renderCommandCenter({ basePath: "/apps/ec2", appPath: "/apps/ec2", compact: true,
    configuration: { accounts: [], regions: [], powerProfiles: [] } });
  const overview = html.slice(html.indexOf('<section id="view-overview"'), html.indexOf('id="rows-more"'));
  const details = overview.match(/<details class="fleet-insights card">([\s\S]*?)<\/details>/)?.[1];
  assert.ok(details);
  assert.match(details, /<summary>[^]*?id="coverage-status"[^]*?<\/summary>/);
  for (const id of ["accounts", "feed", "life-stack", "chart-owner"]) assert.ok(details.includes('id="' + id + '"'));
  const visible = overview.replace(details, "");
  for (const id of ["advanced-search", "q", "kpis", "fleet-breakdown", "inventory-link", "waste-cards", "chart-cat", "quick", "rows"]) assert.ok(visible.includes('id="' + id + '"'));
  assert.match(visible, /id="fleet-results" aria-labelledby="results-title" tabindex="-1" hidden/);
});

test("view helpers reach each other by name once sent to the browser", async () => {
  const { DASHBOARD_VIEWS, serializeViews } = await import("./command-center.mjs");
  const views = new Function("return " + serializeViews(DASHBOARD_VIEWS))();
  assert.deepEqual(views.map((view) => view.id), ["workspace", "shutdown", "costs", "gpu", "explorer", "investigations", "settings"]);
  const gpu = views.find((view) => view.id === "gpu");
  const fleet = gpu.lib.gpuFleet([{ type: "ec2-instance", gpu: true, instanceType: "g5.xlarge", state: "running", monthly: 700, findings: [], usage: { avgCpu: 1 } }]);
  assert.equal(fleet.models[0].model, "NVIDIA A10G");
  for (const view of views) assert.equal(typeof view.init, "function");
});

test("address-bar helpers work once sent to the browser", async () => {
  const { serializeUrlState } = await import("./command-center.mjs");
  const urlState = new Function("return " + serializeUrlState())();
  assert.equal(typeof urlState.createNavigation, "function");
  const parsed = urlState.readLocation("?tab=gpu", "#respond=i-1", urlState.legacyTabs);
  assert.equal(parsed.view, "gpu");
  assert.equal(urlState.search(parsed.view, [["q", "a100"]]), "view=gpu&q=a100");
});

test("the header launcher starts hidden pending a host handoff and notifications have a separate live region", () => {
  const html = renderCommandCenter({ basePath: "/apps/ec2", appPath: "/apps/ec2", compact: true, configuration: {
    accounts: [], regions: [], agentId: "agent", powerProfiles: [],
  } });
  assert.match(html, /caipe\.agenticApp\.context\.v1/);
  assert.match(html, /id="ask-aws"[^>]* hidden>/);
  assert.match(html, /id="nav-collapse"[^>]*aria-controls="dashboard-nav-links"/);
  assert.match(html, /id="dashboard-nav-toggle"[^>]*aria-controls="mobile-navigation"/);
  assert.match(html, /<dialog [^>]*id="mobile-navigation"/);
  assert.match(html, /id="symbol-content_copy"/);
  for (const [, id] of html.matchAll(/<use href="#(symbol-[a-z_]+)"/g)) assert.ok(html.includes(`id="${id}"`));
  assert.match(html, /id="toasts" popover="manual" aria-live="polite"/);
  assert.ok(html.indexOf('id="label-form"') < html.indexOf('id="detail-body"'));
  assert.match(html, /id="shutdown-find"/);
});

test("the detail and power dialogs copy the instance ID separately from other identifiers", () => {
  const html = renderCommandCenter({ basePath: "/apps/ec2", appPath: "/apps/ec2", compact: true, configuration: {
    accounts: [], regions: [], agentId: "agent", powerProfiles: [],
  } });
  for (const prefix of ["detail", "power"]) {
    assert.ok(html.includes(`<code class="resource-id" id="${prefix}-id"></code>`));
    assert.ok(html.includes(`id="${prefix}-copy-id" command="--copy" commandfor="${prefix}-id" hidden>`));
    assert.ok(html.includes(`id="${prefix}-copy-status" role="status"`));
  }
  assert.ok(html.indexOf('id="power-form"') < html.indexOf('id="power-copy-id"'));
  assert.ok(html.indexOf('id="power-copy-id"') < html.indexOf('id="power-confirm"'));
  assert.match(html, /<span class="meta" id="detail-account"><\/span>/);
  assert.match(html, /<span class="meta" id="power-sub"><\/span>/);
});

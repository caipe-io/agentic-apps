import assert from "node:assert/strict";
import test from "node:test";
import { renderCommandCenter } from "./command-center.mjs";

test("the landing page embeds escaped configuration and the shared clients", () => {
  const html = renderCommandCenter({ basePath: "/apps/ec2", appPath: "/apps/ec2", compact: true, configuration: {
    accounts: [{ profile: "dev", accountId: "111111111111", label: "</script><b>dev" }], regions: ["us-east-1"], agentId: "agent", powerProfiles: ["dev"], labelsEnabled: true, resourceExplorer: false,
  } });
  assert.match(html, /<body class="compact">/);
  assert.equal(html.includes("</script><b>dev"), false);
  assert.match(html, /\\u003c\/script>\\u003cb>dev/);
  assert.match(html, /invokeAgenticApp/);
  assert.match(html, /caipe\.microfrontend\.initialize\.v1/);
  assert.match(html, /<option value="recheck-6m">Recheck in 6 months<\/option>/);
  // The serialized client must parse on its own.
  const script = html.slice(html.lastIndexOf("<script>(") + 8, html.lastIndexOf(");</script>") + 2);
  assert.doesNotThrow(() => new Function(script));
});

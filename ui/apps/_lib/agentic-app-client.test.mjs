import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  agenticAppConversationClientSource,
  renderAgenticAppConversationClient,
} from "./conversation-client.mjs";
import { renderStaticDashboardExample } from "./static-dashboard-examples.mjs";
import { renderMicrofrontendClient } from "./microfrontend-client.mjs";

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(payload),
  };
}

function textResponse(status, contentType, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name === "content-type" ? contentType : null) },
    text: async () => body,
  };
}

test("creates an authorized conversation before invoking an agent", async () => {
  const calls = [];
  const context = vm.createContext({
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === "/api/chat/conversations") {
        return jsonResponse(201, { success: true, data: { conversation: { _id: "conversation-example" } } });
      }
      return jsonResponse(200, { success: true, content: "Example result" });
    },
  });
  vm.runInContext(agenticAppConversationClientSource, context);

  const result = await vm.runInContext(`invokeAgenticApp({
    agentId: "agent-example",
    appId: "example-dashboard",
    title: "Example dashboard",
    message: "Build the dashboard",
    clientContext: { dashboardKind: "overview" },
  })`, context);

  assert.equal(result.content, "Example result");
  assert.deepEqual(calls.map((call) => call.url), [
    "/api/chat/conversations",
    "/api/v1/chat/invoke",
  ]);
  const creationBody = JSON.parse(calls[0].options.body);
  assert.equal(creationBody.client_type, "webui");
  assert.equal(creationBody.agent_id, "agent-example");
  const invokeBody = JSON.parse(calls[1].options.body);
  assert.equal(invokeBody.conversation_id, "conversation-example");
  assert.equal(invokeBody.client_context.appId, "example-dashboard");
});

test("does not invoke the agent when conversation creation is denied", async () => {
  const calls = [];
  const context = vm.createContext({
    fetch: async (url, options) => {
      calls.push({ url, options });
      return jsonResponse(403, { success: false, error: "Access denied", code: "agent#can_use" });
    },
  });
  vm.runInContext(agenticAppConversationClientSource, context);

  await assert.rejects(
    vm.runInContext(`invokeAgenticApp({
      agentId: "agent-example",
      appId: "example-dashboard",
      title: "Example dashboard",
      message: "Build the dashboard",
    })`, context),
    /Access denied \[agent#can_use\]/,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/chat/conversations");
});

test("includes gateway status and content type for non-JSON errors", async () => {
  const calls = [];
  const context = vm.createContext({
    fetch: async (url, options) => {
      calls.push({ url, options });
      return textResponse(403, "text/html", "<html>Forbidden</html>");
    },
  });
  vm.runInContext(agenticAppConversationClientSource, context);

  await assert.rejects(
    vm.runInContext(`invokeAgenticApp({
      agentId: "agent-example",
      appId: "example-dashboard",
      title: "Example dashboard",
      message: "Build the dashboard",
    })`, context),
    /Could not create dashboard conversation \(HTTP 403\) \[text\/html\] \(invalid JSON response\)/,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/chat/conversations");
});

test("renders the shared browser helper as an inline script", () => {
  assert.equal(renderAgenticAppConversationClient(), `<script>${agenticAppConversationClientSource}</script>`);
});

test("renders a same-origin versioned microfrontend client", () => {
  const html = renderMicrofrontendClient("example-app");
  assert.match(html, /caipe\.microfrontend\.initialize\.v1/);
  assert.match(html, /event\.origin !== window\.location\.origin/);
  assert.match(html, /"example-app"/);
  assert.match(html, /--app-font-scale/);
  assert.doesNotMatch(html, /window\.frameElement/);
  assert.match(html, /caipe:microfrontend-initialize/);
});

function hostedClient(options) {
  const callbacks = new Map();
  const styleValues = new Map();
  const classValues = new Map();
  const readyMessages = [];
  const parent = {
    postMessage(message, origin) {
      readyMessages.push({ message, origin });
    },
  };
  const window = {
    location: { origin: "https://example.test" },
    parent,
    addEventListener(type, callback) {
      callbacks.set(type, callback);
    },
    dispatchEvent(event) {
      callbacks.get(event.type)?.(event);
    },
  };
  const context = vm.createContext({
    window,
    document: {
      documentElement: {
        dataset: {},
        style: { setProperty: (key, value) => styleValues.set(key, value), removeProperty: (key) => styleValues.delete(key) },
      },
      body: {
        classList: { toggle: (key, value) => classValues.set(key, value) },
      },
    },
    CustomEvent: class CustomEvent {
      constructor(type, options) {
        this.type = type;
        this.detail = options?.detail;
      }
    },
  });
  const source = renderMicrofrontendClient("example-app", {}, options).split("<script>")[1].split("</script>")[0];
  vm.runInContext(source, context);
  return { callbacks, context, styleValues, classValues, readyMessages, parent };
}

test("applies host density and text-scale preferences before notifying the app", () => {
  const { callbacks, styleValues, classValues, readyMessages, parent } = hostedClient();
  callbacks.get("message")({
    origin: "https://example.test",
    source: parent,
    data: {
      type: "caipe.microfrontend.initialize.v1",
      version: "1.0",
      appId: "example-app",
      context: {
        surface: "hosted",
        theme: "dark",
        preferences: { density: "comfortable", textScale: "large" },
      },
    },
  });

  assert.equal(classValues.get("compact"), false);
  assert.equal(styleValues.get("--app-font-scale"), "1.12");
  const init = (palette, origin = "https://example.test") => callbacks.get("message")({
    origin, source: parent, data: { type: "caipe.microfrontend.initialize.v1", version: "1.0", appId: "example-app", context: { palette } },
  });
  const palette = { background: "220 16% 14%", foreground: "220 20% 90%", card: "220 16% 20%", cardForeground: "220 20% 90%", primary: "193 43% 67%", primaryForeground: "220 16% 14%", secondary: "220 16% 25%", mutedForeground: "220 10% 70%", border: "220 16% 30%", destructive: "0 70% 50%" };
  init(palette, "https://evil.test");
  assert.equal(styleValues.has("--accent"), false);
  init(palette);
  assert.equal(styleValues.get("--accent"), "hsl(193 43% 67%)");
  assert.equal(styleValues.get("--bg"), "hsl(220 16% 14%)");
  init({ ...palette, primary: "url(https://evil.test)" });
  assert.equal(styleValues.has("--accent"), false);
  readyMessages.splice(1);
  assert.deepEqual(JSON.parse(JSON.stringify(readyMessages)), [
    {
      message: {
        type: "caipe.microfrontend.ready.v1",
        version: "1.0",
        appId: "example-app",
      },
      origin: "https://example.test",
    },
  ]);
});

test("opted-in frames follow same-origin theme changes until an explicit palette takes over", () => {
  const { callbacks, context, styleValues, parent } = hostedClient({ inheritHostPalette: true });
  const root = {};
  const colors = { "--background": "220 15% 5%", "--primary": "190 80% 60%", "--primary-foreground": "0 0% 0%" };
  let observer;
  context.window.frameElement = { ownerDocument: { documentElement: root } };
  parent.getComputedStyle = (node) => {
    assert.equal(node, root);
    return { getPropertyValue: key => colors[key] ?? "0 0% 50%" };
  };
  context.MutationObserver = class {
    constructor(sync) { this.sync = sync; }
    observe(node, options) {
      assert.equal(node, root);
      assert.ok(options.attributeFilter.includes("data-theme"));
      assert.equal(observer, undefined);
      observer = this;
    }
    disconnect() { observer = undefined; }
  };
  function initialize(palette, source = parent) {
    callbacks.get("message")({
      origin: "https://example.test", source,
      data: { type: "caipe.microfrontend.initialize.v1", version: "1.0", appId: "example-app",
        context: { surface: "hosted", theme: "dark", preferences: { shadows_enabled: true }, palette } },
    });
  }
  initialize(undefined, {});
  assert.equal(observer, undefined);
  initialize();
  assert.equal(styleValues.get("--accent"), "hsl(190 80% 60%)");
  assert.equal(styleValues.get("--on-accent"), "hsl(0 0% 0%)");
  assert.equal(context.document.documentElement.dataset.caipeShadows, "on");
  colors["--primary"] = "260 40% 75%";
  observer.sync();
  assert.equal(styleValues.get("--accent"), "hsl(260 40% 75%)");
  colors["--background"] = "url(https://example.test)";
  observer.sync();
  assert.equal(styleValues.has("--bg"), false);
  assert.equal(styleValues.has("--accent"), false);
  initialize();
  initialize({ background: "0 0% 10%", foreground: "0 0% 90%", card: "0 0% 15%", cardForeground: "0 0% 90%",
    primary: "20 70% 60%", primaryForeground: "0 0% 0%", secondary: "0 0% 40%", mutedForeground: "0 0% 70%",
    border: "0 0% 30%", destructive: "0 70% 50%" });
  assert.equal(observer, undefined);
  assert.equal(styleValues.get("--accent"), "hsl(20 70% 60%)");
  initialize();
  callbacks.get("pagehide")({ persisted: false });
  assert.equal(observer, undefined);
});

for (const kind of ["finops", "weather", "litellm"]) {
  test(`renders a clearly labeled, network-free ${kind} static example`, () => {
    const html = renderStaticDashboardExample(kind);
    assert.match(html, /STATIC EXAMPLE · SAMPLE DATA · NO LIVE CONNECTION/);
    assert.match(html, /Fixture source:/);
    assert.match(html, /CAS authorization path/);
    assert.match(html, /agentic_app:/);
    assert.match(html, /AgentGateway enforced/);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /fetch\(/i);
    assert.doesNotMatch(html, /https?:\/\//i);
  });
}


test("build indicator reflects validated image build metadata", () => {
  const html = renderMicrofrontendClient("example-app", { APP_BUILD_VERSION: "v1.2.3", APP_BUILD_REVISION: "abcdef0123456789" });
  assert.match(html, /Build v1\.2\.3 · abcdef012345/);
  assert.match(renderMicrofrontendClient("example-app", {}), /Build unavailable/);
  assert.match(renderMicrofrontendClient("example-app", { APP_BUILD_VERSION: "abcdef0123456789", APP_BUILD_REVISION: "abcdef0123456789" }), /Build abcdef012345<\/div>/);
  const untrusted = renderMicrofrontendClient("example-app", { APP_BUILD_VERSION: "<script>alert(1)</script>", APP_BUILD_REVISION: "bad-sha" });
  assert.match(untrusted, /Build unavailable/); assert.doesNotMatch(untrusted, /alert/);
});

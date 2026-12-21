import assert from "node:assert/strict";
import test from "node:test";
import { dashboardSearch, LEGACY_TABS, readDashboardLocation, readQueryFields, writeQueryFields } from "./url-state.mjs";

const input = (value = "", extra = {}) => ({ tagName: "INPUT", type: "search", value, maxLength: -1, ...extra });
const checkbox = (checked, defaultChecked) => ({ tagName: "INPUT", type: "checkbox", checked, defaultChecked });
const select = (values, value = values[0], dataset = {}) => {
  const element = { tagName: "SELECT", type: "select-one", value, dataset, options: values.map((v) => ({ value: v, defaultSelected: false })) };
  return element;
};

test("query links name the tab and its filters", () => {
  const parsed = readDashboardLocation("?view=gpu&q=a100&idle=1", "", LEGACY_TABS);
  assert.equal(parsed.view, "gpu");
  assert.equal(parsed.params.toString(), "q=a100&idle=1");
  assert.equal(parsed.overviewQuery, null);
  assert.equal(parsed.hash, "");
  const overview = readDashboardLocation("?q=idle", "", LEGACY_TABS);
  assert.equal(overview.view, "overview");
  assert.equal(overview.overviewQuery, "idle");
  assert.equal(readDashboardLocation("", "", LEGACY_TABS).view, "workspace");
  const workspace = readDashboardLocation("?view=workspace&scope=critical&layout=board&q=test", "", LEGACY_TABS);
  assert.equal(workspace.overviewQuery, null);
  assert.equal(dashboardSearch(workspace.view, workspace.params), "view=workspace&scope=critical&layout=board&q=test");
});

test("older hash and classic links still open the right tab", () => {
  const notice = readDashboardLocation("", "#view=shutdown&respond=i-0abc&choice=keep", LEGACY_TABS);
  assert.equal(notice.view, "shutdown");
  assert.equal(notice.hash, "#respond=i-0abc&choice=keep", "the owner reply part stays in the fragment");
  assert.equal(readDashboardLocation("", "#q=no%20owner", LEGACY_TABS).overviewQuery, "no owner");
  const classic = readDashboardLocation("?tab=resources&search=i-0123", "", LEGACY_TABS);
  assert.equal(classic.view, "explorer");
  assert.equal(classic.params.toString(), "", "classic keys are not tab filters");
  assert.equal(classic.overviewQuery, "i-0123");
  assert.equal(readDashboardLocation("?instanceId=i-9", "", LEGACY_TABS).overviewQuery, "i-9");
  assert.equal(readDashboardLocation("?view=costs", "#view=gpu", LEGACY_TABS).view, "costs", "the query wins over an old fragment");
});

test("the default workspace and existing overview searches have short URLs", () => {
  assert.equal(dashboardSearch("workspace", []), "");
  assert.equal(dashboardSearch("overview", []), "view=overview");
  assert.equal(dashboardSearch("overview", [["q", "idle in us-east-2"]]), "q=idle+in+us-east-2");
  assert.equal(dashboardSearch("shutdown", new URLSearchParams("q=jane&show=kept&view=gpu")), "view=shutdown&q=jane&show=kept");
  assert.equal(dashboardSearch("gpu", [["q", ""]]), "view=gpu");
  assert.equal(dashboardSearch("gpu", [["q", "x".repeat(900)]]).length, "view=gpu&q=".length + 500);
});

test("filters round-trip and defaults stay out of the URL", () => {
  const elements = {
    text: input(" a100 "), idle: checkbox(true, false), running: checkbox(true, true),
    show: select(["running", "kept"], "kept"), rule: select(["all", "idle"]),
  };
  const fields = { q: "text", idle: "idle", running: "running", show: "show", rule: "rule", gone: "missing" };
  const find = (id) => elements[id];
  assert.equal(readQueryFields(find, fields).toString(), "q=a100&idle=1&show=kept");
  elements.running.checked = false;
  assert.equal(readQueryFields(find, fields).get("running"), "0");

  writeQueryFields(find, fields, new URLSearchParams("q=h100"));
  assert.equal(elements.text.value, "h100");
  assert.equal(elements.idle.checked, false, "a missing key restores the default");
  assert.equal(elements.running.checked, true);
  assert.equal(elements.show.value, "running");
  assert.equal(readQueryFields(find, fields).toString(), "q=h100");
});

test("a select takes only values it offers unless its options load later", () => {
  const status = select(["running", "kept"]);
  const type = select([""], "", { urlOpen: "" });
  const added = [];
  const addOption = (element, value) => { added.push(value); element.options.push({ value, defaultSelected: false }); };
  writeQueryFields((id) => ({ status, type })[id], { show: "status", type: "type" }, new URLSearchParams("show=bogus&type=ec2:instance"), addOption);
  assert.equal(status.value, "running");
  assert.equal(type.value, "ec2:instance");
  assert.deepEqual(added, ["ec2:instance"]);
});

test("text filters respect the input's own length limit", () => {
  const text = input("", { maxLength: 5 });
  writeQueryFields(() => text, { q: "q" }, new URLSearchParams("q=abcdefgh"));
  assert.equal(text.value, "abcde");
});

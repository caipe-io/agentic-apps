import assert from "node:assert/strict";
import test from "node:test";
import { explorerView } from "./explorer.mjs";

const {
  buildExplorerParams, normalizeExplorerPage, explorerLocalKey, mergeExplorerRows,
  ownerFromTags, keyTags, parseTagFilter, filterExplorerRows, summarizeByService,
} = explorerView.lib;

const ACCOUNT = "111122223333";
const scope = { profile: "dev", accountId: ACCOUNT, region: "us-east-1" };
const raw = (arn, extra = {}) => ({ arn, name: arn.split(":").pop(), service: arn.split(":")[2], type: arn.split(":")[2] + ":thing", region: arn.split(":")[3] || "global", priority: null, tagsReported: true, instanceId: null, indexedAt: "2026-12-15T10:00:00.000Z", ...extra });
const page = (resources, extra = {}) => ({ success: true, data: { resources, scope, omitted: 0, nextToken: null, limited: false, ...extra } });

const SAMPLE = [
  raw(`arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-0123456789abcdef0`, { name: "web-1", type: "ec2:instance", instanceId: "i-0123456789abcdef0", priority: "Critical" }),
  raw(`arn:aws:ec2:us-east-1:${ACCOUNT}:volume/vol-0123456789abcdef0`, { type: "ec2:volume" }),
  raw(`arn:aws:ec2:us-west-2:${ACCOUNT}:elastic-ip/eipalloc-0123456789abcdef0`, { type: "ec2:elastic-ip" }),
  raw("arn:aws:s3:::logs-bucket", { name: "logs-bucket", type: "s3:bucket", region: "us-east-1", tags: [{ Key: "Owner", Value: "data-team" }, { Key: "env", Value: "prod" }] }),
  raw(`arn:aws:lambda:us-east-1:${ACCOUNT}:function:resize`, { name: "resize", type: "lambda:function", tags: { team: "media", "aws:cloudformation:stack-name": "x" } }),
];

test("query params mirror the server's filter checks", () => {
  assert.deepEqual(buildExplorerParams({}, ""), { query: "", applied: { query: "", service: "", region: "", priority: "" } });
  const built = buildExplorerParams({ query: "  web 1 ", service: "EC2", region: "US-EAST-1", priority: "critical" }, "tok/en+=");
  assert.equal(built.query, "query=web+1&service=ec2&region=us-east-1&priority=critical&cursor=tok%2Fen%2B%3D");
  assert.deepEqual(built.applied, { query: "web 1", service: "ec2", region: "us-east-1", priority: "critical" });
  assert.equal(buildExplorerParams({ region: "global" }).query, "region=global");
  assert.equal(buildExplorerParams({ query: `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-0123456789abcdef0` }).query, "query=i-0123456789abcdef0", "a pasted ARN searches its resource ID");
  assert.match(buildExplorerParams({ query: "name:web" }).error, /letters, numbers/);
  assert.match(buildExplorerParams({ query: "x".repeat(81) }).error, /80/);
  assert.match(buildExplorerParams({ service: "S3 bucket" }).error, /service/);
  assert.match(buildExplorerParams({ region: "mars" }).error, /region/);
  assert.match(buildExplorerParams({ priority: "<b>" }).error, /priority/);
  assert.match(buildExplorerParams({}, "a\nb").error, /page token/);
  assert.match(buildExplorerParams({}, "x".repeat(2049)).error, /page token/);
});

test("pages normalize into rows with account, resource ID, tags and local kind", () => {
  const result = normalizeExplorerPage(page(SAMPLE, { nextToken: "next", limited: true, omitted: 2 }));
  assert.deepEqual(result.scope, scope);
  assert.equal(result.nextToken, "next");
  assert.equal(result.limited, true);
  assert.equal(result.omitted, 2);
  assert.deepEqual(result.rows.map((row) => [row.resourceId, row.accountId, row.region, row.localKind]), [
    ["i-0123456789abcdef0", ACCOUNT, "us-east-1", "ec2-instance"],
    ["vol-0123456789abcdef0", ACCOUNT, "us-east-1", "ebs-volume"],
    ["eipalloc-0123456789abcdef0", ACCOUNT, "us-west-2", "elastic-ip"],
    ["logs-bucket", ACCOUNT, "us-east-1", null],
    ["resize", ACCOUNT, "us-east-1", null],
  ]);
  assert.deepEqual(result.rows[3].tags, [{ key: "Owner", value: "data-team" }, { key: "env", value: "prod" }]);
  assert.deepEqual(result.rows[4].tags, [{ key: "team", value: "media" }, { key: "aws:cloudformation:stack-name", value: "x" }]);
  assert.equal(result.rows[0].priority, "Critical");
  // The unwrapped data object is accepted too, and bad rows are dropped rather than rendered.
  const loose = normalizeExplorerPage({ resources: [{ arn: "not-an-arn" }, { arn: "arn:aws:s3:::a\u0000b" }, null, raw("arn:aws:s3:::ok")], scope: { accountId: "bad" } });
  assert.deepEqual(loose.rows.map((row) => row.resourceId), ["ok"]);
  assert.equal(loose.scope, null);
  assert.equal(loose.rows[0].accountId, null);
  assert.throws(() => normalizeExplorerPage({ success: true, data: { resources: "nope" } }), /unexpected/);
  assert.throws(() => normalizeExplorerPage(null), /unexpected/);
});

test("local keys exist only for EC2 instances, EBS volumes and Elastic IPs", () => {
  const rows = normalizeExplorerPage(page(SAMPLE)).rows;
  assert.deepEqual(rows.map(explorerLocalKey), [
    `${ACCOUNT}:us-east-1:i-0123456789abcdef0`, `${ACCOUNT}:us-east-1:vol-0123456789abcdef0`, `${ACCOUNT}:us-west-2:eipalloc-0123456789abcdef0`, null, null,
  ]);
  assert.equal(explorerLocalKey({ ...rows[0], region: null }), null);
  const subnet = normalizeExplorerPage(page([raw(`arn:aws:ec2:us-east-1:${ACCOUNT}:subnet/subnet-1`)])).rows[0];
  assert.equal(explorerLocalKey(subnet), null);
});

test("load more merges pages without duplicating ARNs", () => {
  const [a, b, c] = normalizeExplorerPage(page(SAMPLE)).rows;
  assert.deepEqual(mergeExplorerRows([a, b], [b, c]).map((row) => row.arn), [a.arn, b.arn, c.arn]);
  assert.deepEqual(mergeExplorerRows(undefined, [a]).map((row) => row.arn), [a.arn]);
});

test("owner and key tags come from tags, case- and punctuation-insensitively", () => {
  const tags = [{ key: "Name", value: "web" }, { key: "created_by", value: "  " }, { key: "resource-owner", value: "pat" }, { key: "env", value: "prod" }, { key: "aws:autoscaling:groupName", value: "g" }, { key: "team", value: "core" }, { key: "cost", value: "1" }, { key: "app", value: "x" }];
  assert.equal(ownerFromTags(tags), "pat");
  assert.equal(ownerFromTags(tags, ["team"]), "core");
  assert.equal(ownerFromTags([], null), null);
  assert.deepEqual(keyTags(tags, null, 2), { shown: [{ key: "env", value: "prod" }, { key: "team", value: "core" }], more: 2 });
  assert.deepEqual(keyTags(tags, ["team"], 5).shown.map((tag) => tag.key), ["created_by", "resource-owner", "env", "cost", "app"]);
});

test("tag filters accept key or key=value", () => {
  assert.equal(parseTagFilter("  "), null);
  assert.deepEqual(parseTagFilter("Env"), { key: "env", value: null });
  assert.deepEqual(parseTagFilter(" Env = Prod "), { key: "env", value: "prod" });
  assert.deepEqual(parseTagFilter("=prod"), { key: "", value: "prod" });
});

test("client filters narrow loaded rows by type, account and tag", () => {
  const rows = normalizeExplorerPage(page(SAMPLE)).rows;
  const ids = (filters) => filterExplorerRows(rows, filters).map((row) => row.resourceId);
  assert.equal(ids({}).length, 5);
  assert.deepEqual(ids({ type: "s3:bucket" }), ["logs-bucket"]);
  assert.deepEqual(ids({ accountId: "999999999999" }), []);
  assert.deepEqual(ids({ tag: "env=prod" }), ["logs-bucket"]);
  assert.deepEqual(ids({ tag: "ENV=pro" }), ["logs-bucket"], "values match partially");
  assert.deepEqual(ids({ tag: "team" }), ["logs-bucket", "resize"], "a bare word matches keys (team) and values (data-team)");
  assert.deepEqual(ids({ tag: "media" }), ["resize"], "a bare word also matches values");
  assert.deepEqual(ids({ tag: "priority=critical" }), ["i-0123456789abcdef0"], "the Priority tag is filterable");
  assert.deepEqual(ids({ tag: "=data-team" }), ["logs-bucket"]);
  assert.deepEqual(ids({ type: "ec2:volume", tag: "env" }), []);
});

test("the service summary counts rows, largest first", () => {
  const rows = normalizeExplorerPage(page(SAMPLE)).rows;
  assert.deepEqual(summarizeByService(rows), [{ service: "ec2", count: 3 }, { service: "lambda", count: 1 }, { service: "s3", count: 1 }]);
  assert.deepEqual(summarizeByService([]), []);
});

test("explorer view follows the module contract", () => {
  assert.equal(explorerView.id, "explorer");
  assert.equal(explorerView.label, "Resource Explorer");
  for (const [, id] of explorerView.markup.matchAll(/\bid="([^"]+)"/g)) assert.ok(id.startsWith("explorer-"), id);
  for (const [, , ref] of explorerView.markup.matchAll(/\b(for|list|aria-labelledby|aria-controls|aria-describedby)="([^"]+)"/g)) assert.ok(ref.startsWith("explorer-"), ref);
  for (const rule of explorerView.styles.split("}").map((part) => part.trim()).filter(Boolean)) {
    const selectors = rule.startsWith("@") ? rule.slice(rule.indexOf("{") + 1).split("{")[0] : rule.split("{")[0];
    for (const selector of selectors.split(",")) assert.ok(selector.trim().startsWith("#view-explorer"), selector);
  }
  assert.match(explorerView.markup, /<caption id="explorer-caption"/);
  assert.equal(explorerView.markup.match(/<th scope="col">/g).length, 8);
  assert.doesNotThrow(() => new Function("return " + explorerView.init.toString())());
  for (const fn of Object.values(explorerView.lib)) assert.doesNotThrow(() => new Function("return " + fn.toString())());
});

// ---------- Browser smoke test with a tiny fake DOM, using the serialized functions ----------
function element(tag) {
  return {
    tag, children: [], attrs: {}, listeners: {}, hidden: false, textContent: "", value: "", disabled: false, className: "",
    get options() { return this.children.filter((child) => child.tag === "option"); },
    append(...nodes) { for (const node of nodes) this.children.push(typeof node === "string" ? { tag: "#text", textContent: node, children: [] } : node); },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    setAttribute(key, value) { this.attrs[key] = String(value); if (key === "value") this.value = String(value); },
    removeAttribute(key) { delete this.attrs[key]; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    fire(type) { for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, target: this }); },
    reset() {},
  };
}
function h(tag, attrs = {}, ...children) {
  const node = element(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}
const walk = (node, out = []) => { out.push(node); for (const child of node.children || []) walk(child, out); return out; };
const text = (node) => walk(node).map((child) => child.textContent).join(" ");

function harness({ resourceExplorer = true, pages = [], local = [] } = {}) {
  const ids = new Map();
  const root = { querySelector: (selector) => { const id = selector.slice(1); if (!ids.has(id)) ids.set(id, element("div")); return ids.get(id); } };
  const calls = { getJson: [], open: [], show: [], data: [] };
  const lib = Object.fromEntries(Object.entries(explorerView.lib).map(([name, fn]) => [name, new Function("return " + fn.toString())()]));
  const ctx = {
    root, h, lib,
    boot: { basePath: "/", appPath: "/", compact: false, configuration: { accounts: [{ profile: "dev", accountId: ACCOUNT, label: "Dev" }], regions: ["us-east-1", "us-west-2"], resourceExplorer } },
    getJson: async (path) => { calls.getJson.push(path); const next = pages.shift(); if (next instanceof Error) throw next; return next; },
    data: () => ({ ownerTagKeys: ["Owner"] }), resources: () => local,
    onShow: (fn) => calls.show.push(fn), onData: (fn) => calls.data.push(fn), openResource: (key) => calls.open.push(key),
  };
  new Function("return " + explorerView.init.toString())()(ctx);
  return { $: root.querySelector, calls, show: async () => { for (const fn of calls.show) fn(); await new Promise((resolve) => setImmediate(resolve)); } };
}

test("init shows the not-configured message without calling the API", async () => {
  const view = harness({ resourceExplorer: false });
  assert.equal(view.$("#explorer-on").hidden, true);
  assert.equal(view.$("#explorer-off").hidden, false);
  await view.show();
  assert.deepEqual(view.calls.getJson, []);
});

test("init loads lazily, renders rows, opens local details and loads more", async () => {
  const local = [{ key: `${ACCOUNT}:us-east-1:i-0123456789abcdef0`, owner: "pat", tags: [{ key: "env", value: "dev" }] }];
  const view = harness({ pages: [page(SAMPLE.slice(0, 3), { nextToken: "p2" }), page(SAMPLE.slice(2))], local });
  assert.deepEqual(view.calls.getJson, [], "nothing loads until the tab is shown");
  await view.show();
  assert.deepEqual(view.calls.getJson, ["/api/resources"]);
  assert.equal(view.$("#explorer-rows").children.length, 3);
  assert.equal(view.$("#explorer-more").hidden, false);
  assert.match(view.$("#explorer-scope").textContent, /Dev \(111122223333\) in us-east-1/);
  const first = view.$("#explorer-rows").children[0];
  assert.match(text(first), /web-1/);
  assert.match(text(first), /pat/, "matched EC2 rows borrow the live owner");
  const open = walk(first).find((node) => node.tag === "button" && node.textContent === "Open details");
  open.fire("click");
  assert.deepEqual(view.calls.open, [`${ACCOUNT}:us-east-1:i-0123456789abcdef0`]);
  const volume = view.$("#explorer-rows").children[1];
  assert.equal(walk(volume).some((node) => node.textContent === "Open details"), false, "no details for resources missing from the live inventory");

  view.$("#explorer-more").fire("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.calls.getJson[1], "/api/resources?cursor=p2");
  assert.equal(view.$("#explorer-rows").children.length, 5, "the overlapping row is not duplicated");
  assert.equal(view.$("#explorer-more").hidden, true);
  assert.equal(view.$("#explorer-summary").children.length, 3);

  view.$("#explorer-tag").value = "env=prod";
  view.$("#explorer-tag").fire("input");
  assert.equal(view.$("#explorer-rows").children.length, 1);

  await view.show();
  assert.equal(view.calls.getJson.length, 2, "showing the tab again does not reload");
});

test("init applies server filters, rejects bad input locally and reports API errors", async () => {
  const view = harness({ pages: [new Error("Resource Explorer could not load this inventory."), page([])] });
  await view.show();
  assert.equal(view.$("#explorer-error").hidden, false);
  assert.match(view.$("#explorer-error").textContent, /could not load/);
  assert.equal(view.$("#explorer-results").hidden, true);

  view.$("#explorer-q").value = "bad:query";
  view.$("#explorer-filters").fire("submit");
  assert.equal(view.calls.getJson.length, 1, "invalid filters never reach the server");
  assert.match(view.$("#explorer-error").textContent, /letters, numbers/);

  view.$("#explorer-q").value = "web";
  view.$("#explorer-service").value = "S3";
  view.$("#explorer-priority").value = "essential";
  view.$("#explorer-filters").fire("submit");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.calls.getJson[1], "/api/resources?query=web&service=s3&priority=essential");
  assert.equal(view.$("#explorer-error").hidden, true);
  assert.equal(view.$("#explorer-empty").hidden, false);
  assert.match(view.$("#explorer-empty").textContent, /No indexed resources/);
});

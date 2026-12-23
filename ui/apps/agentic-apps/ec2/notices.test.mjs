import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_TABS, readDashboardLocation } from "./url-state.mjs";
import { ownerMessages, reviewNotices } from "./notices.mjs";

const row = (id, extra = {}) => ({
  resourceId: id, name: null, profile: "dev", accountId: "111122223333", region: "us-east-2", typeLabel: "EC2 instance", instanceType: "t3.large",
  state: "running", monthly: 73, owner: null, ownerEmail: null, inPlan: true, ownerReply: null, priority: "non-essential", ...extra,
});
const options = { title: "Holiday shutdown", stopDate: "2026-12-23", dashboardUrl: "https://grid.example.com/apps/ec2?view=gpu#q=x", accountLabels: { dev: "Dev" } };

const ownerEmail = "owner@example.org";
const reviewText = "**{heading} - Action required**\n\n{resources}\n\n[Join the space](https://eurl.io/#example)";
const legacy = /please confirm|slated to stop|OK to stop|Keep online|Review and answer|respond=|choice=|legacy intro|stays online/i;

test("running Non-essential instances always use ownership review, including reminders", () => {
  const instance = row("i-00000001", { ownerEmail, name: "primary" });
  const settings = { ...options, reviewText, intro: "legacy intro" };
  const expected = ownerMessages([instance], settings).notices[0].markdown;
  assert.ok(expected.startsWith("**Holiday shutdown · 1 VM - Action required**"));
  assert.ok(expected.includes("**primary** · running · [Open](https://grid.example.com/apps/ec2?q=i-00000001)"));
  assert.ok(expected.endsWith("[Join the space](https://eurl.io/#example)"));
  assert.doesNotMatch(expected, legacy);
  for (const priority of ["critical", "essential", "non-essential", null]) {
    const input = [{ ...instance, priority, inPlan: priority === "non-essential", notice: { at: "today" } }];
    const preview = reviewNotices(input, { ...settings, includeNotified: true }, ownerMessages);
    assert.equal(preview.notices[0].markdown, expected);
  }
});

test("one mixed review per recipient with a single heading and only resource links", () => {
  const rows = [
    row("i-00000001", { ownerEmail }),
    row("i-00000002", { ownerEmail, priority: null, inPlan: false }),
    row("i-00000003", { ownerEmail, state: "stopped", inPlan: false }),
    row("i-00000004", { ownerEmail: "other@example.org" }),
    row("i-00000005"),
  ];
  const { notices, missing } = ownerMessages(rows, { ...options, reviewText });
  assert.equal(notices.length, 2);
  assert.deepEqual(missing, [rows[4]]);
  const md = notices.find((notice) => notice.email === ownerEmail).markdown;
  assert.ok(md.startsWith("**Holiday shutdown · 3 VMs - Action required**"));
  assert.equal(md.match(/Action required/g).length, 1);
  assert.equal(md.match(/Join the space/g).length, 1);
  assert.equal(md.match(/\[Open\]/g).length, 3);
  assert.ok(md.includes("stopped"));
  assert.doesNotMatch(md, legacy);
  assert.doesNotMatch(md, /i-00000004|i-00000005/);
});

test("without a template or date the fallback is always a review", () => {
  const rows = [row("i-00000001", { ownerEmail })];
  for (const settings of [options, {}]) {
    const md = ownerMessages(rows, settings).notices[0].markdown;
    assert.ok(md.includes("Please review 1 VM you own"));
    assert.doesNotMatch(md, legacy);
  }
  assert.doesNotMatch(ownerMessages(rows).notices[0].markdown, /https:/);
  const volume = row("vol-00000001", { ownerEmail, instanceType: null, typeLabel: "EBS volume", state: "available" });
  const md = ownerMessages([volume], { ...options, reviewText }).notices[0].markdown;
  assert.match(md, /Please review 1 AWS resource/);
  assert.doesNotMatch(md, /Join the space/);
});

test("names stay on one line without Markdown, and long lists are cut", () => {
  const [notice] = ownerMessages([row("i-0000000e", { ownerEmail, name: "example\nname with [link](x)" })], options).notices;
  assert.ok(notice.markdown.includes("**example name with link (x)**"));
  const many = ownerMessages(Array.from({ length: 30 }, (_, index) => row("i-1" + String(index).padStart(7, "0"), { ownerEmail })), { maxRows: 25 });
  assert.match(many.notices[0].markdown, /and 5 more in the dashboard/);
});

test("review excludes replies, missing email, read-only accounts and prior notices by default", () => {
  const owned = { ownerEmail: "owner@example.org" };
  const input = [row("i-1"), row("i-2", { ...owned, notice: { at: "today" } }),
    row("i-3", { ...owned, ownerReply: { decision: "keep" } }), row("i-4", { ...owned, ownerReply: { decision: "stop" } }),
    row("i-5", { ...owned, readOnly: true })];
  const result = reviewNotices(input, options, ownerMessages);
  assert.equal(result.notices.length, 0);
  assert.deepEqual(result.skipped.map(({ reason }) => reason), ["Missing email", "Already notified", "Keep online", "OK to stop", "Read-only account"]);
  const reminder = reviewNotices(input, { ...options, includeNotified: true }, ownerMessages);
  assert.deepEqual(reminder.notices.flatMap((message) => message.rows.map((r) => r.resourceId)), ["i-2"]);
});

test("Webex review normalizes email and isolates resources in every message and resource link", () => {
  const input = Array.from({ length: 26 }, (_, i) => row("i-" + (100 + i), { ownerEmail: i % 2 ? "a@example.org" : "A@example.org" }));
  input.push(row("i-999", { ownerEmail: "b@example.org" }));
  const { notices } = reviewNotices(input, options, ownerMessages);
  assert.deepEqual(notices.map((n) => [n.email, n.rows.length]), [["a@example.org", 25], ["a@example.org", 1], ["b@example.org", 1]]);
  assert.doesNotMatch(notices[0].markdown, /i-125|i-999/);
  assert.match(notices[1].markdown, /i-125/);
  assert.doesNotMatch(notices[1].markdown, /i-100|i-999/);
});

test("EKS nodes with stale email addresses are skipped even for reminders", () => {
  const ownerEmail = "owner@example.org";
  const node = row("i-00000001", { ownerEmail, ownerExclusion: "EKS node" });
  const other = row("i-00000002", { ownerEmail });
  const result = reviewNotices([node, other], { ...options, includeNotified: true }, ownerMessages);
  assert.deepEqual(result.skipped, [{ row: node, reason: "EKS node" }]);
  assert.deepEqual(result.notices[0].rows, [other]);
});

test("every Open link in a multi-instance notice still resolves independently", () => {
  const ids = Array.from({ length: 9 }, (_, index) => "i-" + String(index + 1).padStart(17, "0"));
  const { notices } = ownerMessages(ids.map((id) => row(id, { ownerEmail })), { ...options, reviewText });
  const targets = notices.flatMap(({ markdown }) => Array.from(markdown.matchAll(/\[Open\]\(([^)]+)\)/g), ([, href]) => {
    const url = new URL(href);
    assert.equal(url.pathname, "/apps/ec2");
    return readDashboardLocation(url.search, url.hash, LEGACY_TABS).noticeId;
  }));
  assert.deepEqual(targets, ids);
});

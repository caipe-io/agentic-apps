import assert from "node:assert/strict";
import test from "node:test";
import { ownerMessages, reviewNotices } from "./notices.mjs";

const row = (id, extra = {}) => ({
  resourceId: id, name: null, profile: "dev", accountId: "111122223333", region: "us-east-2", typeLabel: "EC2 instance", instanceType: "t3.large",
  state: "running", monthly: 73, owner: null, ownerEmail: null, inPlan: true, ownerReply: null, priority: "non-essential", ...extra,
});
const options = { title: "Holiday shutdown", stopDate: "2026-12-23", dashboardUrl: "https://grid.example.com/apps/ec2?view=gpu#q=x", accountLabels: { dev: "Dev" } };

test("one message per owner: plan instances ask OK to stop or Keep online", () => {
  const { notices, missing } = ownerMessages([
    row("i-0000000a", { ownerEmail: "jane@example.com", owner: "Jane", name: "build-box" }),
    row("i-0000000b", { ownerEmail: "jane@example.com" }),
    row("i-0000000d", { owner: "Team without email" }),
  ], options);
  assert.deepEqual(notices.map((notice) => [notice.email, notice.rows.length]), [["jane@example.com", 2]]);
  assert.deepEqual(missing.map((item) => item.resourceId), ["i-0000000d"]);
  const jane = notices[0];
  assert.equal(jane.owner, "Jane");
  assert.match(jane.markdown, /^\*\*Holiday shutdown: please confirm 2 EC2 instances slated to stop by Wed, Dec 23, 2026\*\*/);
  assert.match(jane.markdown, /- build-box \(i-0000000a\) · Dev · us-east-2 · t3\.large · \[OK to stop\]\(https:\/\/grid\.example\.com\/apps\/ec2#view=shutdown&respond=i-0000000a&choice=stop\) · \[Keep online\]\(https:\/\/grid\.example\.com\/apps\/ec2#view=shutdown&respond=i-0000000a&choice=keep\)$/m);
  assert.match(jane.markdown, /\[Review and answer all 2\]\(https:\/\/grid\.example\.com\/apps\/ec2#view=shutdown&respond=i-0000000a,i-0000000b\)/);
  assert.doesNotMatch(jane.markdown, /Questions\?|Reply to/);
});

test("resources outside the plan ask the owner to review, with a link that opens each one", () => {
  const [notice] = ownerMessages([
    row("i-0000000c", { ownerEmail: "omar@example.com", state: "stopped", inPlan: false, priority: null, monthly: 0 }),
    row("vol-0000000a", { ownerEmail: "omar@example.com", inPlan: false, typeLabel: "EBS volume", instanceType: null, state: "available", monthly: 12.4 }),
    row("i-0000000f", { ownerEmail: "omar@example.com", name: "api" }),
  ], options).notices;
  assert.equal(notice.plan.length, 1); assert.equal(notice.review.length, 2);
  assert.match(notice.markdown, /\*\*Please review 2 AWS resources you own\*\*/);
  assert.match(notice.markdown, /- i-0000000c · Dev · us-east-2 · t3\.large · stopped · \[Open\]\(https:\/\/grid\.example\.com\/apps\/ec2\?q=i-0000000c\)$/m);
  assert.match(notice.markdown, /- vol-0000000a · Dev · us-east-2 · EBS volume · available · \$12\/mo · \[Open\]/);
  assert.ok(notice.markdown.indexOf("please confirm 1 EC2 instance") < notice.markdown.indexOf("Please review"), "plan questions come first");
});

test("without a dashboard URL there are no links; reminders skip owners who said OK to stop", () => {
  const plain = ownerMessages([row("i-0000000a", { ownerEmail: "jane@example.com" })], { ...options, dashboardUrl: "" }).notices[0].markdown;
  assert.doesNotMatch(plain, /Keep online|\]\(/);
  const rows = [
    row("i-0000000a", { ownerEmail: "jane@example.com", ownerReply: { decision: "stop", by: "jane@example.com", at: "2026-12-18T10:00:00Z" } }),
    row("i-0000000b", { ownerEmail: "jane@example.com" }),
  ];
  const reminder = ownerMessages(rows, { ...options, onlyAwaiting: true });
  assert.deepEqual(reminder.notices.map((notice) => notice.rows.map((item) => item.resourceId)), [["i-0000000b"]]);
  assert.deepEqual(reminder.answered.map((item) => item.resourceId), ["i-0000000a"]);
  assert.equal(ownerMessages(rows, options).notices[0].rows.length, 2);
});

test("names stay on one line without Markdown, and long lists are cut", () => {
  const [notice] = ownerMessages([row("i-0000000e", { ownerEmail: "ari@example.com", name: "evil\nname with `code` and [link](x)" })], options).notices;
  const line = notice.markdown.split("\n").find((text) => text.startsWith("- "));
  assert.doesNotMatch(line.split(" · [OK")[0], /[\n`[\]]/);
  const many = ownerMessages(Array.from({ length: 30 }, (_, index) => row("i-1" + String(index).padStart(7, "0"), { ownerEmail: "jane@example.com" })), { maxRows: 25 });
  assert.match(many.notices[0].markdown, /…and 5 more in the dashboard/);
});

test("operator intro replaces the built-in explanation, as plain text", () => {
  const intro = "We are stopping non-essential resources for the break. To keep yours online, use Keep online and add a reason. See [x](https://evil) *now*\n<b>.";
  const [notice] = ownerMessages([row("i-0000000a", { ownerEmail: "jane@example.com" })], { ...options, intro }).notices;
  assert.match(notice.markdown, /\n\nWe are stopping non-essential resources for the break\. To keep yours online, use Keep online and add a reason\. See x https:\/\/evil now b \.\n\n- i-0000000a/);
  assert.doesNotMatch(notice.markdown, /You are listed as the owner of these running instances|Please answer for each one/);
  assert.match(notice.markdown, /\[Keep online\]\(https:\/\/grid\.example\.com\/apps\/ec2#view=shutdown&respond=i-0000000a&choice=keep\)/);
  const review = ownerMessages([row("i-0000000b", { ownerEmail: "jane@example.com", inPlan: false })], { ...options, intro }).notices[0].markdown;
  assert.doesNotMatch(review, /We are stopping/, "review-only notices keep their own wording");
});

test("shutdown reviews show the current state and priority before instance details", () => {
  const rows = [
    row("i-0000000a", { ownerEmail: "jane@example.com", name: "ci", inPlan: false, priority: "essential", ownerReply: { decision: "keep", reason: "CI" } }),
    row("i-0000000b", { ownerEmail: "jane@example.com", inPlan: false, priority: null }),
  ];
  const md = ownerMessages(rows, options).notices[0].markdown;
  assert.ok(md.startsWith("**Holiday shutdown · 2 VMs**"));
  assert.ok(md.includes("- **ci** · running · Essential · you chose Keep online · stays online · [Open]"));
  assert.ok(md.includes("i-0000000a · Dev · us-east-2 · t3.large · $73/mo"));
  assert.ok(md.includes("- **i-0000000b** · running · no priority · stays online · [Open]"));
  assert.ok(md.endsWith("If a running instance can be stopped by Wed, Dec 23, 2026, ask a dashboard admin to mark it **Non-essential**."));
  const noShutdown = ownerMessages(rows, { ...options, stopDate: null }).notices[0].markdown;
  assert.match(noShutdown, /Please check that each one is still needed/);
  assert.doesNotMatch(noShutdown, /stays online/);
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

test("Webex review normalizes email and isolates resources in every message and reply link", () => {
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

test("a mixed review keeps the stopped VM separate from the one staying online", () => {
  const common = { ownerEmail: "owner@example.org", inPlan: false, priority: null, monthly: null };
  const rows = [
    row("i-00000001", { ...common, name: "primary", state: "stopped" }),
    row("i-00000002", { ...common, name: "secondary", state: "running" }),
  ];
  const md = ownerMessages(rows, options).notices[0].markdown;
  assert.ok(md.includes("- **primary** · stopped · [Open](https://grid.example.com/apps/ec2?q=i-00000001)"));
  assert.ok(md.includes("- **secondary** · running · no priority · stays online · [Open](https://grid.example.com/apps/ec2?q=i-00000002)"));
  assert.equal(md.match(/stays online/g).length, 1);
  assert.doesNotMatch(md, /approv|choice=(stop|keep)/i);
});

test("the deployment can place the heading and review list before the response instructions", () => {
  const reviewText = "**{heading} - Action required**\n\nReview these instances.\n\n{resources}\n\nReply with priority and availability.";
  const rows = ["stopped", "running"].map((state, index) => row("i-0000000" + index, {
    state, ownerEmail: "owner@example.org", inPlan: false, priority: null,
  }));
  const render = (items) => ownerMessages(items, { ...options, reviewText }).notices[0].markdown;
  const md = render(rows);
  assert.ok(md.startsWith("**Holiday shutdown · 2 VMs - Action required**\n\nReview these instances.\n\n- "));
  assert.ok(md.endsWith("Reply with priority and availability."));
  assert.equal(md.match(/\[Open\]/g).length, 2);
  assert.doesNotMatch(md, /approv|stays online|\{resources\}|\{heading\}/i);
  assert.ok(render(rows.slice(0, 1)).startsWith("**Holiday shutdown · 1 VM - Action required**"));
  assert.doesNotMatch(render([{ ...rows[1], inPlan: true }]), /Action required/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { ownerMessages } from "./notices.mjs";

const row = (id, extra = {}) => ({
  resourceId: id, name: null, profile: "dev", accountId: "111122223333", region: "us-east-2", typeLabel: "EC2 instance", instanceType: "t3.large",
  state: "running", monthly: 73, owner: null, ownerEmail: null, inPlan: true, ownerReply: null, priority: "non-essential", ...extra,
});
const options = { title: "Holiday shutdown", stopDate: "2026-12-23", dashboardUrl: "https://grid.example.com/apps/ec2?view=gpu#q=x", accountLabels: { dev: "Dev" }, sender: "lead@example.com" };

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
  assert.match(jane.markdown, /Questions\? Reply to lead@example\.com\.$/);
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

test("during a shutdown, running instances outside the plan say why they stay online", () => {
  const rows = [
    row("i-0000000a", { ownerEmail: "jane@example.com", name: "ci", inPlan: false, priority: "essential", ownerReply: { decision: "keep", reason: "CI" } }),
    row("i-0000000b", { ownerEmail: "jane@example.com", inPlan: false, priority: null }),
  ];
  const md = ownerMessages(rows, options).notices[0].markdown;
  assert.match(md, /only running instances labeled Non-essential are stopped, so the instances below stay online and there is nothing to approve\. If one can be stopped, or is no longer needed, reply to lead@example\.com/);
  assert.match(md, /- ci \(i-0000000a\) · Dev · us-east-2 · t3\.large · running · Essential · you chose Keep online · stays online · \$73\/mo · \[Open\]/);
  assert.match(md, /- i-0000000b · .* · running · no priority · stays online · /);
  const noShutdown = ownerMessages(rows, { ...options, stopDate: null }).notices[0].markdown;
  assert.match(noShutdown, /Please check that each one is still needed/);
  assert.doesNotMatch(noShutdown, /stays online/);
});

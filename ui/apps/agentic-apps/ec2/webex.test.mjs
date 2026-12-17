import assert from "node:assert/strict";
import test from "node:test";
import { sendWebexDirectMessage, webexBotConfiguration, WebexSendError } from "./webex.mjs";

test("the bot is off without a token and rejects malformed tokens", () => {
  assert.equal(webexBotConfiguration({}), null);
  assert.equal(webexBotConfiguration({ EC2_WEBEX_BOT_TOKEN: "  " }), null);
  assert.deepEqual(webexBotConfiguration({ EC2_WEBEX_BOT_TOKEN: " abc " }), { token: "abc" });
  assert.throws(() => webexBotConfiguration({ EC2_WEBEX_BOT_TOKEN: "abc def" }));
});

test("a notice is posted once, as the bot, to the one recipient", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 }); };
  const id = await sendWebexDirectMessage({ token: "bot-token" }, { toPersonEmail: "jane@example.com", markdown: "**Hi**" }, fetchImpl);
  assert.equal(id, "msg-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://webexapis.com/v1/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer bot-token");
  assert.deepEqual(JSON.parse(calls[0].init.body), { toPersonEmail: "jane@example.com", markdown: "**Hi**" });
});

test("Webex failures become plain messages without the token", async () => {
  for (const [status, pattern] of [[401, /bot token/], [403, /did not allow/], [404, /no person/], [429, /limiting/], [500, /HTTP 500/]]) {
    const fetchImpl = async () => new Response("{}", { status });
    await assert.rejects(sendWebexDirectMessage({ token: "secret-token" }, { toPersonEmail: "jane@example.com", markdown: "x" }, fetchImpl), (error) => {
      assert.ok(error instanceof WebexSendError);
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /secret-token/);
      return true;
    });
  }
  await assert.rejects(sendWebexDirectMessage({ token: "t" }, { toPersonEmail: "jane@example.com", markdown: "x" }, async () => { throw new TypeError("fetch failed"); }), /Could not reach Webex/);
  await assert.rejects(sendWebexDirectMessage(null, { toPersonEmail: "jane@example.com", markdown: "x" }), /not configured/);
  await assert.rejects(sendWebexDirectMessage({ token: "t" }, { toPersonEmail: "jane@example.com", markdown: "x".repeat(7001) }, async () => { throw new Error("not called"); }), /too long/);
});

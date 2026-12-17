// Shutdown-plan owner notices, sent as the deployment's Webex bot. The bot token stays on the
// server: browsers never see it, and the server writes every message itself (see server.mjs).

const WEBEX_MESSAGES_URL = "https://webexapis.com/v1/messages";
const WEBEX_TIMEOUT_MS = 15_000;
// Webex caps a message at 7,439 bytes; a 25-instance notice stays well under this.
const WEBEX_MARKDOWN_LIMIT = 7_000;

export class WebexSendError extends Error {}

/** The bot settings from EC2_WEBEX_BOT_TOKEN, or null when owner notices are off. */
export function webexBotConfiguration(env) {
  const token = String(env.EC2_WEBEX_BOT_TOKEN || "").trim();
  if (!token) return null;
  if (/\s/.test(token)) throw new Error("EC2_WEBEX_BOT_TOKEN must be a single bot access token.");
  return { token };
}

/** Sends one direct message to a person by email. Resolves to the Webex message ID. */
export async function sendWebexDirectMessage(bot, { toPersonEmail, markdown }, fetchImpl = fetch) {
  if (!bot?.token) throw new WebexSendError("Owner notices are not configured here.");
  if (!markdown || markdown.length > WEBEX_MARKDOWN_LIMIT) throw new WebexSendError("The notice is too long for one Webex message.");
  let response;
  try {
    response = await fetchImpl(WEBEX_MESSAGES_URL, {
      method: "POST",
      headers: { authorization: "Bearer " + bot.token, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ toPersonEmail, markdown }),
      signal: AbortSignal.timeout(WEBEX_TIMEOUT_MS),
    });
  } catch (error) {
    throw new WebexSendError(error?.name === "TimeoutError" ? "Webex did not answer in time. Try again." : "Could not reach Webex. Try again.");
  }
  if (response.ok) {
    const body = await response.json().catch(() => ({}));
    return typeof body.id === "string" ? body.id : null;
  }
  throw new WebexSendError(webexErrorText(response.status));
}

function webexErrorText(status) {
  if (status === 401) return "Webex rejected the bot token. Ask an administrator to check it.";
  if (status === 403) return "Webex did not allow the bot to message this person.";
  if (status === 404) return "Webex has no person with this email address.";
  if (status === 429) return "Webex is limiting messages right now. Try again in a minute.";
  return "Webex did not accept the message (HTTP " + status + "). Try again.";
}

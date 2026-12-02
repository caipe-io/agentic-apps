import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";

test("HTTP reboot enforces signed scope and server-derived identity before any AWS operation", { timeout: 10_000 }, async (t) => {
  const secret = "example-reboot-runtime-test-secret-12345";
  const child = spawn(process.execPath, ["server.mjs"], { cwd: new URL(".", import.meta.url), env: { ...process.env, NODE_ENV: "test", EC2_APP_PORT: "0", EC2_BACKGROUND_REFRESH_ENABLED: "false", EC2_AWS_ACCOUNT_LIST: "primary:111111111111", EC2_AWS_REGIONS: "us-east-1", EC2_REBOOT_ENABLED: "true", EC2_REBOOT_PROFILES: "primary", EC2_REBOOT_ROLE_NAME: "example-reboot", EC2_CROSS_ACCOUNT_ROLE_NAME: "example-read-only", EC2_REBOOT_OWNER_EMAIL_TAG_KEYS: "OwnerEmail", AGENTIC_APP_TOKEN_SECRET: secret }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stderr = ""; child.stderr.on("data", (chunk) => stderr += chunk);
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => { const match = chunk.toString().match(/localhost:(\d+)/); if (match) resolve(match[1]); });
    child.once("error", reject); child.once("exit", () => reject(new Error("Runtime exited: " + stderr)));
  });
  const token = (scp, extra = {}) => {
    const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = enc({ alg: "HS256" }) + "." + enc({ iss: "caipe-agentic-apps", aud: "agentic-app:ec2", app_id: "ec2", sub: "test-user", email: "test-user@example.com", scp, exp: Math.floor(Date.now() / 1000) + 60, ...extra });
    return input + "." + createHmac("sha256", secret).update(input).digest("base64url");
  };
  const url = "http://127.0.0.1:" + port;
  const post = (accessToken, body = { kind: "prepare", profile: "unconfigured", instanceId: "i-0123456789abcdef0", region: "us-east-1" }) => fetch(url + "/api/reboot-request", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { ...(accessToken ? { authorization: "Bearer " + accessToken } : {}), "x-user-email": "test-user@example.com" } });
  assert.equal((await post()).status, 401);
  for (const scope of ["ec2:read", "ec2:stop", "ec2:agent:invoke"]) assert.equal((await post(token([scope]))).status, 403);
  assert.equal((await post(token(["ec2:reboot"], { email: null }))).status, 403);
  const forged = token(["ec2:reboot"]).split("."); forged[1] = Buffer.from(JSON.stringify({ sub: "other-user", email: "other-user@example.com" })).toString("base64url");
  assert.equal((await post(forged.join("."))).status, 401);
  assert.equal((await post(token(["ec2:reboot"]), "x".repeat(5000))).status, 400);
  const unavailable = await post(token(["ec2:reboot"]));
  assert.equal(unavailable.status, 400); assert.match((await unavailable.json()).error, /enabled for reboot/);
  const capability = await fetch(url + "/api/reboot-capability", { headers: { authorization: "Bearer " + token(["ec2:read"]) } });
  assert.deepEqual((await capability.json()).data, { allowed: true, profiles: ["primary"], ownershipTags: [{ key: "OwnerEmail", values: ["test-user@example.com"] }] });
});

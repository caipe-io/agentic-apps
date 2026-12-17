import assert from "node:assert/strict";
import test from "node:test";
import { canEditEc2Labels } from "./labels.mjs";
import { canManageEc2Power } from "./power.mjs";
import { createTeamMembership, parseEditorTeams } from "./teams.mjs";

function fakeDatabase({ sources = [], teams = [], fail = false } = {}) {
  const calls = [];
  const matches = (doc, query) => Object.entries(query).every(([key, condition]) => {
    if (key === "$or") return condition.some((part) => matches(doc, part));
    const value = key === "members.user_id" ? (doc.members || []).map((member) => member.user_id) : doc[key];
    const values = Array.isArray(value) ? value : [value];
    if (condition && typeof condition === "object" && "$in" in condition) return values.some((item) => condition.$in.includes(item));
    if (condition && typeof condition === "object" && "$nin" in condition) return values.every((item) => !condition.$nin.includes(item));
    return values.includes(condition);
  });
  const collection = (name, rows) => ({
    async findOne(query) {
      calls.push(name);
      if (fail) throw new Error("connection refused");
      return rows.find((row) => matches(row, query)) || null;
    },
  });
  return {
    calls,
    collection: (name) => collection(name, name === "teams" ? teams : sources),
  };
}

const silent = { warn() {} };

test("editor teams come from a comma-separated deployment variable", () => {
  assert.deepEqual(parseEditorTeams(" platform-team, SRE ,platform-team,"), ["platform-team", "sre"]);
  assert.deepEqual(parseEditorTeams(undefined), []);
  assert.throws(() => parseEditorTeams("platform team"), /invalid team slugs: platform team/);
  assert.throws(() => parseEditorTeams("-bad"), /invalid team slugs/);
});

test("no configured teams means no one qualifies and Grid is never read", async () => {
  const database = fakeDatabase({ sources: [{ team_slug: "platform-team", user_subject: "sub-1", status: "active" }] });
  const membership = createTeamMembership(database, [], { log: silent });
  assert.equal(membership.enabled, false);
  assert.equal(await membership.isMember({ subject: "sub-1" }), false);
  assert.deepEqual(database.calls, []);
});

test("active membership by subject or email in a configured team counts", async () => {
  const database = fakeDatabase({ sources: [
    { team_slug: "platform-team", user_subject: "sub-1", status: "active" },
    { team_slug: "platform-team", user_email: "pat@example.com", status: "active" },
    { team_slug: "platform-team", user_subject: "sub-removed", status: "removed" },
    { team_slug: "other-team", user_subject: "sub-other", status: "active" },
  ] });
  const membership = createTeamMembership(database, ["platform-team"], { log: silent });
  assert.equal(await membership.isMember({ subject: "sub-1" }), true);
  assert.equal(await membership.isMember({ subject: "sub-2", email: "Pat@Example.com" }), true);
  assert.equal(await membership.isMember({ subject: "sub-removed" }), false);
  assert.equal(await membership.isMember({ subject: "sub-other" }), false);
  assert.equal(await membership.isMember({ email: "pat@example.com" }), false, "a subject is required");
});

test("members listed only on an active team document count by email", async () => {
  const database = fakeDatabase({ teams: [
    { slug: "platform-team", status: "active", members: [{ user_id: "lee@example.com", role: "member" }] },
    { slug: "platform-team-old", status: "archived", members: [{ user_id: "kim@example.com", role: "member" }] },
  ] });
  const membership = createTeamMembership(database, ["platform-team", "platform-team-old"], { log: silent });
  assert.equal(await membership.isMember({ subject: "s1", email: "lee@example.com" }), true);
  assert.equal(await membership.isMember({ subject: "s2", email: "kim@example.com" }), false);
  assert.equal(await membership.isMember({ subject: "s3" }), false);
});

test("answers are cached briefly and lookup failures answer no without caching", async () => {
  let clock = 0;
  const database = fakeDatabase({ sources: [{ team_slug: "platform-team", user_subject: "sub-1", status: "active" }] });
  const membership = createTeamMembership(database, ["platform-team"], { ttlMs: 1000, now: () => clock, log: silent });
  assert.equal(await membership.isMember({ subject: "sub-1" }), true);
  assert.equal(await membership.isMember({ subject: "sub-1" }), true);
  assert.equal(database.calls.length, 1);
  clock = 1001;
  await membership.isMember({ subject: "sub-1" });
  assert.equal(database.calls.length, 2);

  const broken = fakeDatabase({ fail: true });
  const failing = createTeamMembership(broken, ["platform-team"], { log: silent });
  assert.equal(await failing.isMember({ subject: "sub-1" }), false);
  assert.equal(await failing.isMember({ subject: "sub-1" }), false);
  assert.equal(broken.calls.length, 2);
});

test("team members may edit labels and use power controls, still only with the signed scopes", () => {
  const editors = new Set();
  const member = { subject: "sub-1", scopes: ["ec2:read"], raw: {} };
  assert.equal(canEditEc2Labels(member, editors, true), true);
  assert.equal(canEditEc2Labels(member, editors, false), false);
  assert.equal(canEditEc2Labels({ ...member, scopes: [] }, editors, true), false);

  const settings = { enabled: true, subjects: [] };
  const powerScopes = ["ec2:read", "ec2:power"];
  assert.equal(canManageEc2Power({ ...member, scopes: powerScopes }, settings, true), true);
  assert.equal(canManageEc2Power({ ...member, scopes: powerScopes }, settings, false), false);
  assert.equal(canManageEc2Power({ ...member, scopes: ["ec2:read"] }, settings, true), false);
  assert.equal(canManageEc2Power({ ...member, scopes: powerScopes }, { ...settings, enabled: false }, true), false);
});

test("page loads show power controls without the power scope; power requests still need it", () => {
  const settings = { enabled: true, subjects: [] };
  const pageLoad = { subject: "sub-1", scopes: ["ec2:read"], raw: {} };
  assert.equal(canManageEc2Power(pageLoad, settings, true, { requireScope: false }), true);
  assert.equal(canManageEc2Power(pageLoad, settings, false, { requireScope: false }), false);
  assert.equal(canManageEc2Power(pageLoad, settings, true), false);
  assert.equal(canManageEc2Power({ ...pageLoad, scopes: [] }, settings, true, { requireScope: false }), false);
});

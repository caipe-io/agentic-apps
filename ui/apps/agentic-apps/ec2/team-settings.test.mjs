import assert from "node:assert/strict";
import test from "node:test";
import { canManageTeamSettings, createTeamSettings, SettingsConflict, validateTeamSettings } from "./team-settings.mjs";

const domains = ["example.org"];
const team = { team: "Example Team", ownerEmail: "group@example.org" };
const initial = { revision: 0, teamOwners: [team], suggestInventory: true };

test("directory access requires a signed administrator or verified settings team member with read scope", () => {
  const admin = { subject: "example", scopes: ["ec2:read"], raw: { is_admin: true } };
  assert.equal(canManageTeamSettings(admin), true);
  const member = { ...admin, raw: {} };
  assert.equal(canManageTeamSettings(member, true), true);
  assert.equal(canManageTeamSettings(member, false), false);
  assert.equal(canManageTeamSettings(member, "true"), false);
  assert.equal(canManageTeamSettings({ ...member, scopes: [] }, true), false);
  assert.equal(canManageTeamSettings({ ...member, subject: "" }, true), false);
  for (const id of [null, {}, { ...admin, subject: "" }, { ...admin, scopes: [] }, { ...admin, raw: { is_admin: "true" } }]) {
    assert.equal(canManageTeamSettings(id), false);
  }
});

test("directory validates names, email policy, uniqueness, bounds and revision", () => {
  const check = (fields) => validateTeamSettings({ ...initial, ...fields }, domains);
  assert.deepEqual(check({ teamOwners: [{ team: "  Example   Team", ownerEmail: "Group@EXAMPLE.ORG", extra: true }] }), initial);
  for (const fields of [{ revision: -1 }, { revision: "0" }, { suggestInventory: 1 }, { teamOwners: {} },
    { teamOwners: Array(101).fill(team) }, { teamOwners: [team, { ...team, team: "example team" }] },
    { teamOwners: [null] }, { teamOwners: [{ ...team, team: "*" }] },
    { teamOwners: [{ ...team, ownerEmail: "group@example.com" }] }, { teamOwners: [{ ...team, ownerEmail: "bad%mail@example.org" }] }]) {
    assert.throws(() => check(fields));
  }
});

test("settings isolate environments, preserve an empty list and reject stale writes", async () => {
  const docs = new Map();
  const collection = {
    findOne: ({ _id }) => docs.get(_id),
    updateOne({ _id, revision }, { $set }, { upsert }) {
      const current = docs.get(_id);
      if (current && current.revision !== revision) {
        if (upsert) throw Object.assign(new Error(), { code: 11000 });
        return { matchedCount: 0 };
      }
      assert.ok(current || upsert);
      docs.set(_id, $set);
      return current ? { matchedCount: 1 } : { upsertedCount: 1 };
    },
  };
  const directory = (id) => createTeamSettings(collection, id, [team], domains);
  const primary = directory("primary");
  assert.deepEqual(await primary.load(), initial);
  const saved = await primary.save({ ...initial, teamOwners: [], suggestInventory: false }, "example");
  await assert.rejects(primary.save(initial, "other"), SettingsConflict);
  assert.deepEqual(await directory("primary").load(), { revision: 1, teamOwners: [], suggestInventory: false });
  assert.deepEqual(await directory("secondary").load(), initial);
  await primary.save({ ...saved, teamOwners: [team] }, "example");
  await assert.rejects(primary.save(saved, "other"), SettingsConflict);
  assert.equal(docs.get("primary").updatedBy, "example");
  assert.equal((await primary.load()).revision, 2);
});

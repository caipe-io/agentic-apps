import assert from "node:assert/strict";
import test from "node:test";
import { serializeViews } from "../command-center.mjs";
import { settingsView } from "./settings.mjs";

test("team settings use editable comboboxes with separate suggestion lists", () => {
  const { markup } = settingsView;
  for (const field of ["name", "email"]) {
    const id = "settings-" + field;
    assert.ok(markup.includes('<label for="' + id + '">'));
    const input = markup.match(new RegExp('<input id="' + id + '"[^>]*>'))[0];
    assert.match(input, /role="combobox" aria-autocomplete="list" aria-expanded="false"/);
    assert.ok(input.includes('aria-controls="' + id + '-options"'));
    assert.ok(markup.includes('id="' + id + '-options" class="settings-options" role="listbox"'));
    assert.match(input, /required autocomplete="off"/);
    assert.doesNotMatch(input, /\slist=/);
  }
  assert.match(markup, /id="settings-email" type="email"/);
});

test("settings reuse workspace matching and preserve mailbox ranking for equally good results", () => {
  const [{ lib }] = new Function("return " + serializeViews([settingsView]))();
  const teams = lib.workspaceTeams([{ tags: [{ key: "Team", value: "Example" }] },
    { tags: [{ key: "team", value: "example" }] }]);
  assert.deepEqual(lib.matchTeams(teams, "AMP").map(t => t.name), ["Example"]);
  const emails = ["test-lab", "lab-z", "lab-a"].map(value => value + "@example.org");
  const options = emails.map(name => ({ name, key: lib.teamKey(name) }));
  assert.deepEqual(lib.matchTeams(options, " LAB ").map(t => t.name), [emails[1], emails[2], emails[0]]);
  assert.deepEqual(lib.matchTeams(options, "new@example.org"), []);
});

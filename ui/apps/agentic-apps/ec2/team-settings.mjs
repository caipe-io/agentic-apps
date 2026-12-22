import { normalizeOwnerEmail, teamName } from "./labels.mjs";

export class SettingsConflict extends Error {}

export function canManageTeamSettings(identity, settingsTeamMember = false) {
  return Boolean(identity?.subject && (identity.raw?.is_admin === true || settingsTeamMember === true) && identity.scopes?.includes("ec2:read"));
}

// Team names remain values, never database keys. A saved empty list replaces deployment defaults.
export function validateTeamSettings(input, domains) {
  if (!Array.isArray(input?.teamOwners) || input.teamOwners.length > 100 ||
      typeof input.suggestInventory !== "boolean" || !Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw new Error("Provide a settings revision and up to 100 team mailboxes.");
  }
  const seen = new Set();
  const teamOwners = input.teamOwners.map((item) => {
    const team = teamName(item?.team);
    if (seen.has(team.toLowerCase())) throw new Error("Each team can have only one default mailbox.");
    seen.add(team.toLowerCase());
    const ownerEmail = normalizeOwnerEmail(item?.ownerEmail, domains);
    if (!ownerEmail || ownerEmail.includes("%")) throw new Error("Enter a valid team mailbox in an allowed domain.");
    return { team, ownerEmail };
  });
  return { revision: input.revision, suggestInventory: input.suggestInventory, teamOwners };
}

export function createTeamSettings(collection, id, defaults, domains) {
  const initial = { revision: 0, teamOwners: defaults, suggestInventory: true };
  return {
    async load() {
      const doc = await collection.findOne({ _id: id });
      return doc ? validateTeamSettings(doc, domains) : initial;
    },
    async save(settings, subject) {
      const { revision } = settings;
      const next = { ...settings, revision: revision + 1 };
      try {
        const result = await collection.updateOne({ _id: id, revision },
          { $set: { ...next, updatedAt: new Date(), updatedBy: subject } }, { upsert: revision === 0 });
        if (!result.matchedCount && !result.upsertedCount) throw new SettingsConflict();
      } catch (error) {
        if (error.code === 11000) throw new SettingsConflict();
        throw error;
      }
      return next;
    },
  };
}

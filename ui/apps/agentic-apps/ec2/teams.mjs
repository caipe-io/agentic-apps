// Grid team membership for EC2 write access.
//
// The host's app token carries the caller's subject and email but not their
// groups, so the app reads Grid's own team records. Which teams count is set by
// the deployment (EC2_EDITOR_TEAMS); with none configured nobody qualifies.

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INACTIVE_TEAM_STATUSES = ["archived", "disabled", "pending_review"];

/** Comma-separated Grid team slugs; invalid entries are refused so a typo cannot widen access. */
export function parseEditorTeams(value) {
  const slugs = [...new Set(String(value || "").split(",").map((slug) => slug.trim().toLowerCase()).filter(Boolean))];
  const invalid = slugs.filter((slug) => !SLUG.test(slug));
  if (invalid.length) throw new Error(`EC2_EDITOR_TEAMS has invalid team slugs: ${invalid.join(", ")}`);
  return slugs;
}

/**
 * Answers "is this caller an active member of a configured team?".
 * Answers are cached briefly per caller; lookup failures answer no and are not cached.
 */
export function createTeamMembership(database, slugs, { ttlMs = 60_000, now = Date.now, log = console } = {}) {
  const cache = new Map();
  if (!database || !slugs.length) return { enabled: false, slugs, isMember: async () => false };
  const sources = database.collection("team_membership_sources");
  const teams = database.collection("teams");

  async function lookup(subject, email) {
    const who = [{ user_subject: subject }];
    if (email) who.push({ user_email: { $in: [email, email.toLowerCase()] } });
    if (await sources.findOne({ team_slug: { $in: slugs }, status: "active", $or: who }, { projection: { _id: 1 } })) return true;
    // Teams managed only in the admin page keep members on the team document, keyed by email.
    if (!email) return false;
    return Boolean(await teams.findOne({
      slug: { $in: slugs }, status: { $nin: INACTIVE_TEAM_STATUSES },
      "members.user_id": { $in: [email, email.toLowerCase()] },
    }, { projection: { _id: 1 } }));
  }

  return {
    enabled: true,
    slugs,
    async isMember(identity) {
      const subject = typeof identity?.subject === "string" ? identity.subject : "";
      if (!subject) return false;
      const email = typeof identity.email === "string" && identity.email.includes("@") ? identity.email.trim() : "";
      const key = `${subject}\n${email}`;
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now()) return cached.member;
      try {
        const member = await lookup(subject, email);
        if (cache.size > 1000) cache.clear();
        cache.set(key, { member, expiresAt: now() + ttlMs });
        return member;
      } catch (error) {
        log.warn("[ec2-teams] Team lookup failed", { error: error?.name || "Error" });
        return false;
      }
    },
  };
}

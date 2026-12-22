import { matchesInstanceName } from "./instance-globs.mjs";
import { randomUUID } from "node:crypto";
import { resolveEc2Scope } from "./inventory.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";

/** Dashboard lifecycle labels. Values are stored as keys (in the label database, or in a Lifecycle tag with EC2_LABEL_STORE=tags). */
export const EC2_LIFECYCLES = {
  delete: "DELETE",
  "recheck-6m": "Recheck in 6 months",
  "check-owner": "Check with owner",
};

const RESOURCE_ID = /^(?:i-[a-f0-9]{8}(?:[a-f0-9]{9})?|vol-[a-f0-9]{8}(?:[a-f0-9]{9})?|eipalloc-[a-f0-9]{8}(?:[a-f0-9]{9})?)$/;
const REVISION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER = /^[\p{L}\p{N}][\p{L}\p{N} .,@&()'/_+-]{0,119}$/u;
export const EC2_LABEL_BATCH_LIMIT = 50;

/** Comma-separated email domains (for example "example.com") that owner emails must use. Empty allows any domain. */
export function parseOwnerEmailDomains(value) {
  const domains = String(value || "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  for (const domain of domains) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) throw new Error("EC2_OWNER_EMAIL_DOMAINS has an invalid domain: " + domain);
  }
  return [...new Set(domains)];
}

/** A normalized owner email, or null when the value is not an acceptable address. */
export function normalizeOwnerEmail(value, domains = []) {
  const EMAIL = /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9_%+-])?@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email) || email.includes("..")) return null;
  if (domains.length && !domains.includes(email.slice(email.indexOf("@") + 1))) return null;
  return email;
}

const tagKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, "");

/** Comma-separated tag keys whose value is the owner's mail alias (for example "MailAlias"). Empty by default: set per deployment. */
export function parseOwnerAliasTagKeys(value) {
  const keys = [...new Set(String(value ?? "").split(",").map((key) => key.trim()).filter(Boolean))];
  if (keys.length > 8 || keys.some((key) => key.length > 128)) throw new Error("EC2_OWNER_ALIAS_TAG_KEYS takes up to eight tag keys of at most 128 characters.");
  return keys;
}

/** An owner email from a mail-alias tag: "jdoe" becomes jdoe@<first allowed domain>; a full address must be allowed. */
export function aliasTagEmail(tags, aliasTagKeys, domains = []) {
  const keys = (aliasTagKeys || []).map(tagKey);
  const value = String((tags || []).find((tag) => keys.includes(tagKey(tag.key)) && String(tag.value).trim())?.value || "").trim().toLowerCase();
  if (!value) return null;
  if (value.includes("@")) return normalizeOwnerEmail(value, domains);
  return domains.length && /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(value) ? normalizeOwnerEmail(value + "@" + domains[0], domains) : null;
}

/** Use cluster membership tags on instances only. Names and generic Karpenter tags are ambiguous. */
export function ownerExclusion(row, patterns) {
  if (!row?.instanceId) return null;
  const keys = ["aws:eks:cluster-name", "eks:cluster-name", "eks:eks-cluster-name", "eks:nodegroup-name"];
  if (row.tags?.some(({ key, value }) => keys.includes(key) && typeof value === "string" && value.trim())) return "EKS node";
  return matchesInstanceName(row.name, patterns) ? "Name exclusion" : null;
}

/**
 * The owner email the dashboard uses for a resource, in order: a saved owner email; an owner label
 * that is an allowed address; a mail-alias tag (EC2_OWNER_ALIAS_TAG_KEYS); and, with no owner label, an owner
 * tag that is an allowed address.
 */
export function resourceOwnerEmail(labels, row, ownerTagKeys, domains = [], aliasTagKeys = [], patterns = []) {
  if (ownerExclusion(row, patterns)) return null;
  const { tags } = row;
  if (labels?.ownerEmail) return normalizeOwnerEmail(labels.ownerEmail, domains);
  const labelEmail = normalizeOwnerEmail(labels?.owner || null, domains);
  if (labelEmail) return labelEmail;
  const alias = aliasTagEmail(tags, aliasTagKeys, domains);
  if (alias) return alias;
  if (labels?.owner) return null;
  const keys = (ownerTagKeys || []).map(tagKey);
  const tagOwner = (tags || []).find((tag) => keys.includes(tagKey(tag.key)) && String(tag.value).trim())?.value;
  return normalizeOwnerEmail(tagOwner || null, domains);
}

/** Owner answers to a shutdown notice. */
export const EC2_OWNER_REPLIES = { stop: "OK to stop", keep: "Keep online" };
export const EC2_OWNER_REPLY_LIMIT = 25;

function plainReason(value) {
  if (value !== undefined && value !== null && typeof value !== "string") throw new Error("The reason must be text.");
  const reason = String(value || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (reason.length > 200) throw new Error("Keep the reason under 200 characters.");
  return reason || null;
}

function instanceTargets(items, configuration, limit, verb, { anyKind = false } = {}) {
  if (!Array.isArray(items) || !items.length || items.length > limit) throw new Error(verb + " between 1 and " + limit + " instances at a time.");
  const seen = new Set();
  return items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid instance.");
    const target = resolveEc2LabelTarget(item, configuration);
    if (!anyKind && resourceKind(target.resourceId) !== "instance") throw new Error("Only EC2 instances are in the shutdown plan.");
    const key = [target.accountId, target.region, target.resourceId].join(":");
    if (seen.has(key)) throw new Error("Each instance can appear once per request.");
    seen.add(key);
    return { target, item };
  });
}

/**
 * An owner's answers to a shutdown notice: each item says "stop" (OK to stop) or "keep" (keep online).
 * The older keep-online request (kind "keep-online") means "keep" for every item.
 */
export function parseOwnerReply(input, configuration) {
  const legacy = input.kind === "keep-online";
  const replies = instanceTargets(input.items, configuration, EC2_OWNER_REPLY_LIMIT, "Answer for").map(({ target, item }) => {
    const decision = legacy ? "keep" : item.decision;
    if (!Object.hasOwn(EC2_OWNER_REPLIES, decision)) throw new Error("Choose OK to stop or Keep online for each instance.");
    return { target, decision };
  });
  return { replies, reason: plainReason(input.reason) };
}

/** One owner notice an editor asks the server to send: the owner's email and the resources it covers. */
export function parseOwnerNotice(input, configuration, domains = []) {
  const email = normalizeOwnerEmail(input.email, domains);
  if (!email) throw new Error(domains.length ? "Send notices to an owner email at " + domains.join(" or ") + "." : "Send notices to a valid owner email.");
  const targets = instanceTargets(input.items, configuration, EC2_OWNER_REPLY_LIMIT, "Notify about", { anyKind: true }).map(({ target }) => target);
  return { email, targets };
}

export class StaleLabelError extends Error {}

/** Grid admins, listed editors and members of the configured Grid teams may save labels; everyone else sees them read-only. */
export function canEditEc2Labels(identity, editors, teamMember = false) {
  if (!identity?.subject || !identity.scopes?.includes("ec2:read")) return false;
  return identity.raw?.is_admin === true || editors.has(identity.subject) || teamMember === true;
}

export function resourceKind(resourceId) {
  return resourceId.startsWith("i-") ? "instance" : resourceId.startsWith("vol-") ? "volume" : "address";
}

export function resolveEc2LabelTarget(input, configuration) {
  const scope = resolveEc2Scope(input, configuration);
  if (typeof input.accountId !== "string" || !/^\d{12}$/.test(input.accountId) ||
      (scope.accountId && scope.accountId !== input.accountId) ||
      typeof input.resourceId !== "string" || !RESOURCE_ID.test(input.resourceId)) {
    throw new Error("Choose a valid EC2 instance, EBS volume or Elastic IP in a configured account and region.");
  }
  return { ...scope, accountId: input.accountId, resourceId: input.resourceId };
}

export function validTeamName(value) {
  const name = typeof value === "string" ? value.trim().normalize("NFC").replace(/ +/g, " ") : "";
  return /^[\p{L}\p{N}][\p{L}\p{N} +\-=._:/@]{0,119}$/u.test(name) ? name : "";
}

export function teamName(value) {
  const name = validTeamName(value);
  if (!name) throw new Error("Use a team name starting with a letter or number and up to 120 AWS tag characters.");
  return name;
}

/** Optional shortcuts for shared mailboxes. These never grant dashboard permissions. */
export function parseTeamOwners(value, domains = []) {
  if (!value?.trim()) return [];
  let teams;
  try { teams = JSON.parse(value); }
  catch { throw new Error("EC2_TEAM_OWNERS must be a JSON object mapping team names to email addresses."); }
  if (!teams || typeof teams !== "object" || Array.isArray(teams)) throw new Error("EC2_TEAM_OWNERS must be a JSON object.");
  const seen = new Set();
  return Object.entries(teams).map(([name, address]) => {
    const team = teamName(name);
    const ownerEmail = normalizeOwnerEmail(address, domains);
    if (!ownerEmail || ownerEmail.includes("%") || seen.has(team.toLowerCase())) throw new Error("EC2_TEAM_OWNERS requires unique teams and allowed, tag-safe email addresses.");
    seen.add(team.toLowerCase());
    return { team, ownerEmail };
  });
}

/** One bulk request: each item may change team, owner, owner email, lifecycle and (instances only) priority. */
export function parseEc2LabelBatch(input, configuration, { ownerEmailDomains = [], teamProfiles = [], teamClearProfiles = [] } = {}) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > EC2_LABEL_BATCH_LIMIT) {
    throw new Error("Apply between 1 and " + EC2_LABEL_BATCH_LIMIT + " label changes at a time.");
  }
  const seen = new Set();
  return input.items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid label change.");
    const target = resolveEc2LabelTarget(item, configuration);
    const key = [target.accountId, target.region, target.resourceId].join(":");
    if (seen.has(key)) throw new Error("Each resource can appear once per request.");
    seen.add(key);
    const change = { target };
    if (Object.hasOwn(item, "team")) {
      if (!teamProfiles.includes(target.profile)) throw new Error("Team tag editing is unavailable in this account.");
      change.team = item.team === null && teamClearProfiles.includes(target.profile) ? null : teamName(item.team);
    }
    if (Object.hasOwn(item, "owner")) {
      if (item.owner !== null && (typeof item.owner !== "string" || !OWNER.test(item.owner.trim()))) throw new Error("Owners use up to 120 letters, numbers and common punctuation.");
      change.owner = item.owner === null ? null : item.owner.trim();
    }
    if (Object.hasOwn(item, "ownerEmail")) {
      const email = item.ownerEmail === null || item.ownerEmail === "" ? null : normalizeOwnerEmail(item.ownerEmail, ownerEmailDomains);
      if (item.ownerEmail !== null && item.ownerEmail !== "" && !email) {
        throw new Error(ownerEmailDomains.length ? "Owner emails must be valid addresses at " + ownerEmailDomains.join(" or ") + "." : "Owner emails must be valid email addresses.");
      }
      change.ownerEmail = email;
      if (change.team && (!email || email.includes("%"))) throw new Error("Choose an owner email that can be stored as an AWS tag.");
    }
    if (Object.hasOwn(item, "lifecycle")) {
      if (item.lifecycle !== null && (typeof item.lifecycle !== "string" || !Object.hasOwn(EC2_LIFECYCLES, item.lifecycle))) throw new Error("Choose DELETE, Recheck in 6 months or Check with owner.");
      change.lifecycle = item.lifecycle;
    }
    if (Object.hasOwn(item, "priority")) {
      if (resourceKind(target.resourceId) !== "instance") throw new Error("Priority applies to EC2 instances only.");
      if (item.priority !== null && (typeof item.priority !== "string" || !Object.hasOwn(EC2_PRIORITIES, item.priority))) throw new Error("Choose a valid priority.");
      if (!(item.priorityRevision === null || (typeof item.priorityRevision === "string" && REVISION.test(item.priorityRevision)))) throw new Error("Reload the resource before changing its priority.");
      change.priority = item.priority;
      change.priorityRevision = item.priorityRevision;
    }
    if (!(item.revision === null || (typeof item.revision === "string" && REVISION.test(item.revision)))) throw new Error("Reload the resource before changing its labels.");
    change.revision = item.revision;
    if (!["team", "owner", "ownerEmail", "lifecycle", "priority"].some((field) => Object.hasOwn(change, field))) throw new Error("Each item needs at least one label change.");
    return change;
  });
}

export function recheckDate(now = Date.now()) {
  const date = new Date(now);
  date.setUTCMonth(date.getUTCMonth() + 6);
  return date.toISOString().slice(0, 10);
}

function labelKey(partition, target) {
  return [partition, target.accountId, target.region, target.resourceId ?? target.instanceId].join(":");
}

/** Owner and lifecycle labels with optimistic revisions, next to the existing priority labels. */
export function createEc2LabelStore(collection, partition, { now = Date.now } = {}) {
  const upsertField = (target, fields, subject, at) => collection.updateOne({ _id: labelKey(partition, target) }, {
    $set: fields,
    $setOnInsert: { owner: null, ownerEmail: null, lifecycle: null, reviewAt: null, revision: randomUUID(), updatedBy: subject, updatedAt: at },
  }, { upsert: true });
  return {
    async list(rows) {
      const labels = new Map();
      for (let offset = 0; offset < rows.length; offset += 1000) {
        const ids = rows.slice(offset, offset + 1000).map((row) => labelKey(partition, row));
        for await (const label of collection.find({ _id: { $in: ids } }, { projection: { owner: 1, ownerEmail: 1, lifecycle: 1, reviewAt: 1, revision: 1, updatedAt: 1, keptOnline: 1, ownerReply: 1, notice: 1 } })) {
          labels.set(label._id, { owner: label.owner ?? null, ownerEmail: label.ownerEmail ?? null, lifecycle: label.lifecycle ?? null, reviewAt: label.reviewAt ?? null, revision: label.revision, updatedAt: label.updatedAt instanceof Date ? label.updatedAt.toISOString() : null,
            ownerReply: label.ownerReply ?? (label.keptOnline ? { decision: "keep", ...label.keptOnline } : null), notice: label.notice ?? null });
        }
      }
      return rows.map((row) => ({ ...row, workloadLabels: labels.get(labelKey(partition, row)) ?? null }));
    },

    /** Fields left undefined keep their stored value; a recheck label always restarts its six-month clock. */
    async save({ target, owner, ownerEmail, lifecycle, revision, subject }) {
      const _id = labelKey(partition, target);
      const changes = { revision: randomUUID(), updatedBy: subject, updatedAt: new Date(now()) };
      if (owner !== undefined) changes.owner = owner;
      if (ownerEmail !== undefined) changes.ownerEmail = ownerEmail;
      if (lifecycle !== undefined) {
        changes.lifecycle = lifecycle;
        changes.reviewAt = lifecycle === "recheck-6m" ? recheckDate(now()) : null;
      }
      let stored;
      if (revision === null) {
        stored = { _id, owner: null, ownerEmail: null, lifecycle: null, reviewAt: null, ...changes };
        try { await collection.insertOne(stored); }
        catch (error) {
          if (error?.code === 11000) throw new StaleLabelError();
          throw error;
        }
      } else {
        stored = await collection.findOneAndUpdate({ _id, revision }, { $set: changes }, { returnDocument: "after" });
        if (stored && Object.hasOwn(stored, "value") && Object.hasOwn(stored, "ok")) stored = stored.value;
        if (!stored) throw new StaleLabelError();
      }
      return { owner: stored.owner ?? null, ownerEmail: stored.ownerEmail ?? null, lifecycle: stored.lifecycle ?? null, reviewAt: stored.reviewAt ?? null, revision: stored.revision, updatedAt: changes.updatedAt.toISOString() };
    },

    /** Records an owner's answer (OK to stop, or keep online) and who gave it. Other labels and their revision are left as they are. */
    async recordReply({ target, decision, by, reason, subject }) {
      const at = new Date(now());
      const ownerReply = { decision, by, reason: reason || null, at: at.toISOString() };
      await upsertField(target, { ownerReply }, subject, at);
      return ownerReply;
    },

    /** Records that the owner was sent a Webex notice, and by whom. */
    async recordNotice({ target, by, subject }) {
      const at = new Date(now());
      const notice = { by, at: at.toISOString() };
      await upsertField(target, { notice }, subject, at);
      return notice;
    },
  };
}

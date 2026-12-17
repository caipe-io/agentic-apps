import { randomUUID } from "node:crypto";
import { resolveEc2Scope } from "./inventory.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";

/** Dashboard lifecycle labels. Values are stored as keys; AWS tags are never written. */
export const EC2_LIFECYCLES = {
  delete: "DELETE",
  "recheck-6m": "Recheck in 6 months",
  "check-owner": "Check with owner",
};

const RESOURCE_ID = /^(?:i-[a-f0-9]{8}(?:[a-f0-9]{9})?|vol-[a-f0-9]{8}(?:[a-f0-9]{9})?|eipalloc-[a-f0-9]{8}(?:[a-f0-9]{9})?)$/;
const REVISION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER = /^[\p{L}\p{N}][\p{L}\p{N} .,@&()'/_+-]{0,119}$/u;
const EMAIL = /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9_%+-])?@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const EC2_LABEL_BATCH_LIMIT = 50;

/** Comma-separated email domains (for example "cisco.com") that owner emails must use. Empty allows any domain. */
export function parseOwnerEmailDomains(value) {
  const domains = String(value || "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  for (const domain of domains) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) throw new Error("EC2_OWNER_EMAIL_DOMAINS has an invalid domain: " + domain);
  }
  return [...new Set(domains)];
}

/** A normalized owner email, or null when the value is not an acceptable address. */
export function normalizeOwnerEmail(value, domains = []) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email) || email.includes("..")) return null;
  if (domains.length && !domains.includes(email.slice(email.indexOf("@") + 1))) return null;
  return email;
}

/**
 * The owner email the dashboard shows for a resource: a saved owner email first, otherwise an
 * owner label, or (with no owner label) an owner tag, that is itself an allowed address.
 */
export function resourceOwnerEmail(labels, tags, ownerTagKeys, domains = []) {
  if (labels?.ownerEmail) return normalizeOwnerEmail(labels.ownerEmail, domains);
  const keys = (ownerTagKeys || []).map((key) => key.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const tagOwner = (tags || []).find((tag) => keys.includes(String(tag.key).toLowerCase().replace(/[^a-z0-9]/g, "")) && String(tag.value).trim())?.value;
  return normalizeOwnerEmail(labels?.owner || tagOwner || null, domains);
}

export const EC2_KEEP_ONLINE_LIMIT = 25;

/** An owner's request to keep Non-essential instances running: instance targets and an optional reason. */
export function parseKeepOnline(input, configuration) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > EC2_KEEP_ONLINE_LIMIT) {
    throw new Error("Keep between 1 and " + EC2_KEEP_ONLINE_LIMIT + " instances online at a time.");
  }
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== "string") throw new Error("The reason must be text.");
  const reason = String(input.reason || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (reason.length > 200) throw new Error("Keep the reason under 200 characters.");
  const seen = new Set();
  const targets = input.items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid instance.");
    const target = resolveEc2LabelTarget(item, configuration);
    if (resourceKind(target.resourceId) !== "instance") throw new Error("Only EC2 instances can be kept online.");
    const key = [target.accountId, target.region, target.resourceId].join(":");
    if (seen.has(key)) throw new Error("Each instance can appear once per request.");
    seen.add(key);
    return target;
  });
  return { targets, reason: reason || null };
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

/** One bulk request: each item may change owner, owner email, lifecycle and (instances only) priority. */
export function parseEc2LabelBatch(input, configuration, { ownerEmailDomains = [] } = {}) {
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
    if (!["owner", "ownerEmail", "lifecycle", "priority"].some((field) => Object.hasOwn(change, field))) throw new Error("Each item needs at least one label change.");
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
  return {
    async list(rows) {
      const labels = new Map();
      for (let offset = 0; offset < rows.length; offset += 1000) {
        const ids = rows.slice(offset, offset + 1000).map((row) => labelKey(partition, row));
        for await (const label of collection.find({ _id: { $in: ids } }, { projection: { owner: 1, ownerEmail: 1, lifecycle: 1, reviewAt: 1, revision: 1, updatedAt: 1, keptOnline: 1 } })) {
          labels.set(label._id, { owner: label.owner ?? null, ownerEmail: label.ownerEmail ?? null, lifecycle: label.lifecycle ?? null, reviewAt: label.reviewAt ?? null, revision: label.revision, updatedAt: label.updatedAt instanceof Date ? label.updatedAt.toISOString() : null, keptOnline: label.keptOnline ?? null });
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

    /** Records who kept an instance online and why. Other labels and their revision are left as they are. */
    async keepOnline({ target, by, reason, subject }) {
      const _id = labelKey(partition, target);
      const at = new Date(now());
      const keptOnline = { by, reason: reason || null, at: at.toISOString() };
      await collection.updateOne({ _id }, {
        $set: { keptOnline },
        $setOnInsert: { owner: null, ownerEmail: null, lifecycle: null, reviewAt: null, revision: randomUUID(), updatedBy: subject, updatedAt: at },
      }, { upsert: true });
      return keptOnline;
    },
  };
}

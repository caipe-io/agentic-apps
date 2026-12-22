import { createHash } from "node:crypto";
import { CreateTagsCommand, DeleteTagsCommand, DescribeTagsCommand, EC2Client } from "@aws-sdk/client-ec2";
import { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile } from "@aws-sdk/credential-providers";
import { createAwsScopeCredentials } from "../../_lib/aws-scope-credentials.mjs";
import { EC2_LIFECYCLES, resourceKind, StaleLabelError } from "./labels.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";
import { StalePriorityError } from "./priority-store.mjs";

/**
 * Labels kept as AWS tags on the resources themselves. Every deployment that scans the same
 * accounts reads the same labels, so there is no label database to keep in step.
 */
export const EC2_LABEL_TAG_DEFAULTS = {
  priority: "Priority",
  ownerEmail: "OwnerEmail",
  lifecycle: "Lifecycle",
  reviewAt: "ReviewAt",
  reply: "ShutdownReply",
  replyReason: "ShutdownReplyReason",
  notice: "ShutdownNotice",
};

const TAG_KEY = /^(?!aws:)[\p{L}\p{N} +\-=._:/@]{1,128}$/u;

/**
 * EC2_LABEL_STORE=tags reads labels from AWS tags. EC2_LABEL_TAG_ROLE_NAME (a tag-only role in each
 * account) turns on writes; EC2_LABEL_TAG_BASE_ROLE_ARN optionally names a web-identity role that only
 * this dashboard's service account can assume, used as the base session for those writes.
 * EC2_LABEL_TAG_KEYS overrides tag keys ("priority=Priority,ownerEmail=OwnerEmail").
 */
export function ec2LabelTagConfiguration(env, configuration) {
  const enabled = String(env.EC2_LABEL_STORE || "").trim() === "tags";
  const keys = { ...EC2_LABEL_TAG_DEFAULTS };
  for (const pair of String(env.EC2_LABEL_TAG_KEYS || "").split(",").map((value) => value.trim()).filter(Boolean)) {
    const [field, ...rest] = pair.split("=");
    const key = rest.join("=").trim();
    if (!Object.hasOwn(EC2_LABEL_TAG_DEFAULTS, field.trim()) || !TAG_KEY.test(key)) throw new Error("EC2_LABEL_TAG_KEYS has an invalid entry: " + pair);
    keys[field.trim()] = key;
  }
  if (new Set(Object.values(keys)).size !== Object.keys(keys).length) throw new Error("EC2_LABEL_TAG_KEYS must use a different tag key for each label.");
  const ownerKey = (configuration.ownerTagKeys || [])[0] || "Owner";
  const roleName = String(env.EC2_LABEL_TAG_ROLE_NAME || "").trim();
  const baseRoleArn = String(env.EC2_LABEL_TAG_BASE_ROLE_ARN || "").trim();
  if (roleName && (!/^[\w+=,.@-]{1,64}$/.test(roleName) || roleName === configuration.crossAccountRoleName)) throw new Error("EC2_LABEL_TAG_ROLE_NAME must name a dedicated tag-only role.");
  if (baseRoleArn && !/^arn:aws[\w-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,128}$/.test(baseRoleArn)) throw new Error("EC2_LABEL_TAG_BASE_ROLE_ARN must be an IAM role ARN.");
  const refreshSeconds = Number(env.EC2_LABEL_TAG_REFRESH_SECONDS || 300);
  if (!Number.isFinite(refreshSeconds) || refreshSeconds < 60 || refreshSeconds > 86_400) throw new Error("EC2_LABEL_TAG_REFRESH_SECONDS must be between 60 and 86400.");
  // Accounts (profiles or 12-digit IDs) where the tag-only role exists; empty means every account.
  const accountEntries = String(env.EC2_LABEL_TAG_ACCOUNTS || "").split(",").map((value) => value.trim()).filter(Boolean);
  const known = new Set((configuration.accounts || []).flatMap((account) => [account.profile, account.accountId].filter(Boolean)));
  for (const entry of accountEntries) if (!known.has(entry)) throw new Error("EC2_LABEL_TAG_ACCOUNTS names an unknown account: " + entry);
  const accounts = accountEntries.length ? new Set(accountEntries) : null;
  const teamProfiles = [...new Set(String(env.EC2_TEAM_TAG_ACCOUNTS || "").split(",").map((name) => name.trim()).filter(Boolean))];
  if (teamProfiles.length) {
    if (!enabled || teamProfiles.some((profile) => !configuration.accounts?.some((account) =>
      account.profile === profile && labelAccountWritable({ accounts }, account)))) {
      throw new Error("EC2_TEAM_TAG_ACCOUNTS requires writable profiles with EC2_LABEL_STORE=tags.");
    }
    if ([ownerKey, ...Object.values(keys)].some((key) => key.toLowerCase() === "team")) throw new Error("Team must be separate from other label keys.");
    keys.team = "Team";
  }
  const teamClearProfiles = [...new Set(String(env.EC2_TEAM_CLEAR_ACCOUNTS || "").split(",").map((name) => name.trim()).filter(Boolean))];
  if (teamClearProfiles.some((profile) => !teamProfiles.includes(profile))) {
    throw new Error("EC2_TEAM_CLEAR_ACCOUNTS must be a subset of EC2_TEAM_TAG_ACCOUNTS.");
  }
  return { enabled, keys, ownerKey, roleName, baseRoleArn, accounts, teamProfiles, teamClearProfiles, refreshMs: refreshSeconds * 1000 };
}

/** Whether labels can be written in the target's account (always true without EC2_LABEL_TAG_ACCOUNTS). */
export function labelAccountWritable(settings, target) {
  return !settings?.accounts || settings.accounts.has(target.profile) || settings.accounts.has(target.accountId);
}

/** A user-facing reason for a failed label write, without AWS detail. */
export function labelWriteError(error) {
  if (error?.name === "UnauthorizedOperation") return "AWS denied a tag operation. Refresh to check which labels were saved, then ask an admin to check tag permissions.";
  return ["AccessDenied", "AccessDeniedException"].includes(error?.name)
    ? "AWS did not allow a label write in this account. Ask an admin to add the account's label role."
    : "Could not save these labels. Try again.";
}

/** Every tag key the store reads or writes, owner included. */
export function labelTagKeys(settings, target) {
  const keys = [...new Set([...Object.values(settings.keys), settings.ownerKey])];
  return target && !settings.teamProfiles?.includes(target.profile) ? keys.filter((key) => key !== settings.keys.team) : keys;
}

/** Letters, numbers, spaces and + - = . _ : / @ only, at most 256 characters: safe for every AWS tag value. */
export function tagValue(value) {
  return String(value ?? "").normalize("NFC").replace(/[^\p{L}\p{N} +\-=._:/@]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 256);
}

const normalize = (value) => String(value || "").trim().toLowerCase().replace(/[ _-]+/g, "");
const PRIORITY_BY_TAG = Object.fromEntries(Object.entries(EC2_PRIORITIES).map(([key, label]) => [normalize(label), key]));

function tagMap(tags) {
  const map = new Map();
  for (const tag of tags || []) map.set(String(tag.key), String(tag.value ?? ""));
  return map;
}

/** A UUID-shaped revision of the given tag values, so stale saves are caught like database revisions. */
export function tagRevision(tags, keys) {
  const map = tagMap(tags);
  const text = keys.map((key) => key + "=" + (map.has(key) ? map.get(key) : "\u0000")).join("\n");
  const hex = createHash("sha256").update(text).digest("hex");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20, 32);
}

const LABEL_FIELDS = ["ownerEmail", "lifecycle", "reviewAt", "reply", "replyReason", "notice"];

/** The dashboard labels found in a resource's tags. */
export function labelsFromTags(tags, keys) {
  const map = tagMap(tags);
  const get = (field) => (map.get(keys[field]) || "").trim() || null;
  const priority = PRIORITY_BY_TAG[normalize(get("priority"))] || null;
  const lifecycleValue = get("lifecycle");
  const lifecycle = lifecycleValue && Object.hasOwn(EC2_LIFECYCLES, lifecycleValue.toLowerCase()) ? lifecycleValue.toLowerCase() : null;
  const reviewAt = /^\d{4}-\d{2}-\d{2}$/.test(get("reviewAt") || "") ? get("reviewAt") : null;
  const replyMatch = (get("reply") || "").match(/^(stop|keep) (\S+) (\d{4}-\d{2}-\d{2}T[\d:.]+Z)$/);
  const ownerReply = replyMatch ? { decision: replyMatch[1], by: replyMatch[2], at: replyMatch[3], reason: get("replyReason") } : null;
  const noticeMatch = (get("notice") || "").match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)(?: (\S+))?$/);
  const notice = noticeMatch ? { at: noticeMatch[1], by: noticeMatch[2] || null } : null;
  const ownerEmail = get("ownerEmail") ? get("ownerEmail").toLowerCase() : null;
  const present = LABEL_FIELDS.some((field) => map.has(keys[field])) || (keys.team && map.has(keys.team));
  return { priority, labels: present ? { owner: null, ownerEmail, lifecycle, reviewAt, ownerReply, notice } : null };
}

/** Tag writes for label fields; null removes a tag, undefined leaves it. */
export function labelTagChanges(fields, keys, ownerKey) {
  const set = []; const remove = [];
  const put = (key, value) => { if (value === undefined) return; const clean = value === null ? "" : tagValue(value); if (clean) set.push({ Key: key, Value: clean }); else remove.push(key); };
  if (Object.hasOwn(fields, "priority")) put(keys.priority, fields.priority === null ? null : EC2_PRIORITIES[fields.priority]);
  if (Object.hasOwn(fields, "owner")) put(ownerKey, fields.owner);
  if (Object.hasOwn(fields, "ownerEmail")) put(keys.ownerEmail, fields.ownerEmail);
  if (fields.team !== undefined) put(keys.team, fields.team);
  if (Object.hasOwn(fields, "lifecycle")) put(keys.lifecycle, fields.lifecycle);
  if (Object.hasOwn(fields, "reviewAt")) put(keys.reviewAt, fields.reviewAt);
  if (Object.hasOwn(fields, "reply")) put(keys.reply, fields.reply);
  if (Object.hasOwn(fields, "replyReason")) put(keys.replyReason, fields.replyReason);
  if (Object.hasOwn(fields, "notice")) put(keys.notice, fields.notice);
  return { set, remove };
}

function applyChanges(tags, { set, remove }) {
  const drop = new Set([...remove, ...set.map((tag) => tag.Key)]);
  return [...(tags || []).filter((tag) => !drop.has(tag.key)), ...set.map((tag) => ({ key: tag.Key, value: tag.Value }))];
}

function recheckDate(nowMs) {
  const date = new Date(nowMs);
  date.setUTCMonth(date.getUTCMonth() + 6);
  return date.toISOString().slice(0, 10);
}

/**
 * Priority and label stores backed by AWS tags, with the same methods as the database stores.
 * Reads come from the scanned rows; each save re-reads the live tags, checks the revision, writes,
 * and updates the scan so the page shows the change at once.
 */
export function createEc2TagLabelStores({ keys, ownerKey, teamProfiles = [], writer, fleet, now = Date.now }) {
  // Owner replies and notices do not change the revision, like the database store, so a notice
  // sent meanwhile does not make an open label edit stale.
  const labelKeys = ["ownerEmail", "lifecycle", "reviewAt"].map((field) => keys[field]);
  if (keys.team) labelKeys.push(keys.team);
  const priorityKeys = [keys.priority];
  const id = (target) => target.resourceId ?? target.instanceId;
  async function write(target, fields, check) {
    if (!writer) throw new Error("Label writes are not set up in this environment.");
    const resource = { ...target, resourceId: id(target) };
    const live = await writer.readTags(resource);
    check?.(live);
    const changes = labelTagChanges(fields, keys, ownerKey);
    // A lifecycle edit may clear an optional review date. Avoid a second AWS operation
    // for absent keys, which can fail authorization even after CreateTags succeeds.
    const existing = tagMap(live);
    changes.remove = changes.remove.filter((key) => existing.has(key));
    if (changes.set.length || changes.remove.length) await writer.write(resource, changes);
    const tags = applyChanges(live, changes);
    fleet?.applyTags?.(resource, tags);
    return tags;
  }
  const priorities = {
    async list(rows) {
      return rows.map((row) => {
        const { priority } = labelsFromTags(row.tags, keys);
        return { ...row, workloadPriority: priority ? { value: priority, revision: tagRevision(row.tags, priorityKeys) } : null };
      });
    },
    async save({ target, priority, revision }) {
      const tags = await write(target, { priority }, (live) => {
        const current = labelsFromTags(live, keys).priority;
        if (revision === null ? current !== null : revision !== tagRevision(live, priorityKeys)) throw new StalePriorityError();
      });
      return priority === null ? null : { value: priority, revision: tagRevision(tags, priorityKeys) };
    },
  };
  const labels = {
    async list(rows) {
      return rows.map((row) => {
        const { labels: found } = labelsFromTags(row.tags, keys);
        return { ...row, workloadLabels: found ? { ...found, revision: tagRevision(row.tags, labelKeys), updatedAt: null } : null };
      });
    },
    async save({ target, owner, ownerEmail, team, lifecycle, revision }) {
      if (team !== undefined && (!keys.team || !teamProfiles.includes(target.profile))) throw new Error("Team writes are disabled in this account.");
      const fields = { owner, ownerEmail, team };
      if (lifecycle !== undefined) { fields.lifecycle = lifecycle; fields.reviewAt = lifecycle === "recheck-6m" ? recheckDate(now()) : null; }
      const tags = await write(target, fields, (live) => {
        if (team !== undefined && live.some(({ key }) => key.trim().toLowerCase() === "team" && key !== keys.team)) throw new StaleLabelError();
        if (revision === null ? live.some(({ key }) => labelKeys.includes(key)) : revision !== tagRevision(live, labelKeys)) throw new StaleLabelError();
      });
      const saved = labelsFromTags(tags, keys).labels || {};
      const ownerTag = tags.find((tag) => tag.key === ownerKey)?.value || null;
      return { owner: owner === undefined ? null : ownerTag, ownerEmail: saved.ownerEmail ?? null, lifecycle: saved.lifecycle ?? null, reviewAt: saved.reviewAt ?? null, revision: tagRevision(tags, labelKeys), updatedAt: new Date(now()).toISOString() };
    },
    async recordReply({ target, decision, by, reason }) {
      const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      const who = tagValue(by).replace(/ /g, "") || "unknown";
      await write(target, { reply: decision + " " + who + " " + at, replyReason: reason || null });
      return { decision, by: who, reason: reason ? tagValue(reason) : null, at };
    },
    async recordNotice({ target, by }) {
      const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      const who = tagValue(by).replace(/ /g, "");
      await write(target, { notice: at + (who ? " " + who : "") });
      return { by: who || null, at };
    },
  };
  return { priorities, labels };
}

/** The AWS resource ARN a tag write is scoped to. */
export function labelResourceArn(partition, target) {
  const kind = resourceKind(target.resourceId);
  const type = kind === "instance" ? "instance" : kind === "volume" ? "volume" : "elastic-ip";
  return "arn:" + partition + ":ec2:" + target.region + ":" + target.accountId + ":" + type + "/" + target.resourceId;
}

/** A session policy for one resource: read its tags, and create or delete only the label tag keys. */
export function labelTagSessionPolicy(partition, target, tagKeys) {
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: ["ec2:DescribeTags"], Resource: "*" },
    { Effect: "Allow", Action: ["ec2:CreateTags", "ec2:DeleteTags"], Resource: labelResourceArn(partition, target), Condition: { "ForAllValues:StringEquals": { "aws:TagKeys": tagKeys } } },
  ] };
}

/** Reads and writes label tags through the tag-only role, one resource per session. */
export function createEc2TagWriter(configuration, settings, {
  clientFor = (target) => {
    const env = settings.baseRoleArn ? { ...process.env, AWS_ROLE_ARN: settings.baseRoleArn } : process.env;
    const credentials = createAwsScopeCredentials(
      { ...configuration, crossAccountRoleName: settings.roleName },
      { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile },
      { sessionName: "ec2-labels", region: target.region, env, sessionPolicy: labelTagSessionPolicy(configuration.partition, target, labelTagKeys(settings, target)) },
    )(target);
    return new EC2Client({ region: target.region, credentials, maxAttempts: 2 });
  },
  audit = (event) => console.info("[ec2-label-tags]", JSON.stringify(event)),
} = {}) {
  return {
    async readTags(target) {
      const client = clientFor(target);
      const tags = []; let token; let pages = 0;
      do {
        const page = await client.send(new DescribeTagsCommand({ Filters: [{ Name: "resource-id", Values: [target.resourceId] }], ...(token ? { NextToken: token } : {}) }));
        for (const tag of page.Tags || []) tags.push({ key: String(tag.Key || ""), value: String(tag.Value ?? "") });
        token = page.NextToken; pages += 1;
      } while (token && pages < 5);
      return tags;
    },
    async write(target, { set, remove }) {
      const client = clientFor(target);
      if (set.length) await client.send(new CreateTagsCommand({ Resources: [target.resourceId], Tags: set }));
      if (remove.length) await client.send(new DeleteTagsCommand({ Resources: [target.resourceId], Tags: remove.map((Key) => ({ Key })) }));
      audit({ accountId: target.accountId, region: target.region, resourceId: target.resourceId, set: set.map((tag) => tag.Key), removed: remove });
    },
  };
}

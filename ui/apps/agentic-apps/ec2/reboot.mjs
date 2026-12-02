import { createHash, randomUUID } from "node:crypto";
import { EC2Client, DescribeInstancesCommand, RebootInstancesCommand } from "@aws-sdk/client-ec2";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile } from "@aws-sdk/credential-providers";
import { createAwsScopeCredentials } from "../../_lib/aws-scope-credentials.mjs";
import { matchesEc2RebootOwnership } from "./reboot-ownership.mjs";

export const EC2_REBOOT_SCOPE = "ec2:reboot";
const instancePattern = /^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/;
const closeClients = (clients) => { clients?.ec2.destroy?.(); clients?.sts.destroy?.(); };

export function ec2RebootConfiguration(env, configuration) {
  const split = (value) => [...new Set(String(value || "").split(",").map((s) => s.trim()).filter(Boolean))];
  const enabled = env.EC2_REBOOT_ENABLED === "true";
  const profiles = split(env.EC2_REBOOT_PROFILES);
  const roleName = env.EC2_REBOOT_ROLE_NAME || "";
  const emailTagKeys = split(env.EC2_REBOOT_OWNER_EMAIL_TAG_KEYS ?? "OwnerEmail");
  const userIdTagKeys = split(env.EC2_REBOOT_OWNER_USER_ID_TAG_KEYS);
  const userIdClaim = env.EC2_REBOOT_USER_ID_CLAIM || "";
  const userIdEmailDomain = (env.EC2_REBOOT_USER_ID_EMAIL_DOMAIN || "").toLowerCase();
  const keys = [...new Set([...emailTagKeys, ...userIdTagKeys])];
  if (enabled && (!profiles.length || profiles.some((profile) => !configuration.accounts.some((a) => a.profile === profile && /^\d{12}$/.test(a.accountId))) || !/^[\w+=,.@-]{1,64}$/.test(roleName) || !keys.length || keys.length > 8 || keys.some((key) => !/^[\w.-]{1,128}$/.test(key)))) {
    throw new Error("Reboot requires configured account profiles, a dedicated role name, and up to eight distinct exact ownership tag keys.");
  }
  if (enabled && ((userIdClaim && !/^[a-zA-Z][\w-]{0,63}$/.test(userIdClaim)) || (userIdEmailDomain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(userIdEmailDomain)) || (userIdClaim && userIdEmailDomain) || (userIdTagKeys.length && !userIdClaim && !userIdEmailDomain))) throw new Error("User-ID tags require one trusted signed claim or an explicit canonical email domain mapping.");
  if (enabled && roleName === configuration.crossAccountRoleName) throw new Error("Use a separate reboot role; keep inventory credentials read-only.");
  return { enabled, profiles, roleName, emailTagKeys, userIdTagKeys, userIdClaim, userIdEmailDomain };
}

/** Never accept identity, ownership, role ARNs or account IDs from request bodies. */
export function ec2RebootCaller(identity, settings) {
  const email = typeof identity?.email === "string" ? identity.email.toLowerCase() : "";
  if (!settings.enabled || !identity?.subject || !/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 254) return null;
  const [localPart, domain] = email.split("@");
  const value = settings.userIdClaim
    ? (Object.hasOwn(identity.raw || {}, settings.userIdClaim) ? identity.raw[settings.userIdClaim] : null)
    : settings.userIdEmailDomain && domain === settings.userIdEmailDomain ? localPart : null;
  const userId = typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) ? value : null;
  return { subject: identity.subject, email, userId };
}

export function ec2RebootOwnershipTags(caller, settings) {
  return [...new Set([...settings.emailTagKeys, ...settings.userIdTagKeys])].map((key) => ({ key, values: [
    ...(settings.emailTagKeys.includes(key) ? [caller.email] : []),
    ...(settings.userIdTagKeys.includes(key) && caller.userId ? [caller.userId] : []),
  ] }));
}

export function ec2RebootSessionPolicy(scope, caller, settings, partition) {
  const tags = ec2RebootOwnershipTags(caller, settings);
  const absent = Object.fromEntries(tags.filter((tag) => !tag.values.length).map((tag) => [`ec2:ResourceTag/${tag.key}`, "true"]));
  const consistent = Object.fromEntries(tags.filter((tag) => tag.values.length).map((tag) => [`ec2:ResourceTag/${tag.key}`, tag.values]));
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: ["sts:GetCallerIdentity", "ec2:DescribeInstances"], Resource: "*" },
    { Effect: "Allow", Action: "ec2:RebootInstances", Resource: `arn:${partition}:ec2:${scope.region}:${scope.accountId}:instance/${scope.instanceId}`, Condition: {
      StringEqualsIfExists: consistent,
      ...(Object.keys(absent).length ? { Null: absent } : {}),
    } },
    { Effect: "Deny", Action: "ec2:RebootInstances", Resource: `arn:${partition}:ec2:${scope.region}:${scope.accountId}:instance/${scope.instanceId}`, Condition: { Null: Object.fromEntries(tags.map((tag) => [`ec2:ResourceTag/${tag.key}`, "true"])) } },
  ] };
}

/** A new provider per operation keeps tagged credentials out of the shared inventory cache. */
export function createEc2RebootClients(configuration, settings, scope, caller) {
  const sessionPolicy = ec2RebootSessionPolicy(scope, caller, settings, configuration.partition);
  if (JSON.stringify(sessionPolicy).length > 2048) throw new Error("Ownership configuration exceeds the STS session-policy size limit; use fewer or shorter tag keys.");
  const credentials = createAwsScopeCredentials({ ...configuration, crossAccountRoleName: settings.roleName }, { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile }, {
    sessionName: "ec2-reboot-" + createHash("sha256").update(caller.subject).digest("hex").slice(0, 32),
    region: scope.region,
    sessionTags: [{ Key: "OwnerEmail", Value: caller.email }, ...(caller.userId ? [{ Key: "OwnerUserId", Value: caller.userId }] : [])],
    sessionPolicy,
  })(scope);
  // Reboot is not idempotent: a lost response must never cause an SDK retry.
  const options = { region: scope.region, credentials, maxAttempts: 1 };
  return { ec2: new EC2Client(options), sts: new STSClient(options) };
}

export function createEc2RebootRequests({ configuration, settings, inventory, clientsForCaller = (scope, caller) => createEc2RebootClients(configuration, settings, scope, caller), now = Date.now, audit = (event) => console.info("[ec2-reboot]", JSON.stringify(event)) }) {
  const approvals = new Map();
  function authorize(identity) {
    const caller = ec2RebootCaller(identity, settings);
    if (!caller || !identity.scopes?.includes(EC2_REBOOT_SCOPE)) throw new Error("You do not have permission to reboot an instance.");
    return caller;
  }
  function target(input) {
    const account = configuration.accounts.find((a) => a.profile === input?.profile && /^\d{12}$/.test(a.accountId));
    if (!account || !settings.profiles.includes(account.profile) || !configuration.regions.includes(input?.region) || !instancePattern.test(input?.instanceId || "")) throw new Error("Choose one instance in an account and region enabled for reboot.");
    return { profile: account.profile, accountId: account.accountId, region: input.region, instanceId: input.instanceId };
  }
  async function readOwnedTarget(scope, caller) {
    const clients = clientsForCaller(scope, caller);
    try {
      const options = { abortSignal: AbortSignal.timeout(20_000) };
      const identity = await clients.sts.send(new GetCallerIdentityCommand({}), options);
      if (identity.Account !== scope.accountId) throw new Error("AWS account identity does not match the configured scope.");
      const data = await clients.ec2.send(new DescribeInstancesCommand({ InstanceIds: [scope.instanceId] }), options);
      const matches = (data.Reservations || []).flatMap((r) => r.OwnerId === scope.accountId ? r.Instances || [] : []).filter((i) => i.InstanceId === scope.instanceId);
      if (matches.length !== 1) throw new Error("The live instance identity could not be verified.");
      const row = matches[0];
      if (!matchesEc2RebootOwnership((row.Tags || []).map((tag) => ({ key: tag.Key, value: tag.Value })), ec2RebootOwnershipTags(caller, settings))) throw new Error("Only the signed-in owner can reboot this instance; configured ownership tags must agree.");
      if (row.State?.Name !== "running") throw new Error("Only a running instance can be rebooted.");
      return { clients, row };
    } catch (error) { closeClients(clients); throw error; }
  }
  return {
    async prepare(input, identity) {
      const caller = authorize(identity);
      for (const [id, approval] of approvals) if (approval.expiresAt <= now()) approvals.delete(id);
      if (approvals.size >= 128) throw new Error("Too many pending confirmations. Try again shortly.");
      const scope = target(input);
      const { row, clients } = await readOwnedTarget(scope, caller);
      try {
        if (approvals.size >= 128) throw new Error("Too many pending confirmations. Try again shortly.");
        const requestId = randomUUID();
        const expiresAt = now() + 120_000;
        approvals.set(requestId, { scope, caller, expiresAt, consumed: false });
        return { requestId, expiresAt: new Date(expiresAt).toISOString(), target: { ...scope, name: row.Tags?.find((t) => t.Key === "Name")?.Value || "Unnamed instance", instanceType: row.InstanceType, state: row.State.Name } };
      } finally { closeClients(clients); }
    },
    async confirm(input, identity) {
      const caller = authorize(identity);
      const approval = approvals.get(input?.requestId);
      if (!approval || approval.consumed || approval.expiresAt <= now() || approval.caller.subject !== caller.subject || approval.caller.email !== caller.email || approval.caller.userId !== caller.userId) throw new Error("This confirmation expired or was already used. Review the instance again.");
      if (input.confirmation !== approval.scope.instanceId) throw new Error("Type the exact instance ID to confirm.");
      // Consume synchronously before awaits so simultaneous confirmations cannot dispatch twice.
      approval.consumed = true;
      const event = { requestId: input.requestId, ...approval.scope, ...caller };
      let dispatched = false;
      let clients;
      try {
        ({ clients } = await readOwnedTarget(approval.scope, caller));
        if (approval.expiresAt <= now()) throw new Error("This confirmation expired. Review the instance again.");
        audit({ ...event, outcome: "submitting" });
        dispatched = true;
        const result = await clients.ec2.send(new RebootInstancesCommand({ InstanceIds: [approval.scope.instanceId] }), { abortSignal: AbortSignal.timeout(20_000) });
        audit({ ...event, outcome: "accepted", awsRequestId: result.$metadata?.requestId || null });
        return { requestId: input.requestId, target: approval.scope, status: "accepted", awsRequestId: result.$metadata?.requestId || null, message: "AWS accepted the reboot request. This does not confirm operating system or application recovery." };
      } catch (error) {
        audit({ ...event, outcome: dispatched ? "unverified" : "denied", error: error?.name || "Error" });
        if (dispatched) throw new Error("The reboot outcome is unverified. Check the instance before requesting another reboot; the request will not be retried automatically.");
        throw error;
      } finally {
        closeClients(clients);
        inventory.invalidateScope(approval.scope);
      }
    },
  };
}

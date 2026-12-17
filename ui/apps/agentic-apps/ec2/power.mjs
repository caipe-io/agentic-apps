import { createHash, randomUUID } from "node:crypto";
import { EC2Client, CreateTagsCommand, DescribeInstancesCommand, StartInstancesCommand, StopInstancesCommand } from "@aws-sdk/client-ec2";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile } from "@aws-sdk/credential-providers";
import { createAwsScopeCredentials } from "../../_lib/aws-scope-credentials.mjs";
import { resolveEc2Target } from "./inventory.mjs";

import { EC2_POWER_SCOPE } from "./power-contract.mjs";
import { EC2_PRIORITIES } from "./priority.mjs";
export class Ec2PowerError extends Error {}

const ACTIONS = {
  stop: { from: "running", to: "stopped", iam: "ec2:StopInstances", command: StopInstancesCommand },
  resume: { from: "stopped", to: "running", iam: "ec2:StartInstances", command: StartInstancesCommand },
  tag: { iam: "ec2:CreateTags", command: CreateTagsCommand },
};

export function ec2PowerConfiguration(env, configuration) {
  const profiles = [...new Set((env.EC2_POWER_PROFILES || "").split(",").map((value) => value.trim()).filter(Boolean))];
  const enabled = env.EC2_POWER_ENABLED === "true";
  const roleName = env.EC2_POWER_ROLE_NAME || "";
  if (enabled && (!profiles.length || !profiles.every((profile) =>
    configuration.accounts.some((account) => account.profile === profile && account.accountId)) ||
    !/^[\w+=,.@-]{1,64}$/.test(roleName) || [configuration.crossAccountRoleName, env.EC2_REBOOT_ROLE_NAME].includes(roleName))) {
    throw new Error("EC2 power controls require explicit account profiles and a dedicated AWS role.");
  }
  const subjects = [...new Set((env.EC2_POWER_ALLOWED_SUBJECTS || "").split(",").map((value) => value.trim()).filter(Boolean))];
  return { enabled, profiles, roleName, subjects, tagging: env.EC2_PRIORITY_AWS_TAG_ENABLED === "true" };
}

/** Grid administrators, subjects named in EC2_POWER_ALLOWED_SUBJECTS, or members of the configured Grid teams, with the host-granted power scope. */
// The host signs ec2:power only on power requests, not on page loads. Pass
// { requireScope: false } to decide whether to show the controls; every power
// request still requires the signed scope.
export function canManageEc2Power(identity, settings, teamMember = false, { requireScope = true } = {}) {
  const allowed = identity?.raw?.is_admin === true || teamMember === true ||
    Boolean(identity?.subject && settings.subjects?.includes(identity.subject));
  return Boolean(settings.enabled && identity?.subject && allowed &&
    identity.scopes?.includes("ec2:read") && (!requireScope || identity.scopes.includes(EC2_POWER_SCOPE)));
}

export function ec2PowerSessionPolicy(scope, action, partition, priority) {
  if (!Object.hasOwn(ACTIONS, action)) throw new Error("Choose Stop or Resume.");
  const resource = `arn:${partition}:ec2:${scope.region}:${scope.accountId}:instance/${scope.instanceId}`;
  const allow = { Effect: "Allow", Action: ACTIONS[action].iam, Resource: resource };
  if (action === "tag") {
    if (typeof priority !== "string" || !Object.hasOwn(EC2_PRIORITIES, priority)) throw new Error("Choose a workload priority.");
    allow.Condition = {
      "ForAllValues:StringEquals": { "aws:TagKeys": ["Priority"] },
      StringEquals: { "aws:RequestTag/Priority": EC2_PRIORITIES[priority] },
    };
  }
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: ["sts:GetCallerIdentity", "ec2:DescribeInstances"], Resource: "*" },
    allow,
  ] };
}

function createPowerClients(configuration, settings, scope, action, subject, priority) {
  const sessionName = "ec2-power-" + createHash("sha256").update(subject).digest("hex").slice(0, 32);
  const credentials = createAwsScopeCredentials(
    { ...configuration, crossAccountRoleName: settings.roleName },
    { fromNodeProviderChain, fromTemporaryCredentials, fromTokenFile },
    { sessionName, region: scope.region, sessionPolicy: ec2PowerSessionPolicy(scope, action, configuration.partition, priority) },
  )(scope);
  const options = { region: scope.region, credentials, maxAttempts: 1 };
  return { ec2: new EC2Client(options), sts: new STSClient(options) };
}

export function createEc2PowerRequests({
  configuration, settings, inventory, now = Date.now,
  clientsFor = (scope, action, subject, priority) => createPowerClients(configuration, settings, scope, action, subject, priority),
  audit = (event) => console.info("[ec2-power]", JSON.stringify(event)),
}) {
  const approvals = new Map();
  const operations = new Map();
  function authorize(identity) {
    if (!canManageEc2Power(identity, settings, identity?.teamMember === true)) throw new Ec2PowerError("Instance power access is required.");
  }

  async function readTarget(clients, scope) {
    const options = { abortSignal: AbortSignal.timeout(20_000) };
    const identity = await clients.sts.send(new GetCallerIdentityCommand({}), options);
    if (identity.Account !== scope.accountId) throw new Ec2PowerError("The AWS account does not match the confirmed target.");
    const response = await clients.ec2.send(new DescribeInstancesCommand({ InstanceIds: [scope.instanceId] }), options);
    const rows = (response.Reservations || []).flatMap((reservation) =>
      reservation.OwnerId === scope.accountId ? reservation.Instances || [] : []);
    if (rows.length !== 1 || rows[0].InstanceId !== scope.instanceId) throw new Ec2PowerError("AWS could not verify the exact instance.");
    return rows[0];
  }

  const awsPriority = (row) => row.Tags?.find((tag) => tag.Key === "Priority")?.Value ?? null;
  function checkState(row, action) {
    if (action === "tag") {
      if (["terminated", "shutting-down"].includes(row.State?.Name)) throw new Ec2PowerError("The instance is being removed.");
      return;
    }
    if (row.RootDeviceType !== "ebs") throw new Ec2PowerError("Power controls require an EBS-backed instance.");
    if (row.State?.Name !== ACTIONS[action].from) throw new Ec2PowerError("The live instance state changed or does not support this action.");
  }

  function close(clients) {
    clients.ec2.destroy?.();
    clients.sts.destroy?.();
  }

  function targetOf(input) {
    let target;
    try { target = resolveEc2Target(input, configuration); }
    catch { throw new Ec2PowerError("Choose a valid instance in a configured account and region."); }
    if (!settings.profiles.includes(target.profile)) throw new Ec2PowerError("Power controls are unavailable for this AWS profile.");
    return target;
  }

  return {
    async prepare(input, identity) {
      authorize(identity);
      if (typeof input.action !== "string" || !Object.hasOwn(ACTIONS, input.action)) throw new Ec2PowerError("Choose Stop or Resume.");
      const scope = targetOf(input);
      const { action, priority } = input;
      if (action === "tag" && (!settings.tagging || typeof priority !== "string" || !Object.hasOwn(EC2_PRIORITIES, priority))) {
        throw new Ec2PowerError("AWS priority tagging is unavailable or the value is invalid.");
      }
      for (const [id, value] of approvals) if (value.expiresAt <= now()) approvals.delete(id);
      const clients = clientsFor(scope, action, identity.subject, priority);
      try {
        const row = await readTarget(clients, scope);
        checkState(row, action);
        if (approvals.size >= 128) throw new Ec2PowerError("Too many open confirmations. Try again shortly.");
        const requestId = randomUUID();
        const expiresAt = now() + 120_000;
        const previousPriority = action === "tag" ? awsPriority(row) : undefined;
        approvals.set(requestId, { scope, action, priority, previousPriority, subject: identity.subject, expiresAt });
        return { requestId, expiresAt: new Date(expiresAt).toISOString(), action, previousPriority,
          target: { ...scope, name: row.Tags?.find((tag) => tag.Key === "Name")?.Value || "Unnamed instance", state: row.State.Name } };
      } finally { close(clients); }
    },

    async confirm(input, identity) {
      authorize(identity);
      const approval = approvals.get(input.requestId);
      if (!approval || approval.expiresAt <= now() || approval.subject !== identity.subject) {
        throw new Ec2PowerError("This confirmation expired or was already used. Open the action again.");
      }
      const { scope, action, priority } = approval;
      if (input.confirmation !== scope.instanceId) throw new Ec2PowerError("Enter the exact instance ID to confirm.");
      const resource = [scope.accountId, scope.region, scope.instanceId].join(":");
      for (const [id, operation] of operations) if (operation.expiresAt <= now()) operations.delete(id);
      if (operations.has(resource)) throw new Ec2PowerError("A recent power request is still being verified. Check live status before trying again.");
      approvals.delete(input.requestId);
      operations.set(resource, { expiresAt: Infinity });
      const event = { requestId: input.requestId, subject: identity.subject, ...scope, action };
      let clients;
      let dispatched = false;
      try {
        clients = clientsFor(scope, action, identity.subject, priority);
        const row = await readTarget(clients, scope);
        checkState(row, action);
        if (action === "tag" && awsPriority(row) !== approval.previousPriority) {
          throw new Ec2PowerError("The AWS priority tag changed. Review the latest value.");
        }
        if (approval.expiresAt <= now()) throw new Ec2PowerError("This confirmation expired. Open the action again.");
        const Command = ACTIONS[action].command;
        dispatched = true;
        audit({ ...event, outcome: "submitting" });
        const parameters = action === "tag"
          ? { Resources: [scope.instanceId], Tags: [{ Key: "Priority", Value: EC2_PRIORITIES[priority] }] }
          : { InstanceIds: [scope.instanceId] };
        const result = await clients.ec2.send(new Command(parameters), {
          abortSignal: AbortSignal.timeout(20_000),
        });
        audit({ ...event, outcome: "accepted", awsRequestId: result.$metadata?.requestId || null });
        return { status: "accepted", targetState: ACTIONS[action].to };
      } catch (error) {
        audit({ ...event, outcome: dispatched ? "unverified" : "rejected", error: error?.name || "Error" });
        if (dispatched) return { status: "unverified", targetState: ACTIONS[action].to };
        throw error;
      } finally {
        if (clients) close(clients);
        if (dispatched) {
          operations.set(resource, { expiresAt: now() + 120_000, targetState: ACTIONS[action].to, targetTag: action === "tag" ? EC2_PRIORITIES[priority] : undefined });
          inventory.invalidateScope(scope);
        } else operations.delete(resource);
      }
    },

    async status(input, identity) {
      authorize(identity);
      const scope = targetOf(input);
      const data = await inventory.read(scope, { instanceId: scope.instanceId, refresh: true });
      const row = data.instances.find((item) => item.instanceId === scope.instanceId && item.accountId === scope.accountId);
      if (!row || data.accountId !== scope.accountId) throw new Ec2PowerError("AWS could not verify the current instance state.");
      const resource = [scope.accountId, scope.region, scope.instanceId].join(":");
      const operation = operations.get(resource);
      if (operation && (operation.targetState === row.state ||
          (operation.targetTag && row.tags.some((tag) => tag.key === "Priority" && tag.value === operation.targetTag)))) operations.delete(resource);
      return row;
    },
  };
}

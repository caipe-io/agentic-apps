import assert from "node:assert/strict";
import test from "node:test";
import { validateEc2Response } from "./inventory.mjs";
import { ec2LaunchWizardEvidence, matchesEc2LaunchWizard } from "./launch-wizard.mjs";
import { createAwsInventoryService } from "./sdk-inventory.mjs";

const configuration = { accounts: [{ profile: "primary", accountId: "111111111111" }], regions: ["us-east-1"], agentId: "example-agent", cacheTtlMs: 28_800_000 };
const target = { profile: "primary", accountId: "111111111111", region: "us-east-1", instanceId: "i-0123456789abcdef0" };

for (const background of [false, true]) test("an invalidated " + (background ? "background refresh" : "in-flight fleet read") + " cannot restore stale running state", { timeout: 5000 }, async () => {
  let releaseOld; const oldGate = new Promise((resolve) => releaseOld = resolve);
  let startedOld; const started = new Promise((resolve) => startedOld = resolve);
  let calls = 0;
  const clients = {
    sts: { send: async () => ({ Account: target.accountId }) },
    ec2: { send: async (command) => {
      if (command.constructor.name !== "DescribeInstancesCommand") return { InstanceTypes: [] };
      const call = ++calls;
      if (call === 2) { startedOld(); await oldGate; }
      return { Reservations: [{ OwnerId: target.accountId, Instances: [{ InstanceId: target.instanceId, InstanceType: "t3.small", State: { Name: call >= 3 ? "stopped" : "running" }, Tags: [] }] }] };
    } },
    ssm: { send: async () => ({ InstanceInformationList: [] }) },
    pricing: { send: async () => ({ PriceList: [] }) },
  };
  const service = createAwsInventoryService(configuration, { clientsForScope: () => clients });
  await service.read(target);
  const oldRead = background ? service.refreshAll() : service.read(target, { refresh: true }); await started;
  service.invalidateScope(target);
  assert.equal((await service.read(target)).instances[0].state, "stopped");
  releaseOld(); await oldRead;
  assert.equal((await service.read(target)).instances[0].state, "stopped");
});

test("inventory keeps Launch Wizard deployment tags and security group evidence distinct", async () => {
  const instances = [
    { Tags: [{ Key: "LaunchWizardResourceGroupID", Value: "example-resource-group" }] },
    { SecurityGroups: [{ GroupName: "launch-wizard-example" }], NetworkInterfaces: [
      { Groups: [{ GroupName: "launch-wizard-2" }] },
    ] },
    { Tags: [{ Key: "LaunchWizardResourceGroupID", Value: "another-resource-group" }],
      SecurityGroups: [{ GroupName: "launch-wizard-3" }] },
    { Tags: [{ Key: "Name", Value: "launch-wizard-4" }],
      SecurityGroups: [{ GroupName: "launch-wizard-4-backup" }] },
  ].map((instance, index) => ({
    InstanceId: "i-0123456789abcdef" + index, InstanceType: "t3.small", State: { Name: "running" }, ...instance,
  }));
  const clients = {
    sts: { send: async () => ({ Account: target.accountId }) },
    ec2: { send: async (command) => command.constructor.name === "DescribeInstancesCommand"
      ? { Reservations: [{ OwnerId: target.accountId, Instances: instances }] }
      : { InstanceTypes: [] } },
    ssm: { send: async () => ({ InstanceInformationList: [] }) },
    pricing: { send: async () => ({ PriceList: [] }) },
  };
  const service = createAwsInventoryService(configuration, { clientsForScope: () => clients });
  const snapshot = await service.read({ profile: target.profile, region: target.region });
  const rows = validateEc2Response(snapshot, { scope: target }).instances;
  const matches = (filter) => rows.map((row) => matchesEc2LaunchWizard(ec2LaunchWizardEvidence(row), filter));

  assert.deepEqual(matches("tag"), [true, false, true, false]);
  assert.deepEqual(matches("security-group"), [false, true, true, false]);
  assert.deepEqual(matches("any"), [true, true, true, false]);
  assert.deepEqual(ec2LaunchWizardEvidence(rows[1]), { resourceGroupId: null, consoleGroup: "launch-wizard-2" });

  delete rows[1].consoleWizardGroup;
  assert.doesNotThrow(() => validateEc2Response(snapshot, { scope: target }));
});

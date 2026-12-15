import assert from "node:assert/strict";
import test from "node:test";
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

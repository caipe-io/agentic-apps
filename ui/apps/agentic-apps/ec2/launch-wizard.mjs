/** Preserve one matching name from DescribeInstances without exposing other security groups. */
export function ec2ConsoleWizardGroup(instance) {
  const groups = [
    ...(instance.SecurityGroups || []),
    ...(instance.NetworkInterfaces || []).flatMap((networkInterface) => networkInterface.Groups || []),
  ];
  return groups.find(({ GroupName }) =>
    typeof GroupName === "string" && /^launch-wizard-[0-9]{1,12}$/.test(GroupName))?.GroupName ?? null;
}

/** Serialized into the browser alongside the inventory DTO. */
export function ec2LaunchWizardEvidence(row) {
  const resourceGroupId = row.tags?.find((tag) => tag.key === "LaunchWizardResourceGroupID")?.value.trim() || null;
  return { resourceGroupId, consoleGroup: row.consoleWizardGroup ?? null };
}

/** Each source can match independently when an instance has both signals. */
export function matchesEc2LaunchWizard({ resourceGroupId, consoleGroup }, filter) {
  if (filter === "tag") return Boolean(resourceGroupId);
  if (filter === "security-group") return Boolean(consoleGroup);
  return filter === "any" && Boolean(resourceGroupId || consoleGroup);
}

// Serialized into the dashboard and reused for read-only assistant queries.
export function tagOwner(tags, data) {
  const normalized = (key) => key.toLowerCase().replace(/[^a-z0-9]/g, "");
  const keys = (data.ownerTagKeys.length ? data.ownerTagKeys : ["Owner"]).map(normalized);
  const primary = data.labelTagKeys && tags.find((tag) => tag.key === data.ownerTagKeys[0]);
  return primary?.value.trim() || tags.find((tag) => keys.includes(normalized(tag.key)) && tag.value.trim())?.value.trim() || null;
}

export function dashboardResources(data, configuration, emailOf, wizardEvidence, tagOwner) {
  const findings = new Map();
  for (const finding of data.findings) {
    const key = finding.resource.accountId + ":" + finding.resource.region + ":" + finding.resource.resourceId;
    findings.set(key, [...(findings.get(key) || []), finding]);
  }

  // A mail-alias tag (EC2_OWNER_ALIAS_TAG_KEYS): "jdoe" means jdoe@<first allowed domain>.
  const aliasKeys = (data.ownerAliasTagKeys || []).map((key) => key.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const aliasEmail = (tags) => {
    const value = String(tags?.find((tag) => aliasKeys.includes(tag.key.toLowerCase().replace(/[^a-z0-9]/g, "")) && tag.value.trim())?.value || "").trim().toLowerCase();
    if (!value) return null;
    if (value.includes("@")) return emailOf(value);
    const domain = (configuration.ownerEmailDomains || [])[0];
    return domain && /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(value) ? emailOf(value + "@" + domain) : null;
  };
  const common = (row, type, resourceId, extra) => {
    const key = row.accountId + ":" + row.region + ":" + resourceId;
    const labels = row.workloadLabels || null;
    const ownerTags = row.ownerExclusion ? [] : row.tags || [];
    const labelOwner = row.ownerExclusion ? null : labels?.owner || null;
    const owner = labelOwner || tagOwner(ownerTags, data);
    // A saved owner email wins; otherwise an owner label or owner tag that is itself an address.
    const savedEmail = row.ownerExclusion ? null : labels?.ownerEmail || null;
    const labelEmail = emailOf(labelOwner);
    const tagAlias = aliasEmail(ownerTags);
    const alias = labelEmail ? null : tagAlias;
    const ownerEmail = savedEmail || labelEmail || alias || (labelOwner ? null : emailOf(owner));
    const list = (findings.get(key) || []).sort((a, b) => (b.savingsUsd || 0) - (a.savingsUsd || 0));
    return { key, type, resourceId, name: row.name || null, accountId: row.accountId, profile: row.profile, region: row.region, tags: row.tags || [],
      owner, ownerSource: labelOwner ? "label" : owner ? "tag" : null, ownerEmail, ownerEmailSource: savedEmail ? "label" : labelEmail ? "owner label" : alias ? "mail-alias tag" : ownerEmail ? "AWS tag" : null, lifecycle: labels?.lifecycle || null, reviewAt: labels?.reviewAt || null, labelRevision: labels?.revision || null, ownerReply: labels?.ownerReply || null, notice: labels?.notice || null, aliasEmail: tagAlias,
      findings: list, savings: list.reduce((sum, finding) => sum + (finding.savingsUsd || 0), 0), ...extra };
  };
  const resources = [
    ...data.instances.filter((row) => row.state !== "terminated").map((row) => common(row, "ec2-instance", row.instanceId, {
      wizard: wizardEvidence(row), infrastructureSource: row.infrastructureSource,
      ownerExclusion: row.ownerExclusion, state: row.state, instanceType: row.instanceType, vcpu: row.vcpu, memoryGiB: row.memoryGiB, gpu: row.gpu, platform: row.platform, osVersion: row.osVersion,
      launchTime: row.launchTime, retrievedAt: row.retrievedAt, stoppedAt: row.stoppedAt, usage: row.usage, priority: row.workloadPriority?.value || null, priorityRevision: row.workloadPriority?.revision || null,
      monthly: row.state === "running" && Number.isFinite(row.pricing?.hourlyUsd) ? row.pricing.hourlyUsd * 730 : row.state === "running" ? null : 0, priced: Number.isFinite(row.pricing?.hourlyUsd) })),
    ...data.volumes.map((row) => common(row, "ebs-volume", row.volumeId, { state: row.state, sizeGiB: row.sizeGiB, volumeType: row.volumeType, createdAt: row.createdAt, monthly: row.findings?.[0]?.monthlyUsd ?? null })),
    ...data.addresses.filter((row) => !row.associated).map((row) => common(row, "elastic-ip", row.allocationId, { name: row.publicIp, state: "unassociated", monthly: 3.6 })),
  ];
  for (const resource of resources) if (resource.type !== "ec2-instance") resource.monthly = resource.findings[0]?.monthlyUsd ?? resource.monthly;
  return resources;
}

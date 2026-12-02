/** Exact, deployment-allowlisted ownership tags; every present owner must agree. */
export function matchesEc2RebootOwnership(tags, ownershipTags) {
  if (!Array.isArray(tags) || !Array.isArray(ownershipTags)) return false;
  const expected = new Map(ownershipTags.map(({ key, values }) => [key, values]));
  const owners = tags.filter((tag) => expected.has(tag.key));
  return owners.length > 0 && new Set(owners.map((tag) => tag.key)).size === owners.length
    && owners.every((tag) => Array.isArray(expected.get(tag.key)) && expected.get(tag.key).includes(tag.value));
}

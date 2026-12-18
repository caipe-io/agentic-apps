const writeMarker = /<!-- sdlc-write:([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) -->\s*$/;

/** @param {string} repoId @param {string} bindingKey @param {string} task @param {number} userId @param {number} number */
export function reviewStateId(repoId, bindingKey, task, userId, number) {
  return [repoId, bindingKey, task, userId, number].join(":");
}

/** @param {string} body */
export function reviewWriteKey(body) {
  return body.match(writeMarker)?.[1] ?? null;
}

/** @param {URLSearchParams} params */
export function pullNumber(params) {
  const values = params.getAll("pr");
  if (!values.length) return null;
  if (values.length !== 1 || !/^[1-9][0-9]{0,9}$/.test(values[0])) return 0;
  return Number(values[0]);
}

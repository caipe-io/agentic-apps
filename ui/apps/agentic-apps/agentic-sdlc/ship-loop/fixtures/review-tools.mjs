let current;
export function setReviewFixture(value) { current = value; }
export const getCollection = async () => current.states;
export const getAgenticSdlcReposCollection = async () => ({
  findOne: async () => current.connected,
});
export const reviewBindings = async () => ({
  findOne: async filter => Object.entries(filter).every(([key, value]) =>
    current.binding[key] === value) ? current.binding : null,
});
export const repositoryContext = async () => current;
export const repoTopic = repoId => `repo:${repoId}`;
export const publish = (topic, message) => current.notifications.push({ topic, ...message });

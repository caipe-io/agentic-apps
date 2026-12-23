// One receipt per accepted message, including resources outside the shutdown plan.
// The resource key includes account and region. Never store the message body.
export function noticeHistory(collection, partition) {
  return {
    async record({ rows, by, recipient, messageId }) {
      if (!collection) return "disabled";
      try {
        await collection.insertOne({
          partition, by, recipient, messageId, acceptedAt: new Date().toISOString(),
          keys: rows.map(({ target }) => [target.accountId, target.region, target.resourceId].join(":")),
        });
        return "recorded";
      } catch (error) {
        // Webex already accepted the message. A retry could notify the owner twice.
        console.warn("[ec2-owner-notice] Receipt unavailable", { error: error.name });
        return "unavailable";
      }
    },
    async latest(keys) {
      if (!collection) return { status: "disabled", receipts: [] };
      if (!keys.length) return { status: "ready", receipts: [] };
      const allowed = new Set(keys);
      try {
        const documents = await collection.find({ partition, keys: { $in: keys } },
          { projection: { keys: 1, recipient: 1, acceptedAt: 1, by: 1, messageId: 1 } })
          .sort({ acceptedAt: -1, _id: -1 }).limit(51).toArray();
        const receipts = documents.slice(0, 50).map(({ keys, recipient, acceptedAt, by, messageId }) =>
          ({ keys: keys.filter((key) => allowed.has(key)), recipient, acceptedAt, by, messageId }));
        return { status: "ready", receipts, truncated: documents.length > 50 };
      } catch (error) {
        console.warn("[ec2-owner-notice] Receipt lookup failed", { error: error.name });
        return { status: "unavailable", receipts: [] };
      }
    },
  };
}

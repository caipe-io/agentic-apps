import { randomUUID } from "node:crypto";

export class StalePriorityError extends Error {}

function instanceKey(partition, target) {
  return [partition, target.accountId, target.region, target.instanceId].join(":");
}

export function createEc2PriorityStore(collection, partition) {
  return {
    async list(rows) {
      const labels = new Map();
      for (let offset = 0; offset < rows.length; offset += 1000) {
        const ids = rows.slice(offset, offset + 1000).map((row) => instanceKey(partition, row));
        for await (const label of collection.find({ _id: { $in: ids } }, { projection: { priority: 1, revision: 1 } })) {
          labels.set(label._id, { value: label.priority, revision: label.revision });
        }
      }
      return rows.map((row) => ({ ...row, workloadPriority: labels.get(instanceKey(partition, row)) ?? null }));
    },

    async save({ target, priority, revision, subject }) {
      const _id = instanceKey(partition, target);
      const label = { priority, revision: randomUUID(), updatedBy: subject, updatedAt: new Date() };
      if (revision === null) {
        try {
          await collection.insertOne({ _id, ...label });
        } catch (error) {
          if (error?.code === 11000) throw new StalePriorityError();
          throw error;
        }
      } else {
        const result = priority === null
          ? await collection.deleteOne({ _id, revision })
          : await collection.updateOne({ _id, revision }, { $set: label });
        if (!(result.deletedCount ?? result.matchedCount)) throw new StalePriorityError();
      }
      return priority === null ? null : { value: priority, revision: label.revision };
    },
  };
}

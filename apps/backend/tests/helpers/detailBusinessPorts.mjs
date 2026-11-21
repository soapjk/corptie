import { createDetailBusinessReadPorts } from "../../src/application/detailBusinessReadPorts.mjs";
import { focusTasks, memoryHits, memoryPage, recentRecalls } from "../../src/store/detailBusinessDatabase.mjs";

export function fixtureDetailBusinessReadPorts({ store, ...options }) {
  const scope = input => ({
    session: { id: input.sessionId, sessionKind: input.taskId ? "worker" : "workChat" },
    task: input.taskId ? { id: input.taskId } : null, work: input.workId ? { id: input.workId } : null
  });
  return createDetailBusinessReadPorts({ ...options, databaseStore: {
    readDetailFocusTasks: input => focusTasks(store, scope(input)),
    readDetailRecentRecalls: input => recentRecalls(store, scope(input)),
    readDetailMemoryHits: (input, cursor, limit) => memoryHits(store, scope(input), cursor, limit),
    readDetailMemoryPage: (input, cursor, limit, fields) => memoryPage(store, scope(input), cursor, limit, fields)
  } });
}

import { createDetailBusinessReadPorts } from "../../src/application/detailBusinessReadPorts.mjs";
import { focusWorkerSessions, memoryHits, memoryPage, recentRecalls } from "../../src/store/detailBusinessDatabase.mjs";

export function fixtureDetailBusinessReadPorts({ store, ...options }) {
  const scope = input => ({
    session: { id: input.sessionId, workerSessionId: input.workerSessionId, sessionKind: input.workerSessionId ? "worker" : "projectChat" },
    task: input.workerSessionId ? { id: input.workerSessionId } : null, project: input.projectId ? { id: input.projectId } : null
  });
  return createDetailBusinessReadPorts({ ...options, databaseStore: {
    readDetailFocusWorkerSessions: input => focusWorkerSessions(store, scope(input)),
    readDetailRecentRecalls: input => recentRecalls(store, scope(input)),
    readDetailMemoryHits: (input, cursor, limit) => memoryHits(store, scope(input), cursor, limit),
    readDetailMemoryPage: (input, cursor, limit, fields) => memoryPage(store, scope(input), cursor, limit, fields)
  } });
}

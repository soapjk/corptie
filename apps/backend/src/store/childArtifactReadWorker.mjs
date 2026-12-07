import { parentPort, workerData } from 'node:worker_threads';
import { CorptieStore } from './corptieStore.mjs';
import { ownedChildArtifacts, selectChildArtifacts } from '../application/childArtifactSelection.mjs';

const store = new CorptieStore({ ...workerData, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, readOnly: true,
    performMigrations: false, initializeRuntimeIndexes: false });
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  parentPort.postMessage({ type: 'fatal', error: serialize(error) });
}

parentPort.on('message', ({ requestId, operation, input }) => {
  store.db.trackDependencies();
  try {
    if (operation !== 'childArtifactSelection') throw new Error('Unsupported child artifact query');
    // The accepted review, messages and versions must come from one snapshot.
    store.db.run('BEGIN');
    let result;
    try {
      const task = store.getTask(input.taskId);
      if (!task || task.archived || task.deletion_status) throw Object.assign(new Error('Child task is no longer available.'),
        { code: 'CHILD_DELIVERY_SCOPE_INVALID', statusCode: 409 });
      if (input.expected && (task.project_id !== input.expected.projectId
        || task.parent_task_id !== input.expected.parentTaskId)) {
        throw Object.assign(new Error('Child task changed before artifact inspection.'),
          { code: 'CHILD_DELIVERY_CHANGED', statusCode: 409 });
      }
      const sessions = store.listSessionsByTask(task.id).flatMap(session =>
        [session.id, store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId].filter(Boolean));
      result = input.legacy ? ownedChildArtifacts(store, task.id, sessions)
        : selectChildArtifacts(store, task, sessions, { preview: input.preview === true });
      store.db.run('COMMIT');
    } catch (error) { store.db.run('ROLLBACK'); throw error; }
    const payload = new TextEncoder().encode(JSON.stringify(result));
    parentPort.postMessage({ type: 'result', requestId, payload, readTables: store.db.dependencies("read"), writeTables: store.db.dependencies("write") }, [payload.buffer]);
  } catch (error) { parentPort.postMessage({ type: 'result', requestId, error: serialize(error) }); }
});

function serialize(error) {
  return { name: error.name, message: error.message, code: error.code, statusCode: error.statusCode };
}

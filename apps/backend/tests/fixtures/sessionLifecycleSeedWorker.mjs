import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "../../src/store/corptieStore.mjs";

if (isMainThread || !parentPort) throw new Error("Fixture requires a Worker.");
const store = new CorptieStore({ ...workerData, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  for (const suffix of ["one", "two"]) {
    store.createSession({ id: `session:${suffix}`, title: `Lifecycle ${suffix}`, provider: "test-provider", status: "idle" });
    store.createLogicalSessionRoute({ logicalSessionId: `logical:${suffix}`, legacySessionId: `session:${suffix}`,
      providerThreadId: `route-thread:${suffix}`, providerSessionId: `provider-session:${suffix}`,
      providerId: "test-provider", bindingId: `binding:${suffix}`, boundCwd: workerData.dataRoot,
      sessionName: `Lifecycle ${suffix}` });
  }
  for (const [turnId, executionStatus] of [["turn:complete", "completed"], ["turn:running", "running"]]) {
    store.upsertSessionTurn({ sessionId: "session:one", bindingId: "binding:one", routingVersion: 1,
      turnId, executionStatus, updatedAt: "2026-11-01T00:00:00.000Z" });
  }
  store.upsertTimelineItemProjection("session:one", { id: "file-change:one", type: "fileChange",
    turnId: "turn:complete", bindingId: "binding:one", text: "local fixture", status: "completed" });
  await store.close({ checkpoint: false });
  parentPort.postMessage({ ok: true });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch {}
  parentPort.postMessage({ ok: false, error: { code: error.code, message: error.message, stack: error.stack } });
}
parentPort.close();

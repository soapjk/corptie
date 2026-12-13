import { parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "../../src/store/corptieStore.mjs";
import { CollaborationCore } from "../../src/collaboration/collaborationCore.mjs";

const store = new CorptieStore({ ...workerData.paths, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, performMigrations: workerData.action === "seed", initializeRuntimeIndexes: false });
  let value;
  if (workerData.action === "seed") {
    new CollaborationCore(store);
    const agent = store.createAgent({ id: "agent:event", name: "Event fixture", role: "independentContributor" });
    store.createSession({ id: "session:one", title: "One", provider: "test", status: "idle", agentId: agent.agentId });
    const route = store.createLogicalSessionRoute({ logicalSessionId: "logical:one", legacySessionId: "session:one",
      providerId: "test", providerThreadId: "thread:one", boundCwd: workerData.paths.dataRoot, sessionName: "One" });
    store.createUserMessageDelivery({ deliveryId: "delivery:one", messageId: "message:one", sessionId: "session:one",
      binding: route.activeBinding, agentId: agent.agentId, text: "failed before dispatch", source: { type: "desktop" } });
    store.updateMessageDelivery("delivery:one", { status: "failed" });
    store.updateAgentTask("message:one", { status: "failed" });
    value = { task: store.getAgentTask("message:one") };
  } else if (workerData.action === "omitProductEventResult") {
    // Simulate a commit whose response could not fit in the recovery receipt.
    // Losing the Worker alone still lets a reader recover a normal response.
    store.db.run(`CREATE TRIGGER omit_product_event_result AFTER INSERT ON store_write_receipts
      WHEN NEW.method='recordProductEvent' BEGIN
        UPDATE store_write_receipts SET result_json=NULL WHERE request_id=NEW.request_id;
      END;`);
  } else if (workerData.action === "rejectOutbox") {
    store.db.run(`CREATE TRIGGER reject_product_outbox BEFORE INSERT ON product_event_outbox
      WHEN NEW.outbox_id='product-event:rollback' BEGIN SELECT RAISE(ABORT, 'injected outbox failure'); END;`);
  } else throw new Error("Unknown fixture action");
  await store.close({ checkpoint: false });
  parentPort.postMessage({ value });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch {}
  parentPort.postMessage({ error: error.stack ?? error.message });
}
parentPort.close();

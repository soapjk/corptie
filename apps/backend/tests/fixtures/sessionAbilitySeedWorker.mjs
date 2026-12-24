import { parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "../../src/store/corptieStore.mjs";
import { BUILTIN_COMPUTER_USE_PROFILE } from "../../src/application/computerUseProfiles.mjs";

const store = new CorptieStore({ ...workerData.paths, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, performMigrations: workerData.action === "seed",
    initializeRuntimeIndexes: false });
  if (workerData.action === "seed") {
    for (const id of ["one", "two"]) {
      store.createSession({ id: `session:${id}`, title: id, provider: "test", status: "idle" });
      store.createLogicalSessionRoute({ logicalSessionId: `logical:${id}`, legacySessionId: `session:${id}`,
        providerId: "test", providerThreadId: `thread:${id}`, boundCwd: workerData.paths.dataRoot, sessionName: id });
    }
    store.createRegistrySkill({ id: "skill:one", name: "One", source: workerData.paths.dataRoot });
    const now = new Date().toISOString();
    for (const [id, kind, profile] of [["mcp:one", "direct", null], ["mcp:builtin", "builtin", BUILTIN_COMPUTER_USE_PROFILE]]) {
      store.db.run(`INSERT INTO mcp_server_registry
        (server_id,name,url,transport,enabled,tool_count,verified_at,created_at,updated_at,source_kind,runtime_profile)
        VALUES (?,?,'https://example.test/mcp','http',1,0,'',?,?,?,?)`, [id, id, now, now, kind, profile]);
    }
  } else if (workerData.action === "omitAbilityResult") {
    // Keep the commit evidence, but simulate a payload too large to persist.
    store.db.run(`CREATE TRIGGER omit_first_ability_result AFTER INSERT ON store_write_receipts
      WHEN NEW.method = 'updateSessionAbilities' AND NOT EXISTS (
        SELECT 1 FROM store_write_receipts WHERE method = NEW.method AND request_id <> NEW.request_id
      ) BEGIN UPDATE store_write_receipts SET result_json = NULL WHERE request_id = NEW.request_id; END;`);
  } else if (workerData.action === "rejectReceipt") {
    store.db.run(`CREATE TRIGGER reject_ability_receipt BEFORE INSERT ON session_ability_preference_receipts
      WHEN NEW.request_id = 'reject' BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;`);
  } else if (workerData.action === "deleteWithLock") {
    store.db.run("BEGIN IMMEDIATE");
    store.db.run("UPDATE logical_sessions SET deleted_at='fixture' WHERE logical_session_id='logical:one'");
    parentPort.postMessage({ type: "locked" });
    // Test-only fixture holds another connection's write lock while the real
    // Store Worker queues the command. No production transaction awaits here.
    await new Promise(resolve => setTimeout(resolve, 200));
    store.db.run("COMMIT");
  } else throw new Error("Unknown fixture action");
  await store.close({ checkpoint: false });
  parentPort.postMessage({ type: "complete" });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch {}
  parentPort.postMessage({ type: "failure", message: error.message, stack: error.stack });
}
parentPort.close();

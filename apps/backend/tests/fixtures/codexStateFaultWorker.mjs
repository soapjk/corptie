import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { appendFile, writeFile } from "node:fs/promises";
import { repairRelocatedRollouts, repairMigratedRollouts } from "../../src/runtime/codexStateWorkerOperations.mjs";

const originalExec = DatabaseSync.prototype.exec;
let changed = false;
if (workerData.statePath.includes("cas-conflict")) {
  DatabaseSync.prototype.exec = function(sql) {
    if (!changed && sql === "BEGIN IMMEDIATE") {
      changed = true;
      // A Provider commits a different path after discovery/backup, before the
      // repair obtains its write lock. It must survive the repair's rollback.
      const concurrent = new DatabaseSync(workerData.statePath);
      concurrent.prepare("UPDATE threads SET rollout_path='provider-changed' WHERE id='thread-b'").run();
      concurrent.close();
    }
    return originalExec.call(this,sql);
  };
}
try {
  await appendFile(`${workerData.statePath}.runs`,"1");
  const result = await (workerData.operation === "repairMigratedRollouts" ? repairMigratedRollouts : repairRelocatedRollouts)(workerData);
  if (workerData.statePath.includes("crash-after-commit")) process.exit(17);
  if (workerData.statePath.includes("lost-receipt")) {
    await writeFile(`${workerData.statePath}.committed`,"1");
    await new Promise(resolve => setTimeout(resolve,150));
  }
  parentPort.postMessage({ok:true,result});
} catch (error) {
  parentPort.postMessage({ok:false,error:{code:error.code ?? "FIXTURE_FAILED",message:error.message,
    outcome:error.outcome,backupPath:error.backupPath}});
} finally { DatabaseSync.prototype.exec = originalExec; }

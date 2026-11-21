import { parentPort, workerData } from "node:worker_threads";
import { NativeDatabase } from "../../src/store/nativeDatabase.mjs";
import { configureStoreDatabase } from "../../src/store/storeDatabaseConnection.mjs";
import { readSessionMessageReceipt } from "../../src/store/sessionMessageReceiptRead.mjs";

const database = new NativeDatabase(workerData.dbPath, { readOnly:true });
configureStoreDatabase(database, {readOnly:true});
parentPort.postMessage({type:"ready"});
parentPort.on("message", async ({requestId, operation, input}) => {
  if (!requestId) return;
  try {
    database.run("BEGIN");
    if (input.pauseSnapshot) {
      // Establish an old WAL snapshot, then allow the test's writer to replace
      // the route before running the production authority + receipt query.
      database.get("SELECT id FROM sessions LIMIT 1");
      parentPort.postMessage({type:"snapshotPaused"});
      await new Promise(resolve => {
        const resume = message => {
          if (message.type !== "resumeSnapshot") return;
          parentPort.off("message", resume); resolve();
        };
        parentPort.on("message", resume);
      });
    }
    const result = readSessionMessageReceipt(database, input);
    database.run("COMMIT");
    const payload = new TextEncoder().encode(JSON.stringify(result));
    parentPort.postMessage({type:"result",requestId,payload}, [payload.buffer]);
  } catch (error) {
    try { database.run("ROLLBACK"); } catch {}
    parentPort.postMessage({type:"result",requestId,error:{code:error.code,message:error.message,statusCode:error.statusCode}});
  }
});

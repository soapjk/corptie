import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { isAbsolute } from "node:path";
import { executeDataRootDatabaseOperation } from "./dataRootDatabaseOperations.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";

if (isMainThread || !parentPort || !["read", "write"].includes(workerData?.kind)) throw new Error("Data-root SQLite requires a Worker.");
const kinds = { preflight: "read", verify: "read", upgradeCheck: "read", backup: "write", checkpoint: "write" };
let active = false;
parentPort.postMessage({ type: "ready" });
parentPort.on("message", async message => {
  if (message?.type !== "execute") return;
  let claimed = false, committed = false;
  try {
    if (active || !Object.hasOwn(kinds, message.method) || kinds[message.method] !== workerData.kind) throw new Error("Unsupported data-root command.");
    active = true; claimed = true;
    validateStoreDomainArguments(message.args);
    const [input] = message.args;
    if (!isAbsolute(input?.sourcePath ?? "") || (input.targetPath != null && !isAbsolute(input.targetPath))) throw new Error("Absolute database paths are required.");
    const value = await executeDataRootDatabaseOperation(message.method, input);
    committed = workerData.kind === "write";
    const payload = new TextEncoder().encode(JSON.stringify({ value }));
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
  } catch (error) {
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      error: { code: committed ? "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE" : error.code ?? "DATA_ROOT_DATABASE_FAILED",
        message: committed ? "The data-root operation committed but its response is unavailable." : error.message,
        details: error.details, statusCode: error.statusCode ?? 503,
        ...(committed ? { committed: true, retryable: false } : {}) } });
  } finally { if (claimed) active = false; }
});

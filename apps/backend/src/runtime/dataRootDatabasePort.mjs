import { Worker } from "../utils/backendLogging.mjs";
import { NamedDatabaseQueue } from "../store/namedDatabaseWorkerPort.mjs";
import { isAbsolute } from "node:path";

const kinds = Object.freeze({ preflight: "read", verify: "read", upgradeCheck: "read", backup: "write", checkpoint: "write" });
const ports = new Map();
export function dataRootDatabaseOperation(method, input, options = {}) {
  if (!Object.hasOwn(kinds, method) || !isAbsolute(input?.sourcePath ?? "")) {
    return Promise.reject(Object.assign(new Error("Invalid data-root database operation."), { code: "DATA_ROOT_OPERATION_INVALID" }));
  }
  const kind = kinds[method];
  let queue = ports.get(kind);
  if (!queue) {
    queue = new NamedDatabaseQueue({ kind, size: 1, capacity: 8, metadata: {}, unrefWhenIdle: true,
      readTimeoutMs: 300000, writeTimeoutMs: 300000, queueTimeoutMs: 10000,
      // `backup` and `checkpoint` are idempotent: re-running them converges on
      // the same file state, so a lost response is settled by re-execution
      // rather than being reported as an undecided outcome.
      replayLostWrite: true,
      createWorker: workerData => new Worker(new URL("./dataRootDatabaseWorker.mjs", import.meta.url), { workerData }) });
    ports.set(kind, queue);
  }
  return queue.request(method, [input], options);
}
export async function closeDataRootDatabaseWorkers() {
  const closing = [...ports.values()]; ports.clear();
  await Promise.all(closing.map(queue => queue.close()));
}

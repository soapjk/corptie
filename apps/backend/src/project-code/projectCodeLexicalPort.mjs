import { Worker } from "../utils/backendLogging.mjs";
import { NamedDatabaseQueue } from "../store/namedDatabaseWorkerPort.mjs";

let readers = null;
let builder = null;
function queue(kind) {
  const existing = kind === "read" ? readers : builder;
  if (existing) return existing;
  const port = new NamedDatabaseQueue({ kind, metadata: {}, size: kind === "read" ? 2 : 1,
    capacity: kind === "read" ? 64 : 8, unrefWhenIdle: true,
    readTimeoutMs: 3000, writeTimeoutMs: 60000, queueTimeoutMs: 5000,
    createWorker: workerData => new Worker(new URL("./projectCodeLexicalWorker.mjs", import.meta.url), { workerData }),
    committed: () => {}, invalidated: () => {} });
  if (kind === "read") readers = port; else builder = port;
  return port;
}

export function queryLexicalIndex(input, options = {}) {
  return queue("read").request("queryTextSymbol", [input], options);
}
export function buildLexicalIndex(input, options = {}) {
  return queue("write").request("buildLexical", [input], options);
}
export async function closeLexicalWorkers() {
  const closing = [readers, builder];
  readers = null; builder = null;
  await Promise.all(closing.map(port => port?.close()));
}

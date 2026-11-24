import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { isAbsolute, dirname } from "node:path";
import { querySqliteTextSymbolIndex, writeLexicalDatabase } from "./projectCodeLexicalDatabase.mjs";
import { hashCanonical } from "./projectCodeContracts.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";

if (isMainThread || !parentPort || !["read", "write"].includes(workerData?.kind)) {
  throw new Error("Project-code SQLite requires a database Worker.");
}
parentPort.postMessage({ type: "ready" });
let active = false;
parentPort.on("message", async message => {
  if (message?.type !== "execute") return;
  let committed = false;
  let claimed = false;
  try {
    if (active) throw new Error("Concurrent project-code commands are forbidden.");
    active = true;
    claimed = true;
    validateStoreDomainArguments(message.args);
    const [input] = message.args;
    if (!input || !isAbsolute(input.databasePath ?? "")) throw new Error("A database generation path is required.");
    let value;
    if (message.method === "queryTextSymbol" && workerData.kind === "read") {
      if (typeof input.query !== "string" || input.query.length > 8192) throw new Error("Invalid project-code query.");
      value = querySqliteTextSymbolIndex({ databasePath: input.databasePath }, input.query,
        { limit: Math.max(1, Math.min(100, Number(input.limit) || 50)), includeText: input.includeText === true });
    } else if (message.method === "buildLexical" && workerData.kind === "write") {
      // Keep the large immutable generation on disk instead of copying its
      // documents through the HTTP event loop's RPC serialization.
      if (!isAbsolute(input.indexJsonPath ?? "") || dirname(input.indexJsonPath) !== dirname(input.databasePath)) {
        throw new Error("The lexical source must share the private staging directory.");
      }
      const index = JSON.parse(await readFile(input.indexJsonPath, "utf8"));
      const { generationHash, ...content } = index;
      if (generationHash !== input.generationHash || hashCanonical(content) !== generationHash) {
        throw new Error("The lexical generation changed before database construction.");
      }
      writeLexicalDatabase(input.databasePath, index);
      committed = true;
      value = { generationHash };
    } else throw new Error("Unsupported project-code database operation.");
    const payload = new TextEncoder().encode(JSON.stringify({ value }));
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
  } catch (error) {
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      error: { code: committed ? "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE" : error.code ?? "PROJECT_CODE_DATABASE_FAILED",
        message: committed ? "The lexical generation committed but its response is unavailable." : error.message,
        statusCode: 503, ...(committed ? { committed: true, retryable: false } : {}) } });
  } finally { if (claimed) active = false; }
});

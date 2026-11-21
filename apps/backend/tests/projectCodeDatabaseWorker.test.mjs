import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { hashCanonical } from "../src/project-code/projectCodeContracts.mjs";
import { buildLexicalIndex, queryLexicalIndex, closeLexicalWorkers } from "../src/project-code/projectCodeLexicalPort.mjs";
import { querySqliteTextSymbolIndex, writeLexicalDatabase } from "../src/project-code/projectCodeLexicalDatabase.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-lexical-worker-"));
  const content = { documents: [{ path: "source.mjs", language: "javascript", contentHash: "test",
    symbols: [{ name: "needle", normalizedName: "needle", qualifiedName: null, kind: "function",
      containerName: null, startLine: 1, endLine: 1, signature: null, snippet: "function needle() {}" }],
    calls: [], imports: [], segments: [{ line: 1, snippet: "function needle() {}", symbolTokens: ["needle"], tokens: ["function", "needle"] }] }] };
  const input = { databasePath: join(directory, "lexical.sqlite"), indexJsonPath: join(directory, "text-symbol.json"), generationHash: hashCanonical(content) };
  await writeFile(input.indexJsonPath, JSON.stringify({ ...content, generationHash: input.generationHash }));
  return { directory, input };
}

test("project-code database functions reject direct main-thread access", () => {
  assert.throws(() => querySqliteTextSymbolIndex({}, "needle"), { code: "DATABASE_THREAD_BOUNDARY" });
  assert.throws(() => writeLexicalDatabase("unused", {}), { code: "DATABASE_THREAD_BOUNDARY" });
});

test("worker verifies generation fingerprint and serves the index after close/reopen", async () => {
  const f = await fixture();
  try {
    await assert.rejects(buildLexicalIndex({ ...f.input, generationHash: "changed" }), /generation changed/);
    await buildLexicalIndex(f.input);
    const input = { databasePath: f.input.databasePath, query: "needle" };
    assert.equal((await queryLexicalIndex(input))[0].symbol, "needle");
    await closeLexicalWorkers();
    assert.equal((await queryLexicalIndex(input))[0].symbol, "needle");
  } finally { await closeLexicalWorkers(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a locked lexical database leaves the main loop alive and read timeout retires its worker", async () => {
  const f = await fixture();
  let locker;
  try {
    await buildLexicalIndex(f.input);
    locker = new Worker(new URL("./fixtures/databaseExclusiveLockWorker.mjs", import.meta.url), { workerData: { databasePath: f.input.databasePath } });
    await once(locker, "message");
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    try {
      await assert.rejects(queryLexicalIndex({ databasePath: f.input.databasePath, query: "needle" }, { timeoutMs: 100 }), { code: "STORE_READ_TIMEOUT" });
      assert.ok(ticks >= 5, `main-loop ticks while SQLite waited: ${ticks}`);
    } finally { clearInterval(timer); }
    const exited = once(locker, "exit"); locker.postMessage("release"); await exited;
    assert.equal((await queryLexicalIndex({ databasePath: f.input.databasePath, query: "needle" }))[0].symbol, "needle");
  } finally { await locker?.terminate(); await closeLexicalWorkers(); await rm(f.directory, { recursive: true, force: true }); }
});

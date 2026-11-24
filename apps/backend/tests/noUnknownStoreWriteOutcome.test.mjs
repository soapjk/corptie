import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

async function sourceFiles(dir = SOURCE_ROOT) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "web-dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.name.endsWith(".mjs")) files.push(path);
  }
  return files;
}

// A store write must always resolve to committed or not-committed. The old
// third state let a lost writer response freeze callers forever, so it may not
// be reintroduced anywhere in production source.
test("production source never reintroduces an unknown store-write outcome", async () => {
  const offenders = [];
  for (const file of await sourceFiles()) {
    const text = await readFile(file, "utf8");
    if (text.includes("STORE_WRITE_OUTCOME_UNKNOWN")) offenders.push(file.replace(SOURCE_ROOT, ""));
  }
  assert.deepEqual(offenders, []);
});

test("the write receipt table is created by the managed migration", async () => {
  const migration = await readFile(join(SOURCE_ROOT, "store/migrations/migrateStoreDatabase.mjs"), "utf8");
  assert.match(migration, /migrateStoreWriteReceipts\(db\)/);
  const schema = await readFile(join(SOURCE_ROOT, "store/storeWriteReceipts.mjs"), "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS store_write_receipts/);
  assert.match(schema, /request_id TEXT PRIMARY KEY/);
});

test("the writer records the receipt inside the mutation transaction", async () => {
  const worker = await readFile(join(SOURCE_ROOT, "store/storeDomainWorker.mjs"), "utf8");
  assert.match(worker, /store\.runInTransaction\(\(\) => \{[\s\S]*recordStoreWriteReceipt\(/);
  // The same encoded payload is reused, so a reconnected reader returns the
  // original result rather than a placeholder.
  assert.match(worker, /if \(encoded === null\)/);
});

test("the transport settles a lost writer from a receipt or an idempotent replay, never a guess", async () => {
  const port = await readFile(join(SOURCE_ROOT, "store/namedDatabaseWorkerPort.mjs"), "utf8");
  assert.match(port, /async settleLostWrite\(/);
  assert.match(port, /STORE_WRITE_NOT_COMMITTED/);
  assert.match(port, /STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE/);
  assert.doesNotMatch(port, /function unknownWrite\(/);
  // A replay may not loop: the re-submitted request is marked so a second loss
  // can only fall back to a receipt.
  assert.match(port, /replayLostWrite === true && !request\.replayed/);
  assert.match(port, /replayed: true/);
});

// Each extra database port either reads a receipt or declares an idempotent
// replay. A port that does neither would have to report an undecided mutation.
test("every auxiliary write port declares how a lost response is settled", async () => {
  const ports = {
    "observability/observationWorkerPort.mjs": /replayLostWrite: true/,
    "runtime/dataRootDatabasePort.mjs": /replayLostWrite: true/,
    "runtime/projectToolsetOperationStore.mjs": /readWriteReceipt:/,
    "store/asyncCorptieStore.mjs": /readWriteReceipt:/
  };
  const missing = [];
  for (const [file, pattern] of Object.entries(ports)) {
    const text = await readFile(join(SOURCE_ROOT, file), "utf8");
    if (!pattern.test(text)) missing.push(file);
  }
  assert.deepEqual(missing, []);
});

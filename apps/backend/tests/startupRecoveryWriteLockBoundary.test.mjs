import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import {
  reconcileInterruptedSessionExecutionAtStartup
} from "../src/store/startupExecutionRepair.mjs";

const repairSource = () => readFile(new URL("../src/store/startupExecutionRepair.mjs", import.meta.url), "utf8");

function recordingPorts({ rows = new Map(), all = [] } = {}) {
  const transactions = [];
  const writes = [];
  return {
    transactions,
    writes,
    ports: {
      selectOne: (_sql, params) => rows.get(params?.[0]) ?? null,
      selectAll: () => all,
      runInTransaction: operation => { transactions.push(true); return operation(); },
      db: { run: sql => { writes.push(sql); }, getRowsModified: () => 0 },
      scheduleSave: () => {}
    }
  };
}

// SQLite allows one writer per database file. Holding it while scanning is what
// turned a 20 GB "nothing to do" sweep into seconds of STORE_QUEUE_TIMEOUT, so
// an idle sweep must not open a single write transaction.
test("an idle startup sweep never takes the database writer", () => {
  const { transactions, ports } = recordingPorts();
  const counts = reconcileInterruptedSessionExecutionAtStartup(ports, undefined, [], null, {
    operationIds: [], abandonedTurns: [], collaboration: false, sessions: false
  });
  assert.deepEqual(transactions, [], "an idle sweep must not open a write transaction");
  assert.deepEqual(counts, {
    tasks: 0, deliveries: 0, collaborationDeliveries: 0, sessionCollaborationDeliveries: 0, turns: 0
  });
});

test("candidates are settled in bounded batches, each its own short transaction", () => {
  const { transactions, ports } = recordingPorts();
  reconcileInterruptedSessionExecutionAtStartup(ports, undefined, [], null, {
    operationIds: ["a", "b", "c", "d", "e"], abandonedTurns: [],
    collaboration: false, sessions: false, batchSize: 2
  });
  assert.equal(transactions.length, 3, "5 candidates at 2 per batch must commit exactly 3 times");
});

test("a candidate settled by another writer between read and write is skipped", () => {
  const { writes, ports } = recordingPorts({
    rows: new Map([
      ["settled", { operation_id: "settled", status: "completed" }],
      ["gone", null]
    ])
  });
  reconcileInterruptedSessionExecutionAtStartup(ports, undefined, [], null, {
    operationIds: ["settled", "gone"], abandonedTurns: [], collaboration: false, sessions: false
  });
  assert.deepEqual(writes, [], "a row that is no longer live must not be rewritten");
});

test("startup recovery scans nothing: the live set is one partial-index probe", async () => {
  const source = await repairSource();
  assert.match(source, /const LIVE_OPERATION_PREDICATE = "status IN \('queued','running'\)"/);
  assert.match(source,
    /CREATE INDEX IF NOT EXISTS \$\{LIVE_OPERATIONS_INDEX\}[\s\S]{0,120}WHERE \$\{LIVE_OPERATION_PREDICATE\}/,
    "the recovery index must be partial on the live statuses");
  assert.match(source, /SELECT operation_id FROM agent_operations WHERE \$\{LIVE_OPERATION_PREDICATE\} ORDER BY operation_id/);
  assert.doesNotMatch(source, /SELECT \* FROM agent_operations WHERE status IN \('queued','running'\)\s*\n\s*AND operation_id > \? ORDER BY operation_id LIMIT 512/,
    "the sweep must not page whole rows out of the table");
});

test("the sweep itself is not wrapped in a write transaction", async () => {
  const source = await repairSource();
  const sweep = source.slice(
    source.indexOf("export function reconcileStartupExecution"),
    source.indexOf("const LEGACY_RESTART_RECEIPT_MESSAGE")
  );
  assert.doesNotMatch(sweep, /store\.runInTransaction\(/,
    "reading candidates must never happen inside BEGIN IMMEDIATE");
  assert.doesNotMatch(sweep, /FROM agent_operations\s+WHERE kind='user' AND status='queued'/,
    "the proven-unsent registration must reuse the settle decision, not rescan the table");
});

test("an idle startup recovery commits nothing at all", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-idle-recovery-"));
  const dbPath = join(directory, "fixture.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory, manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  try {
    store.createAgent({ id: "agent:test", name: "Test" });
    store.upsertSession({ id: "session:idle", title: "Idle", agentId: "agent:test", provider: "test", status: "complete" });
    // PRAGMA data_version changes when any *other* connection commits.
    const before = store.selectOne("PRAGMA data_version").data_version;
    await recoverStartupExecutionOffMainThread({ dbPath, configPath, dataRoot: directory });
    const after = store.selectOne("PRAGMA data_version").data_version;
    assert.equal(after, before, "an idle startup sweep must not commit anything to the database");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

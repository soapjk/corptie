#!/usr/bin/env node
// Rebuilds session_turns rows that items were written without. Legacy thread
// backfill and forks copied items and dropped their Turns, which left the item
// snapshot as the only claim about Turn state. Reads already settle those rows
// against the Session, so this script does not change what the UI shows; it
// makes the stored data consistent for anything that joins Turns directly
// (durations, change sets, audits).
//
// Usage:
//   node scripts/backfill-session-turns.mjs --db <path>                  # scan only
//   node scripts/backfill-session-turns.mjs --db <path> --apply --rollback <path>
//   node scripts/backfill-session-turns.mjs --db <path> --apply --backup <path>
//
// This only inserts Turn rows for Turns that have none; it never updates or
// deletes. `--rollback` writes the exact DELETE statements for every row it
// inserted, so a full database copy is not required to undo it.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";

import { deriveSessionTurnsFromItems, terminalTurnStatus } from "../src/domain/sessionTurnDerivation.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const args = parseArgs(process.argv.slice(2));
if (!args.dbPath) fail("--db <path> is required.");
if (args.apply && !args.backupPath && !args.rollbackPath) {
  fail("--apply requires --backup <path> (full copy) or --rollback <path> (insert log).");
}

const startedAt = new Date().toISOString();
const report = args.apply
  ? await applyBackfill(args)
  : await scanBackfill(args);

await writeFile(args.reportPath ?? `${args.dbPath}.session-turns-backfill.json`,
  `${JSON.stringify({ ...report, startedAt, completedAt: new Date().toISOString() }, null, 2)}\n`);

console.log(JSON.stringify({
  mode: report.mode,
  sessionsScanned: report.sessionsScanned,
  sessionsWithGaps: report.sessionsWithGaps,
  turnsMissing: report.turnsMissing,
  turnsInserted: report.turnsInserted,
  turnsSkipped: report.turnsSkipped,
  backup: report.backup ?? null,
  reportPath: args.reportPath ?? `${args.dbPath}.session-turns-backfill.json`
}, null, 2));

async function scanBackfill({ dbPath }) {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return summarize(collectGaps(database, { apply: false, store: null }));
  } finally {
    database.close();
  }
}

async function applyBackfill({ dbPath, backupPath, rollbackPath }) {
  if (backupPath) {
    await mkdir(dirname(backupPath), { recursive: true });
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      await backup(source, backupPath);
    } finally {
      source.close();
    }
  }
  const store = new CorptieStore({
    dbPath,
    configPath: join(tmpdir(), `corptie-backfill-${process.pid}.json`)
  });
  try {
    await store.initialize();
    const gaps = collectGaps(store, { apply: true, store });
    if (rollbackPath) {
      await mkdir(dirname(rollbackPath), { recursive: true });
      await writeFile(rollbackPath,
        `${gaps.insertedKeys.map((key) =>
          `DELETE FROM session_turns WHERE session_id = ${sqlText(key.sessionId)} `
          + `AND binding_id = ${sqlText(key.bindingId)} AND turn_id = ${sqlText(key.turnId)};`
        ).join("\n")}\n`);
    }
    return {
      ...summarize(gaps),
      backup: backupPath ? resolve(backupPath) : null,
      rollback: rollbackPath ? resolve(rollbackPath) : null
    };
  } finally {
    await store.close();
  }
}

// A Turn is only written when the script can prove it ended: the Session keeps
// no executing Turn and reports a terminal outcome. Anything else stays missing
// rather than inventing a result.
function collectGaps(database, { apply, store }) {
  const sessionIds = selectAll(database, "SELECT DISTINCT session_id FROM session_items")
    .map((row) => row.session_id);
  const sessionsWithGaps = [];
  let turnsMissing = 0;
  let turnsInserted = 0;
  let turnsSkipped = 0;
  const turnsByStatus = {};
  const insertedKeys = [];
  const runSessions = () => {
  for (const sessionId of sessionIds) {
    const existing = new Set(selectAll(database,
      "SELECT turn_id FROM session_turns WHERE session_id = ?", [sessionId])
      .map((row) => row.turn_id));
    const missing = selectAll(database,
      "SELECT turn_id, MAX(binding_id) AS binding_id FROM session_items WHERE session_id = ? GROUP BY turn_id",
      [sessionId]).filter((row) => !existing.has(row.turn_id));
    if (missing.length === 0) continue;
    const session = selectAll(database, "SELECT status FROM sessions WHERE id = ?", [sessionId])[0];
    const activeTurn = selectAll(database,
      "SELECT 1 AS active FROM session_turns WHERE session_id = ? AND execution_status IN ('idle','running','blocked') LIMIT 1",
      [sessionId]).length > 0;
    const fallbackStatus = activeTurn ? null : terminalTurnStatus(session?.status);
    const missingIds = new Set(missing.map((row) => row.turn_id));
    const bindingByTurn = new Map(missing.map((row) => [row.turn_id, row.binding_id ?? null]));
    const sessionBinding = missing.find((row) => row.binding_id)?.binding_id
      ?? selectAll(database, "SELECT binding_id FROM session_turns WHERE session_id = ? LIMIT 1", [sessionId])[0]?.binding_id
      ?? null;
    const rows = selectAll(database,
      `SELECT id, turn_id, turn_status, type, presentation_role, created_at, binding_id
       FROM session_items WHERE session_id = ? ORDER BY created_at ASC, id ASC`, [sessionId]);
    const derived = deriveSessionTurnsFromItems(rows.map((row) => ({
      id: row.id,
      turnId: row.turn_id,
      turnStatus: row.turn_status,
      type: row.type,
      presentationRole: row.presentation_role,
      createdAt: row.created_at
    })), { fallbackStatus });
    // The restored Turn that would become the Session's latest decides what the
    // Session reports. When it contradicts the Session's own terminal outcome,
    // two claims disagree and neither is provably right: leave the gap instead
    // of silently turning a failed Session into a completed one.
    const latestExisting = selectAll(database,
      "SELECT updated_at FROM session_turns WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      [sessionId])[0] ?? null;
    const derivedLast = derived.at(-1) ?? null;
    const becomesLatest = Boolean(derivedLast) && !activeTurn
      && (!latestExisting || String(derivedLast.endedAt ?? "") > String(latestExisting.updated_at ?? ""));
    const sessionTerminal = terminalTurnStatus(session?.status);
    if (becomesLatest && sessionTerminal && derivedLast.executionStatus !== sessionTerminal) {
      turnsMissing += missing.length;
      turnsSkipped += missing.length;
      sessionsWithGaps.push({
        sessionId,
        status: session?.status ?? null,
        conflict: `${derivedLast.executionStatus} != ${sessionTerminal}`,
        turnsMissing: missing.length,
        turnsRestored: 0
      });
      continue;
    }
    const turns = derived.filter((turn) => missingIds.has(turn.turnId));
    let inserted = 0;
    for (const turn of turns) {
      const bindingId = bindingByTurn.get(turn.turnId) ?? sessionBinding;
      if (!bindingId) continue;
      if (apply) {
        store.upsertSessionTurn({
          sessionId,
          bindingId,
          routingVersion: 0,
          ...turn,
          updatedAt: turn.endedAt ?? new Date().toISOString()
        });
        insertedKeys.push({ sessionId, bindingId, turnId: turn.turnId });
      }
      inserted += 1;
      turnsByStatus[turn.executionStatus] = (turnsByStatus[turn.executionStatus] ?? 0) + 1;
    }
    turnsMissing += missing.length;
    turnsInserted += inserted;
    turnsSkipped += missing.length - inserted;
    if (inserted > 0 || missing.length > 0) {
      sessionsWithGaps.push({
        sessionId,
        status: session?.status ?? null,
        fallbackStatus,
        turnsMissing: missing.length,
        turnsRestored: inserted
      });
    }
  }
  };
  // One transaction so a mid-run failure cannot leave half a Session's Turns
  // behind, and so 8k rows do not each pay their own fsync on the data disk.
  if (apply && typeof store?.runInTransaction === "function") store.runInTransaction(runSessions);
  else runSessions();
  return { sessionsScanned: sessionIds.length, sessionsWithGaps, turnsMissing, turnsInserted, turnsSkipped, turnsByStatus, insertedKeys };
}

function summarize(gaps) {
  return {
    mode: args.apply ? "apply" : "scan",
    sessionsScanned: gaps.sessionsScanned,
    sessionsWithGaps: gaps.sessionsWithGaps.length,
    turnsMissing: gaps.turnsMissing,
    turnsInserted: gaps.turnsInserted,
    turnsSkipped: gaps.turnsSkipped,
    turnsByStatus: gaps.turnsByStatus,
    topGaps: gaps.sessionsWithGaps
      .sort((left, right) => right.turnsMissing - left.turnsMissing)
      .slice(0, 10)
  };
}

function selectAll(handle, sql, params = []) {
  if (typeof handle?.selectAll === "function") return handle.selectAll(sql, params) ?? [];
  const statement = handle.prepare(sql);
  try {
    return statement.all(...params) ?? [];
  } finally {
    statement.close?.();
  }
}

function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function parseArgs(argv) {  const parsed = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--apply") { parsed.apply = true; continue; }
    if (token === "--db") { parsed.dbPath = argv[++index]; continue; }
    if (token === "--backup") { parsed.backupPath = argv[++index]; continue; }
    if (token === "--rollback") { parsed.rollbackPath = argv[++index]; continue; }
    if (token === "--report") { parsed.reportPath = argv[++index]; continue; }
    fail(`Unknown argument: ${token}`);
  }
  return parsed;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

import { isMainThread } from "node:worker_threads";
import { backup, DatabaseSync } from "node:sqlite";
import { access, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";

const SESSION_PATH_MARKER = `${sep}sessions${sep}`;

export async function readRolloutPath({ statePath, threadId }) {
  requireWorker();
  if (!await exists(statePath)) return { path: null };
  const database = open(statePath, true);
  try {
    return { path: missingSchema(database) ? null : database.prepare("SELECT rollout_path FROM threads WHERE id=?").get(threadId)?.rollout_path ?? null };
  } finally { database.close(); }
}

export async function repairRelocatedRollouts({statePath,runtimeHome}) {
  requireWorker();
  if (!await exists(statePath)) return emptyResult(statePath,"state_database_missing");
  let database;
  try {
    database = open(statePath,true);
    const missing = missingSchema(database);
    if (missing) return emptyResult(statePath,missing);
    // Finish the SQLite statement before asynchronous filesystem checks. No
    // transaction or statement iterator spans an await.
    const rows = database.prepare("SELECT id, rollout_path FROM threads").all();
    const repairs = [];
    for (const row of rows) {
      const candidate = await relocatedCandidate(runtimeHome,row);
      if (candidate) repairs.push({id:row.id,from:row.rollout_path,to:candidate});
    }
    database.close(); database = null;
    if (!repairs.length) return {...emptyResult(statePath,null),checked:true};
    assertBoundedResult(repairs);
    database = open(statePath,false);
    commitRepairs(database,repairs);
    return {statePath,checked:true,repairedCount:repairs.length,repairs};
  } catch (cause) {
    if (cause?.code?.startsWith("CODEX_")) throw cause;
    throw repairError("CODEX_ROLLOUT_PATH_REPAIR_FAILED",
      `Codex rollout path recovery failed for ${statePath}: ${cause?.message ?? cause}`);
  } finally { database?.close(); }
}

export async function repairMigratedRollouts({statePath,runtimeHome}) {
  requireWorker();
  let database;
  let backupPath;
  try {
    database = open(statePath,true);
    if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw repairError("CODEX_STATE_INTEGRITY_FAILED",`Codex state database failed integrity verification: ${statePath}`);
    }
    if (missingSchema(database)) return {repairedCount:0,backups:[]};
    const repairs = [];
    const rows = database.prepare("SELECT id, rollout_path FROM threads").all();
    for (const row of rows) {
      const target = migratedCandidate(row.rollout_path,runtimeHome);
      // This startup compatibility repair has always skipped inaccessible
      // targets. The explicit relocation repair below reports access errors.
      if (target && await isFile(target).catch(() => false)) repairs.push({id:row.id,from:row.rollout_path,to:target});
    }
    if (!repairs.length) return {repairedCount:0,backups:[]};
    backupPath = `${statePath}.corptie-pre-path-rebase-${Date.now()}-${randomUUID()}.bak`;
    try { await backup(database,backupPath); }
    catch (error) { await rm(backupPath,{force:true}).catch(() => {}); throw error; }
    database.close(); database = null;
    database = open(statePath,false);
    // The backup may yield. Revalidate every expected path only after acquiring
    // the write lock; a concurrent Provider edit aborts the whole command.
    commitRepairs(database,repairs);
    return {repairedCount:repairs.length,backups:[backupPath]};
  } catch (cause) {
    const error = cause?.code?.startsWith("CODEX_") ? cause
      : repairError("CODEX_STATE_REPAIR_FAILED",`Codex state database repair failed for ${statePath}: ${cause?.message ?? cause}`);
    if (backupPath) error.backupPath = backupPath;
    throw error;
  } finally { database?.close(); }
}

// The retry schedule is currently available only in the managed runtime's diagnostic store.
export function readCapacityRetry({statePath, threadId, turnId, dispatchedAt}) {
  requireWorker();
  let db;
  try {
    db = new DatabaseSync(statePath, {readOnly: true});
    if (!turnId && Number.isFinite(dispatchedAt)) {
      // ACP assigns a local turn ID. Resolve the native ID from the first
      // turn_input submitted on this thread after this prompt was dispatched.
      const seconds = Math.floor(dispatchedAt / 1000);
      const submission = db.prepare(`SELECT substr(feedback_log_body,1,800) AS detail FROM logs
        WHERE thread_id=? AND (ts,ts_nanos)>=(?,?) AND target='codex_core::session::handlers'
          AND instr(substr(feedback_log_body,1,800),'operation="turn_input"')>0
        ORDER BY ts,ts_nanos,id LIMIT 1`).get(threadId, seconds, (dispatchedAt % 1000) * 1e6);
      turnId = submission?.detail.match(/submission_id=([^ ]+) operation="turn_input"/)?.[1];
    }
    if (!turnId) return null;
    const row = db.prepare(`SELECT ts, substr(feedback_log_body,-600) AS detail FROM logs
      WHERE thread_id=? AND ts>=? AND target='codex_core::responses_retry' AND level='WARN'
      ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1`).get(threadId, Math.floor(Date.now()/1000)-3600);
    if (!row) return null;
    const match = row.detail.match(/retrying sampling request \((\d+)\/(\d+) in ([\d.]+)s\).*?turn_id=([^ ]+).*?sampling_error=(Selected model is at capacity|[^\n]*?\b429 Too Many Requests)/i);
    if (!match || match[4] !== turnId) return null;
    const retryAt = row.ts * 1000 + Number(match[3]) * 1000;
    if (!Number.isFinite(retryAt) || retryAt <= Date.now()) return null;
    return { ...(/429 Too Many Requests/i.test(match[5]) ? { code: "MODEL_RATE_LIMITED" } : {}), attempt: Number(match[1]), maximum: Number(match[2]), retryAt: new Date(retryAt).toISOString() };
  } catch {
    return null; // Older runtimes may omit or rotate this optional log.
  } finally { db?.close(); }
}

function open(path,readOnly) {
  const database = new DatabaseSync(path,{readOnly});
  database.exec("PRAGMA busy_timeout=5000");
  return database;
}
function missingSchema(database) {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='threads'").get()) return "threads_table_missing";
  const columns = new Set(database.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
  return columns.has("id") && columns.has("rollout_path") ? null : "rollout_columns_missing";
}
function commitRepairs(database,repairs) {
  let began = false;
  try {
    database.exec("BEGIN IMMEDIATE"); began = true;
    if (missingSchema(database)) throw repairError("CODEX_ROLLOUT_PATH_REPAIR_CONFLICT","Codex rollout schema changed before repair.");
    const update = database.prepare("UPDATE threads SET rollout_path=? WHERE id=? AND rollout_path=?");
    for (const repair of repairs) {
      if (Number(update.run(repair.to,repair.id,repair.from).changes) !== 1) {
        throw repairError("CODEX_ROLLOUT_PATH_REPAIR_CONFLICT",`Codex rollout path changed while repairing thread ${repair.id}.`);
      }
    }
    database.exec("COMMIT"); began = false;
  } catch (error) {
    if (began) {
      try { database.exec("ROLLBACK"); }
      catch { throw Object.assign(error,{code:"CODEX_STATE_OPERATION_OUTCOME_UNKNOWN",outcome:"unknown"}); }
    }
    error.outcome = "not_committed";
    throw error;
  }
}
async function relocatedCandidate(runtimeHome,row) {
  if (typeof row?.id !== "string" || !row.id.trim() || typeof row?.rollout_path !== "string" || !row.rollout_path.trim()) return null;
  const previous = resolve(row.rollout_path);
  if (await exists(previous)) return null;
  const normalized = normalize(previous), markerIndex = normalized.lastIndexOf(SESSION_PATH_MARKER);
  if (markerIndex < 0) return null;
  const suffix = normalized.slice(markerIndex+SESSION_PATH_MARKER.length);
  if (!suffix || suffix.split(sep).includes("..")) return null;
  const sessionsRoot = resolve(runtimeHome,"sessions"), candidate = resolve(sessionsRoot,suffix);
  if (!descendant(sessionsRoot,candidate) || !candidate.includes(row.id)) return null;
  return await isFile(candidate) ? candidate : null;
}
function migratedCandidate(value,runtimeHome) {
  if (typeof value !== "string" || !value.trim()) return null;
  const current = resolve(value);
  if (descendant(runtimeHome,current)) return null;
  const normalized = current.split(sep).join("/");
  const match = /\/runtimes\/(?:codex|codex-accounts)\/.*?(sessions|archived_sessions)\//.exec(normalized);
  if (!match) return null;
  const suffix = normalized.slice(match.index+match[0].length-match[1].length-1);
  const target = resolve(runtimeHome,suffix);
  return descendant(runtimeHome,target) ? target : null;
}
function descendant(root,path) {
  const child = relative(resolve(root),resolve(path));
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
async function exists(path) {
  try { await access(path); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function isFile(path) {
  try { return (await stat(path)).isFile(); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
function emptyResult(statePath,skippedReason) { return {statePath,checked:false,repairedCount:0,repairs:[],skippedReason}; }
function repairError(code,message) { return Object.assign(new Error(message),{code,outcome:"not_committed"}); }
function requireWorker() { if (isMainThread) throw repairError("DATABASE_WORKER_REQUIRED","Codex state maintenance requires its database Worker."); }
function assertBoundedResult(repairs) {
  if (Buffer.byteLength(JSON.stringify(repairs)) > 8*1024*1024) {
    throw repairError("CODEX_STATE_RESULT_TOO_LARGE","Codex rollout repair exceeds its bounded response size.");
  }
}

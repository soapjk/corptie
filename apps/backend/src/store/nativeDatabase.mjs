import { isMailboxTimelineInput } from "../application/mailboxTimelinePolicy.mjs";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { queryCallerSource, SqliteQueryObservability } from "./queryObservability.mjs";
import { quickMessageContribution } from "../application/quickMessageRecommendations.mjs";

import { preferenceRule } from "../application/preferenceSelection.mjs";

export class NativeDatabase {
  constructor(path, options = {}) {
    this.path = path;
    this.readOnly = options.readOnly === true;
    try { this.database = new DatabaseSync(path, { readOnly: options.readOnly === true }); }
    catch (error) { throw withDatabasePath(error, path); }
    this.database.function("corptie_quick_message_eligible_v1", { deterministic: true },
      (type, text, status, presentation_role, raw_metadata_json) =>
        quickMessageContribution({ type, text, status, presentation_role, raw_metadata_json }) == null ? 0 : 1);
    this.database.function("corptie_preference_rule_v1", { deterministic: true },
      (content, source, auto, mode, structured, keywords) => JSON.stringify(preferenceRule(content, source, auto, mode, structured, keywords)));
    this.database.function("corptie_mailbox_input", (id,sessionId,rawMetadataJSON) =>
      Number(isMailboxTimelineInput({id,sessionId,rawMetadataJSON,type:"userMessage"}, (sql,args) => this.get(sql,args))));
    this.rowsModified = 0;
    this.observability = new SqliteQueryObservability();
    this.writeBlocked = false;
  }

  measure(sql, source, operation, action) {
    try { return this.observability.measure(sql, source, operation, action); }
    catch (error) { throw withDatabasePath(error, this.path); }
  }

  run(sql, params = []) {
    if (this.writeBlocked && isMutatingSQL(sql)) {
      const error = new Error("Persistent writes are paused while the data root is being migrated.");
      error.code = "DATA_ROOT_MIGRATION_IN_PROGRESS";
      error.statusCode = 503;
      throw error;
    }
    return this.measure(sql, queryCallerSource(), "run", () => {
      const bindings = normalizeSqliteBindings(params);
      if (bindings.length > 0) {
        const result = this.database.prepare(sql).run(...bindings);
        this.rowsModified = Number(result.changes);
        return;
      }

      this.database.exec(sql);
      const result = this.database.prepare("SELECT changes() AS changes").get();
      this.rowsModified = Number(result?.changes ?? 0);
    });
  }

  setWriteBlocked(blocked) {
    this.writeBlocked = blocked === true;
  }

  all(sql, params = [], source = "unknown") {
    return this.measure(sql, source, "selectAll", ({ addRows }) => {
      const rows = this.database.prepare(sql).all(...normalizeSqliteBindings(params));
      for (const row of rows) normalizeSqliteRowPrototype(row);
      addRows(rows);
      return rows;
    });
  }

  get(sql, params = [], source = "unknown") {
    return this.measure(sql, source, "selectOne", ({ addRow }) => {
      const row = this.database.prepare(sql).get(...normalizeSqliteBindings(params)) ?? null;
      if (row) {
        normalizeSqliteRowPrototype(row);
        addRow(row);
      }
      return row;
    });
  }

  *iterate(sql, params = [], source = "unknown") {
    const startedAt = performance.now();
    let rowCount = 0;
    let estimatedResultBytes = 0;
    let iterator;
    try { iterator = this.database.prepare(sql).iterate(...normalizeSqliteBindings(params)); }
    catch (error) { throw withDatabasePath(error, this.path); }
    try {
      for (const row of iterator) {
        normalizeSqliteRowPrototype(row);
        rowCount += 1;
        estimatedResultBytes += estimateSqliteRowBytes(row);
        yield row;
      }
    } catch (error) {
      throw withDatabasePath(error, this.path);
    } finally {
      iterator.return?.();
      this.observability.record({
        sql,
        source,
        operation: "iterate",
        durationMilliseconds: performance.now() - startedAt,
        rowCount,
        estimatedResultBytes
      });
    }
  }

  queryMetrics(options = {}) {
    return this.observability.snapshot(options);
  }

  resetEventLoopDelayMetrics() {
    this.observability.resetEventLoopDelay();
  }

  getRowsModified() {
    return this.rowsModified;
  }

  checkpoint(mode = "PASSIVE") {
    // A read-only handle cannot checkpoint, and must not be made to fail when
    // its owner closes it.
    if (this.readOnly) return null;
    // The previous `exec` threw the result away, so a checkpoint that kept
    // giving up on a reader (and let the WAL grow without bound) looked exactly
    // like a successful one. Return the counters and let callers decide.
    const row = this.database.prepare(`PRAGMA wal_checkpoint(${mode})`).get() ?? {};
    return {
      busy: Number(row.busy ?? 0),
      log: Number(row.log ?? 0),
      checkpointed: Number(row.checkpointed ?? 0)
    };
  }

  close() {
    this.observability.close();
    this.database.close();
  }
}

function estimateSqliteRowBytes(row) {
  let bytes = 0;
  for (const [key, value] of Object.entries(row ?? {})) {
    bytes += Buffer.byteLength(key);
    if (typeof value === "string") bytes += Buffer.byteLength(value);
    else if (value instanceof Uint8Array) bytes += value.byteLength;
    else if (value != null) bytes += 8;
  }
  return bytes;
}

function normalizeSqliteRowPrototype(row) {
  // node:sqlite returns null-prototype records. Preserve the Store's historical
  // plain-object contract by mutating only the prototype; unlike `{ ...row }`,
  // this does not allocate or copy every column of every result row.
  if (Object.getPrototypeOf(row) === null) Object.setPrototypeOf(row, Object.prototype);
  return row;
}

function normalizeSqliteBindings(params) {
  return (Array.isArray(params) ? params : [params]).map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value;
  });
}

function isMutatingSQL(sql) {
  const normalized = String(sql ?? "").trim().replace(/^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, "").toUpperCase();
  return !/^(?:SELECT|PRAGMA\s+(?:TABLE_INFO|INDEX_LIST|INDEX_INFO|QUICK_CHECK|INTEGRITY_CHECK|FOREIGN_KEY_CHECK)|EXPLAIN)\b/.test(normalized);
}


// Preserve the original Error and stack; never log SQL text or bound values.
function withDatabasePath(error, path) {
  if (error && typeof error === "object") {
    try { Object.defineProperty(error, "databasePath", { value: path, configurable: true }); }
    catch { /* Diagnostics must not replace the original failure. */ }
  }
  return error;
}

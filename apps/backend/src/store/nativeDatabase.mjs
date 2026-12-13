import { openSessionWork } from "./sessionWork.mjs";
import { invalidateDatabaseQueries } from "./queryCache.mjs";
import { isSqliteLockError } from "../utils/sqliteLockError.mjs";
import { DatabaseSync, constants } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { queryCallerSource, SqliteQueryObservability } from "./queryObservability.mjs";


export class NativeDatabase {
  constructor(path, options = {}) {
    this.path = path;
    this.readOnly = options.readOnly === true;
    try { this.database = new DatabaseSync(path, { readOnly: options.readOnly === true }); }
    catch (error) { throw withDatabasePath(error, path); }
    try {
      // Concurrent Workers may encounter WAL recovery on the first schema
      // read, before configureStoreDatabase can run.
      this.database.exec("PRAGMA busy_timeout = 5000");
      this.sessionWorkTable = openSessionWork(this.database);
    } catch (error) { this.database.close(); throw withDatabasePath(error, path); }
    this.pendingTables = new Set();
    // SQLite reports table access when compiling each statement, including trigger bodies and nested views.
    // Observe dependencies only. Authorization stays in the Session contract.
    this.database.setAuthorizer?.((action, table, _column, database) => {
      if (database === "temp") return constants.SQLITE_OK;
      if (action === constants.SQLITE_READ) this.readTables?.add(table);
      if (action === constants.SQLITE_INSERT || action === constants.SQLITE_DELETE || action === constants.SQLITE_UPDATE) {
        this.writeTables?.add(table);
        if (!this.namedCommandActive) this.pendingTables.add(table);
      }
      return constants.SQLITE_OK;
    });
    this.rowsModified = 0;
    this.observability = new SqliteQueryObservability();
    this.writeBlocked = false;
  }

  trackDependencies() {
    this.readTables = new Set();
    this.writeTables = new Set();
  }

  dependencies(kind) {
    const tables = kind === "read" ? this.readTables : this.writeTables;
    if (!this.database.setAuthorizer || !tables || tables.has("sqlite_master") || tables.has("sqlite_schema")) return undefined;
    return [...tables];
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
    const result = this.measure(sql, queryCallerSource(), "run", () => {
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
    if (!this.readOnly && !this.namedCommandActive) {
      if (!/^\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql) && isMutatingSQL(sql)) this.pendingMutation = true;
      if (!this.database.isTransaction && this.pendingMutation) {
        this.pendingMutation = false;
        const rollback = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*;?\s*$/i.test(sql);
        if (!rollback && (this.pendingTables.size || !this.database.setAuthorizer)) {
          const tables = this.database.setAuthorizer && !this.pendingTables.has("sqlite_master") ? [...this.pendingTables] : undefined;
          invalidateDatabaseQueries(this.path, undefined, undefined, tables);
        }
        this.pendingTables.clear();
      }
    }
    return result;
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

  get inTransaction() { return this.database.isTransaction; }

  readVersion() {
    return this.get("PRAGMA data_version").data_version;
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
    try { if (isSqliteLockError(error)) error.storageBusy = true; } catch { /* Preserve driver errors. */ }
    try { Object.defineProperty(error, "databasePath", { value: path, configurable: true }); }
    catch { /* Diagnostics must not replace the original failure. */ }
  }
  return error;
}

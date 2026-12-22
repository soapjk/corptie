import { closeSync, openSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';

// The caller must hold the service maintenance lock and drain all writers.
// SQLite provides a consistent backup including committed WAL content.
export async function backupSessionOwnershipDatabase(db, destination) {
  if (!destination) throw new Error('BACKUP_DESTINATION_MUST_BE_NEW');
  try { closeSync(openSync(destination, 'wx', 0o600)); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('BACKUP_DESTINATION_MUST_BE_NEW');
    throw error;
  }
  // A page backup preserves session_items.rowid, including holes used by
  // timeline, quick-message and search cursors. VACUUM may renumber them.
  await backup(db, destination);
  return { destination, createdAt: new Date().toISOString() };
}

// Full forward recovery preserves updates, tombstones/deletes and schema changes,
// including tables unknown to this migration. Restore to a NEW database path;
// the pre-cutover backup and the failed database are never overwritten. Run with
// writers drained. Recovery must use the matching/newer application version,
// never an older binary that cannot understand the checkpoint schema.
export async function createSessionRecoveryCheckpoint(db, checkpointPath) {
  const backup = await backupSessionOwnershipDatabase(db, checkpointPath);
  const checkpoint = new DatabaseSync(checkpointPath, { readOnly: true });
  try {
    const integrity = checkpoint.prepare('PRAGMA integrity_check').all();
    if (integrity.some(row => Object.values(row)[0] !== 'ok')) throw new Error('RECOVERY_CHECKPOINT_INTEGRITY_FAILURE');
    if (checkpoint.prepare('PRAGMA foreign_key_check').all().length) throw new Error('RECOVERY_CHECKPOINT_FOREIGN_KEY_FAILURE');
    return { ...backup, fingerprint: ownershipDataFingerprint(checkpoint),
      schemaHash: sessionOwnershipMeasurementConditions(checkpoint).schemaHash,
      recoveryMode: 'forward-full-checkpoint' };
  } finally { checkpoint.close(); }
}

export async function restoreSessionRecoveryCheckpoint({ checkpointPath, destination, expectedFingerprint }) {
  if (!expectedFingerprint) throw new Error('RECOVERY_CHECKPOINT_RECEIPT_REQUIRED');
  const checkpoint = new DatabaseSync(checkpointPath, { readOnly: true });
  try {
    if (ownershipDataFingerprint(checkpoint) !== expectedFingerprint) throw new Error('RECOVERY_CHECKPOINT_CHANGED');
    await backupSessionOwnershipDatabase(checkpoint, destination);
  } finally { checkpoint.close(); }
  const restored = new DatabaseSync(destination, { readOnly: true });
  try {
    if (ownershipDataFingerprint(restored) !== expectedFingerprint) throw new Error('RECOVERY_RESTORE_MISMATCH');
    return { destination, fingerprint: expectedFingerprint, recoveryMode: 'forward-full-checkpoint' };
  } finally { restored.close(); }
}

export function sessionOwnershipMeasurementConditions(db) {
  return {
    sqliteVersion: db.prepare('SELECT sqlite_version() AS version').get().version,
    pragmas: Object.fromEntries(['page_size', 'cache_size', 'journal_mode', 'synchronous']
      .map(name => [name, db.prepare(`PRAGMA ${name}`).get()])),
    counts: Object.fromEntries(['logical_sessions', 'sessions', 'session_items', 'session_events']
      .map(name => [name, db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get().count])),
    schemaHash: createHash('sha256').update(JSON.stringify(db.prepare(
      'SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all())).digest('hex'),
    cacheProtocol: 'Use identical immutable database copies, page sizes and cursor values; report cold and warm runs separately.',
    scenarios: ['session-open', 'history-page', 'stream-increment'],
  };
}

// Fail closed rather than restore an older snapshot over newly accepted data.
// A post-cutover database is retained as the recovery source until a complete
// reverse adapter for every new business table is available.
export function assertSnapshotRestoreSafe({ baseline, current }) {
  if (baseline !== current) throw new Error('RESTORE_REQUIRES_NEW_DATA_RECONCILIATION');
}

export function ownershipDataFingerprint(db) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()));
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    hash.update(name);
    // Stream in primary-key order, retaining the physical item cursor as data.
    const columns = name === 'session_items' ? 'rowid AS timeline_rowid,*' : '*';
    const order = db.prepare(`PRAGMA table_info(${quoted})`).all().filter(c => c.pk)
      .sort((a,b) => a.pk-b.pk).map(c => '"' + c.name.replaceAll('"','""') + '"');
    const query = db.prepare(`SELECT ${columns} FROM ${quoted} ORDER BY ${order.join(',') || 'rowid'}`);
    query.setReadBigInts(true);
    for (const row of query.iterate()) hash.update(JSON.stringify(row,
      (_, value) => typeof value === 'bigint' ? String(value) : value) + '\n');
  }
  return hash.digest('hex');
}

// Three-way additive recovery rehearsal on disposable copies. baseline is a
// snapshot immediately AFTER migration; current includes subsequent writes;
// destination is a fresh restored backup. Never invoke on the serving database.
// Updates/deletes and schema differences require a business-specific reverse
// adapter and are rejected atomically, not silently discarded.
export function replayRecoveryAdditions({ baseline, current, destination, tables }) {
  if (!Array.isArray(tables) || tables.length === 0 || new Set(tables).size !== tables.length)
    throw new Error('RECOVERY_TABLE_MANIFEST_REQUIRED');
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  const serialize = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? String(item) : item);
  const plans = [];
  const projection = table => table === 'session_items' ? 'rowid,*' : '*';
  const tableNames = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  if (serialize(tableNames(baseline)) !== serialize(tableNames(current))) throw new Error('RECOVERY_SCHEMA_ADAPTER_REQUIRED');
  for (const table of tableNames(current)) {
    if (tables.includes(table)) continue;
    const rows = db => db.prepare(`SELECT ${projection(table)} FROM ${quote(table)}`).all().map(serialize).sort();
    if (serialize(rows(baseline)) !== serialize(rows(current))) throw new Error(`RECOVERY_UNLISTED_TABLE_CHANGED:${table}`);
  }
  for (const table of tables) {
    if (typeof table !== 'string' || !/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('INVALID_RECOVERY_TABLE');
    const tableName = quote(table);
    const schema = db => db.prepare(`PRAGMA table_info(${tableName})`).all();
    const columns = schema(baseline);
    if (!columns.length || serialize(columns) !== serialize(schema(current)) || serialize(columns) !== serialize(schema(destination)))
      throw new Error(`RECOVERY_SCHEMA_ADAPTER_REQUIRED:${table}`);
    const keys = columns.filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => c.name);
    if (!keys.length) throw new Error(`RECOVERY_PRIMARY_KEY_REQUIRED:${table}`);
    const key = row => serialize(keys.map(k => row[k]));
    const read = db => new Map(db.prepare(`SELECT ${projection(table)} FROM ${tableName}`).all().map(row => [key(row), row]));
    const before = read(baseline), after = read(current), restored = read(destination);
    for (const [id, row] of before) {
      if (!after.has(id) || serialize(after.get(id)) !== serialize(row))
        throw new Error(`RECOVERY_UPDATE_DELETE_ADAPTER_REQUIRED:${table}:${id}`);
    }
    for (const [id, row] of after) {
      if (before.has(id)) continue;
      if (restored.has(id)) {
        if (serialize(restored.get(id)) !== serialize(row)) throw new Error(`RECOVERY_ID_CONFLICT:${table}:${id}`);
        continue;
      }
      const names = columns.map(c => c.name);
      if (table === 'session_items') names.unshift('rowid');
      plans.push({ tableName, columns: names, row });
    }
  }
  destination.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
  try {
    for (const { tableName, columns, row } of plans) {
      destination.prepare(`INSERT INTO ${tableName} (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
        .run(...columns.map(c => row[c]));
    }
    if (destination.prepare('PRAGMA foreign_key_check').all().length) throw new Error('RECOVERY_FOREIGN_KEY_FAILURE');
    destination.exec('COMMIT');
  } catch (error) { destination.exec('ROLLBACK'); throw error; }
  return { inserted: plans.length, tables, limitation: 'Additions only, identical schemas, explicit table manifest; not a complete runtime rollback.' };
}

import { randomUUID } from 'node:crypto';
import { inspectSessionReferenceColumns } from './sessionOwnershipCutover.mjs';
import { installSessionOwnershipSchema } from './migrations/sessionOwnershipSchema.mjs';
import { planArtifactOwnership, migrateSessionArtifactOwnership } from './sessionArtifactOwnershipMigration.mjs';

const quote = name => '"' + name.replaceAll('"','""') + '"';
const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(r => r.name));
const exists = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

// Read the same transaction snapshot as the conversion. Never infer an owner
// from current_session_id, activity time, or the order of rows.
export function buildSessionMigrationMap(db) {
  const issues = [], byTask = new Map(), owners = new Map();
  const tasks = new Map(db.prepare('SELECT * FROM tasks').all().map(t => [t.id,t]));
  const origins = exists(db,'task_creation_origins') ? new Map(db.prepare(
    'SELECT task_id,creator_session_id FROM task_creation_origins').all().map(t => [t.task_id,t.creator_session_id])) : new Map();
  const routes = new Map();
  for (const l of db.prepare('SELECT * FROM logical_sessions').iterate()) {
    if (!l.legacy_session_id || routes.has(l.legacy_session_id)) issues.push({code:'INVALID_ROUTE',id:l.logical_session_id});
    routes.set(l.legacy_session_id,l);
  }
  const rows = db.prepare('SELECT * FROM sessions').all();
  const ids = new Set(rows.map(s => s.id));
  for (const s of rows) {
    const l = routes.get(s.id);
    routes.delete(s.id);
    if (!l && !s.deleted_at) issues.push({code:'MISSING_ACTIVE_ROUTE',id:s.id});
    s.logical = l?.logical_session_id ?? 'logical:' + randomUUID();
    s.route = l;
    s.deleted_at ??= l?.deleted_at;
    if (owners.has(s.logical) || (ids.has(s.logical) && s.logical !== s.id))
      issues.push({code:'SESSION_ID_COLLISION',id:s.id});
    owners.set(s.logical,s);
    const task = tasks.get(s.task_id);
    if ((task && task.project_id !== s.project_id) || (l?.project_id && l.project_id !== s.project_id))
      issues.push({code:'PROJECT_MISMATCH',id:s.id});
    if (task) {
      if (!byTask.has(task.id)) byTask.set(task.id,[]);
      byTask.get(task.id).push(s);
    }
    s.task = task;
  }
  for (const l of routes.values()) issues.push({code:'MISSING_SESSION',id:l.logical_session_id});
  for (const s of rows) {
    const parent = s.task?.parent_task_id;
    s.parent = s.route?.parent_logical_session_id ?? null;
    if (parent && !s.parent) {
      const candidates = byTask.get(parent) ?? [];
      const origin = origins.get(s.task_id) ?? s.task.created_by_session_id;
      const matches = candidates.length === 1 ? candidates : candidates.filter(p => origin === p.id || origin === p.logical);
      if (matches.length === 1) s.parent = matches[0].logical;
      else issues.push({code:'PARENT_UNRESOLVED',id:s.id,parent,candidates:candidates.map(p => p.logical)});
    }
    if (s.parent) {
      const p = owners.get(s.parent);
      if (!p || p.project_id !== s.project_id || (parent && p.task_id !== parent) || (!s.deleted_at && p.deleted_at))
        issues.push({code:'INVALID_PARENT',id:s.id,parent:s.parent});
    }
  }
  const artifacts = planArtifactOwnership(db,byTask,issues);
  return {rows,artifacts,issues};
}

function populateOwners(db, rows) {
  db.exec('CREATE TEMP TABLE session_rekey(source TEXT PRIMARY KEY, target TEXT UNIQUE NOT NULL) WITHOUT ROWID');
  const add = db.prepare('INSERT INTO temp.session_rekey VALUES(?,?)');
  const insert = db.prepare(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,created_at,updated_at,deleted_at)
    VALUES(?,?,?,?,?)`);
  const update = db.prepare(`UPDATE logical_sessions SET project_id=?,title=?,lifecycle_state=?,session_kind=?,
    priority=?,role_id=?,auto_title_enabled=?,coordination_enabled=?,parent_logical_session_id=?,deleted_at=?,
    archived=?,pinned=? WHERE logical_session_id=?`);
  for (const s of rows) {
    const t = s.task, l = s.route;
    add.run(s.id,s.logical);
    if (!l) insert.run(s.logical,s.id,s.created_at,s.updated_at,s.deleted_at);
    update.run(s.project_id,s.title,l?.lifecycle_state ?? t?.lifecycle_state ?? 'in_progress',s.session_kind,
      t?.priority ?? l?.priority ?? 'medium',l?.role_id ?? s.agent_id ?? t?.main_agent_id ?? null,
      t?.auto_title_enabled ?? l?.auto_title_enabled ?? 1,t?.coordination_enabled ?? l?.coordination_enabled ?? 0,
      s.parent,s.deleted_at ?? null,s.archived ?? l?.archived ?? 0,s.pinned ?? l?.pinned ?? 0,s.logical);
    if (!t && s.task_id) db.prepare('UPDATE sessions SET task_id=NULL WHERE id=?').run(s.id);
    if (s.deleted_at) db.prepare('UPDATE sessions SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(s.deleted_at,s.id);
  }
}

export function migrateSessionReferences(db) {
  const counts = {};
  const fields = inspectSessionReferenceColumns(db);
  fields.push({tableName:'sessions',columnName:'id',referencedTable:'sessions'});
  for (const {tableName:table,columnName:column,referencedTable} of fields) {
    if (table === 'logical_sessions' || column === 'legacy_session_id' || referencedTable === 'logical_sessions') continue;
    if (referencedTable !== 'sessions' && (!/(^|_)session(_[ab])?_id$/.test(column) || /(^|_)(provider|logical)_session_id$/.test(column))) continue;
    const name = quote(table), field = quote(column);
    const timeline = ['session_events','session_items'].includes(table) && column === 'session_id';
    if (timeline) {
      if (!columns(db,table).has('logical_session_id')) db.exec(`ALTER TABLE ${name} ADD COLUMN logical_session_id TEXT`);
      if (db.prepare(`SELECT 1 FROM ${name} t LEFT JOIN temp.session_rekey m ON t.session_id=m.source
        WHERE m.target IS NULL OR (t.logical_session_id IS NOT NULL AND t.logical_session_id<>m.target) LIMIT 1`).get())
        throw new Error('TIMELINE_OWNER_CONFLICT:' + table);
    }
    const logKey = column === 'session_id' && (table === 'session_logs' ? 'id' : table === 'session_events' ? 'log_id' : null);
    const logAssignment = logKey && columns(db,table).has(logKey)
      ? `,${logKey}=CASE WHEN r.${logKey}='log:'||m.source THEN 'log:'||m.target ELSE r.${logKey} END` : '';
    counts[table+'.'+column] = db.prepare(`UPDATE ${name} AS r SET ${field}=m.target${logAssignment}
      ${timeline ? ',logical_session_id=m.target' : ''} FROM temp.session_rekey m
      WHERE r.${field}=m.source ${timeline ? '' : 'AND m.source<>m.target'}`).run().changes;
  }
  // Only transform live command targets. Audit, message and provider payloads
  // remain verbatim, including text that happens to resemble an ID.
  if (exists(db,'task_deletion_operations')) {
    const change = db.prepare(`UPDATE task_deletion_operations SET input_json=json_set(input_json,
      '$.target.sessionIds',json(?)) WHERE operation_id=?`);
    const targets = new Map(db.prepare('SELECT source,target FROM temp.session_rekey').all().map(r=>[r.source,r.target]));
    for (const row of db.prepare(`SELECT operation_id,input_json FROM task_deletion_operations
      WHERE state IN ('queued','running','failed')`).all()) {
      const ids = JSON.parse(row.input_json).target?.sessionIds;
      if (!ids) continue;
      const next = ids.map(id => targets.get(id) ?? id).sort();
      if (ids.some((id,i)=>id!==next[i])) change.run(JSON.stringify(next),row.operation_id);
    }
  }
  return counts;
}

// Rebuild only the two tables with legacy UNIQUE / FK constraints. Keep the
// original constraints, explicit indexes and rowids on all other tables.
function removeLegacySessionIdentity(db) {
  for (const table of ['logical_sessions','project_session_startup_operations']) {
    if (!exists(db,table)) continue;
    const schema = db.prepare('SELECT sql FROM sqlite_schema WHERE name=? AND type=\'table\'').get(table).sql;
    const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type='index' AND sql IS NOT NULL").all(table);
    const removed = new Set(['legacy_session_id','historical_task_id','historical_parent_task_id','resource_id']);
    const keep = [...columns(db,table)].filter(c => !removed.has(c)).map(quote).join(',');
    const body = schema.slice(schema.indexOf('('))
      .replace(/\b(?:legacy_session_id|historical_task_id|historical_parent_task_id|resource_id)\s+TEXT(?:\s+UNIQUE)?\s*,/gi,'')
      .replace(/,\s*FOREIGN KEY\s*\(legacy_session_id\) REFERENCES sessions\(id\) ON DELETE RESTRICT/gi,'');
    if (/\b(?:legacy_session_id|historical_task_id|historical_parent_task_id|resource_id)\b/i.test(body))
      throw new Error('UNHANDLED_OWNERSHIP_SCHEMA:' + table);
    db.exec(`CREATE TABLE new_${table} ${body};
      INSERT INTO new_${table}(${keep}) SELECT ${keep} FROM ${table};
      DROP TABLE ${table}; ALTER TABLE new_${table} RENAME TO ${table}`);
    for (const {sql} of indexes) db.exec(sql);
  }
  db.exec('DROP TABLE IF EXISTS legacy_session_resolution; DROP TABLE IF EXISTS session_ownership_migration; DROP TABLE temp.session_rekey');
}

export function migrateSessionOwnership(db) {
  if (db.isTransaction) throw new Error('EXCLUSIVE_MIGRATION_CONNECTION_REQUIRED');
  const fk = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN EXCLUSIVE');
    if (!columns(db,'logical_sessions').has('legacy_session_id')) {
      db.exec('ROLLBACK');
      return {status:'already_migrated'};
    }
    const plan = buildSessionMigrationMap(db);
    if (exists(db,'project_session_startup_operations') && columns(db,'project_session_startup_operations').has('legacy_session_id')) {
      const mapped = new Map(plan.rows.map(s=>[s.id,s.logical]));
      for (const op of db.prepare('SELECT logical_session_id,legacy_session_id FROM project_session_startup_operations WHERE legacy_session_id IS NOT NULL').iterate()) {
        if (mapped.get(op.legacy_session_id) !== op.logical_session_id)
          plan.issues.push({code:'STARTUP_SESSION_CONFLICT',id:op.legacy_session_id});
      }
    }
    if (plan.issues.length) {
      db.exec('ROLLBACK');
      return {status:'blocked',issues:plan.issues};
    }
    const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY rowid").all();
    for (const {name} of triggers) db.exec('DROP TRIGGER '+quote(name));
    installSessionOwnershipSchema(db);
    db.exec('DROP TRIGGER logical_session_parent_insert; DROP TRIGGER logical_session_parent_update; DROP TRIGGER logical_session_metadata_projection');
    populateOwners(db,plan.rows);
    const counts = migrateSessionReferences(db);
    const artifacts = migrateSessionArtifactOwnership(db,plan.artifacts);
    removeLegacySessionIdentity(db);
    installSessionOwnershipSchema(db);
    for (const {name,sql} of triggers) {
      if (/^(logical_session_parent_|logical_session_metadata_projection|legacy_tasks_readonly_|legacy_session_resolution_readonly_)/.test(name)) continue;
      db.exec(sql.replace(/\blegacy_session_id\b/g,'logical_session_id'));
    }
    if (db.prepare(`SELECT 1 FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.logical_session_id
      WHERE s.id IS NULL OR s.deleted_at IS NOT l.deleted_at LIMIT 1`).get()) throw new Error('OWNER_VALIDATION_FAILED');
    if (db.prepare(`WITH RECURSIVE chain(id,parent) AS (SELECT logical_session_id,parent_logical_session_id FROM logical_sessions
      UNION SELECT c.id,p.parent_logical_session_id FROM chain c JOIN logical_sessions p ON p.logical_session_id=c.parent)
      SELECT 1 FROM chain WHERE id=parent LIMIT 1`).get()) throw new Error('SESSION_PARENT_CYCLE');
    const broken = db.prepare('PRAGMA foreign_key_check').get();
    if (broken) throw new Error('FOREIGN_KEY_FAILURE:'+broken.table+':'+broken.rowid);
    db.exec('COMMIT');
    return {status:'migrated',sessions:plan.rows.length,artifacts,counts};
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally { db.exec('PRAGMA foreign_keys='+fk); }
}

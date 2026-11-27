import { createHash } from "node:crypto";

const quote = name => '"' + name.replaceAll('"', '""') + '"';
const schemaName = name => name
  .replace(/(^|_)project_id$/g, "$1repository_id")
  .replace(/\bworks\b/g, "projects")
  .replace(/(^|_)works(?=_|$)/g, "$1projects")
  .replace(/(^|_)work(?=_(?:id|contributors|session|task|chat|browse|page|taxonomy)|$)/g, "$1project")
  .replace(/project_integration_/g, "repository_integration_");

function schemaSql(sql) {
  return sql.replace(/[a-zA-Z_][a-zA-Z_0-9]*/g, token => {
    if (token === "workChat") return "projectChat";
    if (token === "work_private") return "project_private";
    if (token === "projectId") return "repositoryId";
    if (token === "workId") return "projectId";
    return schemaName(token).replace(/(^|_)WORK(?=_|$)/g, "$1PROJECT");
  });
}

const jsonFields = new Map(Object.entries({
  workId: "projectId", projectId: "repositoryId", work_id: "project_id", project_id: "repository_id",
  targetWorkId: "targetProjectId", requesterWorkId: "requesterProjectId", works: "projects",
  projects: "repositories"
}));
const envelopeFields = new Set(("context scope metadata authorization source request result receipt payload allocation " +
  "actor session task tasks work works project projects artifact artifacts logicalSession startupCommand " +
  "resourceContext plan details target input binding operation items creation origin").split(" "));

// Single-pass inverse of `jsonFields`. A row was renamed exactly once, so one
// reverse lookup per key is exact. `repositoryId` is deliberately not reversed
// here: some receipts were already written with the newer `repositoryId` key and
// only had `workId` renamed, so the caller must not assume which shape it held.
const invertJsonFields = new Map(Object.entries({
  projectId: "workId", project_id: "work_id",
  targetProjectId: "targetWorkId", requesterProjectId: "requesterWorkId", projects: "works"
}));

// Only receipts old enough to predate `repositoryId` hold the repository under
// `projectId`; that spelling is restored only when the signature proves it.
const invertRepositoryFields = new Map(Object.entries({
  repositoryId: "projectId", repository_id: "project_id", repositories: "projects"
}));

function convertEnvelope(value) {
  if (Array.isArray(value)) return value.map(convertEnvelope);
  if (!value || typeof value !== "object") return value;
  const result = Object.create(null);
  for (const [key, original] of Object.entries(value)) {
    let field = jsonFields.get(key) ?? key;
    if (key === "project") field = "repository";
    // Agent queue events also have a work property containing an operation.
    if (key === "work" && !original?.taskId) field = "project";
    let item = envelopeFields.has(key) ? convertEnvelope(original) : original;
    if (["sessionKind", "session_kind"].includes(key) && item === "workChat") item = "projectChat";
    if (["ownerType", "targetType", "entityType", "scope", "artifactDisposition"].includes(key) && item === "work") item = "project";
    if (["type", "eventType"].includes(key)) {
      if (item === "WorkChanged") item = "ProjectChanged";
      if (item === "ProjectWorkspaceChanged") item = "RepositoryWorkspaceChanged";
      if (item === "ProjectDevelopmentServiceChanged") item = "RepositoryDevelopmentServiceChanged";
    }
    if (key === "visibility" && item === "work_private") item = "project_private";
    if (Object.hasOwn(result, field) && JSON.stringify(result[field]) !== JSON.stringify(item)) {
      throw new Error("PROJECT_MIGRATION_CONFLICT: " + field);
    }
    result[field] = item;
  }
  return result;
}

// Exact inverse of convertEnvelope. A signed envelope (a receipt whose sha256
// covers its own body) cannot be renamed in place without invalidating the
// signature, so the repair restores the original spelling instead of rewriting
// the hash every downstream reference already points at. Returns `null` when the
// rename would collide, which the caller must treat as "leave this row alone".
export function invertEnvelope(value, { restoreRepositoryKey = false } = {}) {
  if (Array.isArray(value)) return value.map(item => invertEnvelope(item, { restoreRepositoryKey }));
  if (!value || typeof value !== "object") return value;
  const result = Object.create(null);
  for (const [key, original] of Object.entries(value)) {
    let field = (restoreRepositoryKey ? invertRepositoryFields.get(key) : undefined) ?? invertJsonFields.get(key) ?? key;
    if (key === "repository") field = "project";
    if (key === "project" && !original?.taskId) field = "work";
    let item = envelopeFields.has(key) ? invertEnvelope(original, { restoreRepositoryKey }) : original;
    if (["sessionKind", "session_kind"].includes(key) && item === "projectChat") item = "workChat";
    if (["ownerType", "targetType", "entityType", "scope", "artifactDisposition"].includes(key) && item === "project") item = "work";
    if (["type", "eventType"].includes(key)) {
      if (item === "ProjectChanged") item = "WorkChanged";
      if (item === "RepositoryWorkspaceChanged") item = "ProjectWorkspaceChanged";
      if (item === "RepositoryDevelopmentServiceChanged") item = "ProjectDevelopmentServiceChanged";
    }
    if (key === "visibility" && item === "project_private") item = "work_private";
    if (Object.hasOwn(result, field) && JSON.stringify(result[field]) !== JSON.stringify(item)) return null;
    result[field] = item;
  }
  return result;
}

// Only host-owned envelopes are mutable. Provider transcripts, arbitrary user JSON,
// signed evidence, storage paths and opaque ID strings retain their original bytes.
const envelopeColumns = {
  tasks: ["creation_intent_json"],
  task_coordination_dispatches: ["request_json"],
  project_session_startup_operations: ["worktree_base_context_json", "allocation_json", "request_json", "result_json"],
  project_session_startup_bindings: ["activation_proof_json"],
  // project_session_startup_receipts.receipt_json is deliberately absent: the
  // receipt carries a sha256 over its own body, so renaming a key inside it
  // invalidates the signature every Worker Session validates at startup and the
  // Session can never start again. Signed blobs keep their original bytes; the
  // reader still accepts the legacy `workId` spelling.

  worktree_integration_jobs: ["details_json"],
  artifact_index_jobs: ["input_json"],
  artifact_ownership_operations: ["receipt_json"],
  artifact_patch_operations: ["receipt_json"],
  agent_operations: ["source_json"],
  event_outbox: ["payload_json"],
  coordination_requests: ["source_json", "dispatch_json"],
  message_deliveries: ["source_json"],
  artifact_mutation_plans: ["request_json", "result_json"],
  artifact_restore_plans: ["request_json", "result_json"],
  artifact_page_reservations: ["request_json"],
  session_mailbox_messages: ["authorization_json"],
  runtime_state: ["value_json"]
};

function migrateEnvelopes(db, table, columns, onProgress = null) {
  for (const field of envelopeColumns[table] ?? []) {
    if (!columns.includes(field)) continue;
    let filter = "";
    if (table === "runtime_state") filter = " AND (key GLOB 'project-local-state*:*' OR key GLOB 'project-initialization-recovery:*')";
    if (table === "event_outbox") filter = " AND topic IN ('product-events','coordination-effects:v1','project-workspace-effects','task-deletion-effects','knowledge-effects','sandbox-startup-effects','artifact-file-effects','provider-terminal-effects:v1')";
    const from = ' FROM ' + quote(table) + ' WHERE ' + quote(field) + ' IS NOT NULL' + filter;
    let after = null;
    let scanned = 0;
    let reportedAt = Date.now();
    for (;;) {
      const rows = db.all('SELECT rowid AS rid,' + quote(field) + ' AS body' + from
        + (after === null ? '' : ' AND rowid>?') + ' ORDER BY rowid LIMIT 64', after === null ? [] : [after]);
      if (!rows.length) break;
      for (const { rid, body } of rows) {
        after = rid;
        if (!/"(?:work(?:s|Id|_id|Chat|_private)?|project(?:s|Id|_id)?|targetWorkId|requesterWorkId|WorkChanged|ProjectWorkspaceChanged|ProjectDevelopmentServiceChanged)"/.test(body)) continue;
        const old = JSON.parse(body);
        const next = convertEnvelope(old);
        if (JSON.stringify(next) === JSON.stringify(old)) continue;
        const values = [JSON.stringify(next)];
        let assignments = quote(field) + '=?';
        if (field === "creation_intent_json" && next.request && columns.includes("creation_intent_fingerprint")) {
          const { eventId, ...definition } = next.request;
          assignments += ", creation_intent_fingerprint=?";
          values.push(createHash("sha256").update(JSON.stringify(definition)).digest("hex"));
        }
        db.run('UPDATE ' + quote(table) + ' SET ' + assignments + ' WHERE rowid=?', [...values, rid]);
      }
      scanned += rows.length;
      // Time-throttled so a 350k-row table reports a heartbeat without a line
      // per page: the observer needs to know the pass is alive, not each page.
      const now = Date.now();
      if (onProgress && now - reportedAt >= 2_000) {
        reportedAt = now;
        onProgress({ table, field, scanned });
      }
    }
  }
}

const discriminatorColumns = new Set(["owner_type", "entity_type", "entity_kind", "target_type", "scope", "session_kind", "visibility"]);
const changedValues = { work: "project", workChat: "projectChat", work_private: "project_private" };
function mappedValue(column) {
  const field = quote(column);
  return discriminatorColumns.has(column)
    ? 'CASE ' + field + Object.entries(changedValues).map(([a,b]) => " WHEN '" + a + "' THEN '" + b + "'").join("") + ' ELSE ' + field + ' END'
    : field;
}

// SQLite rewrites identifiers in foreign keys on ALTER RENAME, but leaves
// CHECK literals, partial-index predicates and trigger bodies' string values alone.
export function migrateProjectIdentity(db, options = {}) {
  const onStage = typeof options.onStage === "function" ? options.onStage : null;
  const startedAt = Date.now();
  let stageStartedAt = startedAt;
  // This upgrade runs as one transaction, so no statement-level progress exists
  // for an observer. Reporting the stages keeps a multi-minute pass legible
  // instead of looking like a frozen process.
  const stage = (name, detail) => {
    const now = Date.now();
    onStage?.({ stage: name, stageMs: now - stageStartedAt, totalMs: now - startedAt, ...detail });
    stageStartedAt = now;
  };
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='works'")) {
    return { migrated: false, rebuilt: [] };
  }
  db.run("PRAGMA foreign_keys=OFF");
  try {
    db.run("BEGIN IMMEDIATE");
    const schema = db.all("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'");
    const tables = schema.filter(row => row.type === "table" && !/CREATE VIRTUAL TABLE/i.test(row.sql));
    const rebuilt = new Set(tables.filter(row => /'(?:work|work_private|workChat)'/.test(row.sql)).map(row => row.name));
    const dependents = schema.filter(row => row.type !== "table" &&
      (row.type === "trigger" || row.type === "view" || rebuilt.has(row.tbl_name) || schemaSql(row.sql) !== row.sql));
    for (const row of dependents) db.run('DROP ' + row.type + ' ' + quote(row.name));
    stage("schema.dependentsDropped", { dependents: dependents.length });
    for (const row of tables) {
      const target = schemaName(row.name);
      if (target !== row.name) db.run('ALTER TABLE ' + quote(row.name) + ' RENAME TO ' + quote(target));
    }
    stage("schema.tablesRenamed", { tables: tables.length, rebuilt: rebuilt.size });
    for (const row of tables) {
      const target = quote(schemaName(row.name));
      const columns = db.all('PRAGMA table_info(' + target + ')').map(column => column.name);
      // Vacate the old Repository column first if both protocols coexist.
      for (const column of columns.sort((a,b) => Number(b === "project_id") - Number(a === "project_id"))) {
        const name = schemaName(column);
        if (column !== name) db.run('ALTER TABLE ' + target + ' RENAME COLUMN ' + quote(column) + ' TO ' + quote(name));
      }
    }
    stage("schema.columnsRenamed");
    // Virtual columns cannot be renamed, so the search index is re-tokenized
    // into a table whose column is named project_id; the original rowids are
    // preserved because artifact_search_rows points at them.
    //
    // This is the one step that cannot report progress: it is a single
    // statement, and splitting it by rowid ranges makes FTS5 rescan the whole
    // content table per range (measured: 384s versus 112s for one pass). Its
    // cost is the corpus (1.1GB of bodies on the reference Store) and it is paid
    // once per database, so the startup stall threshold is sized above it
    // rather than the work being contorted to look incremental.
    const fts = schema.find(row => row.name === "artifact_search_fts");
    if (fts) {
      db.run("ALTER TABLE artifact_search_fts RENAME TO legacy_project_fts");
      db.run(schemaSql(fts.sql));
      db.run("INSERT INTO artifact_search_fts(rowid,artifact_id,project_id,title,summary,kind,category_path,tags,aliases,keywords,body) SELECT rowid,* FROM legacy_project_fts");
      db.run("DROP TABLE legacy_project_fts");
    }
    stage("schema.searchIndexRebuilt", { rebuiltIndex: Boolean(fts) });
    let tablesDone = 0;
    for (const row of tables) {
      if (/^artifact_search_fts_/.test(row.name)) continue;
      const name = schemaName(row.name), target = quote(name);
      const columns = db.all('PRAGMA table_info(' + target + ')').map(column => column.name);
      if (rebuilt.has(row.name)) {
        const current = db.get("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", [name]).sql;
        const temp = quote(name + "_project_upgrade");
        db.run(current.replace(/^CREATE TABLE\s+(?:"[^"]+"|\w+)/i, "CREATE TABLE " + temp)
          .replaceAll("'work'", "'project'").replaceAll("'work_private'", "'project_private'").replaceAll("'workChat'", "'projectChat'"));
        db.run('INSERT INTO ' + temp + '(rowid,' + columns.map(quote) + ') SELECT rowid,' + columns.map(mappedValue) + ' FROM ' + target);
        db.run('DROP TABLE ' + target);
        db.run('ALTER TABLE ' + temp + ' RENAME TO ' + target);
      } else {
        for (const column of columns.filter(key => discriminatorColumns.has(key))) {
          db.run('UPDATE ' + target + ' SET ' + quote(column) + '=' + mappedValue(column)
            + ' WHERE ' + quote(column) + " IN ('work','work_private','workChat')");
        }
      }
      if (name === "runtime_state") db.run("UPDATE runtime_state SET key='project-'||substr(key,6) WHERE key GLOB 'work-local-state:*' OR key GLOB 'work-local-state-recovery:*' OR key GLOB 'work-initialization-recovery:*'");
      if (name === "event_outbox") db.run("UPDATE event_outbox SET topic='project-workspace-effects' WHERE topic='work-workspace-effects'");
      if (name === "event_outbox") {
        for (const [oldType, newType] of [["WorkChanged","ProjectChanged"],["ProjectWorkspaceChanged","RepositoryWorkspaceChanged"],["ProjectDevelopmentServiceChanged","RepositoryDevelopmentServiceChanged"]]) {
          db.run("UPDATE event_outbox SET event_type=? WHERE topic='product-events' AND event_type=?", [newType,oldType]);
        }
      }
      if (name === "session_items" && columns.includes("raw_metadata_json")) {
        // `id GLOB 'child-discard:*'` cannot become a range constraint (id is
        // not the leading key of the primary index), and pairing it with
        // json_valid/json_extract in one statement makes SQLite evaluate the
        // JSON of every row in a 679k-row table: 36s measured for zero matching
        // rows. Reading the candidate rowids from the covering index first
        // keeps the JSON work proportional to the candidates, which is usually
        // none at all.
        const candidates = db.all("SELECT rowid AS rid FROM session_items WHERE id GLOB 'child-discard:*'");
        for (const { rid } of candidates) {
          db.run(`UPDATE session_items SET raw_metadata_json=json_set(raw_metadata_json,'$.childDiscard.options.artifactDisposition','project')
            WHERE rowid=? AND json_valid(raw_metadata_json)
              AND json_extract(raw_metadata_json,'$.childDiscard.options.artifactDisposition')='work'`, [rid]);
        }
      }
      migrateEnvelopes(db, name, columns, progress => onStage?.({
        stage: "data.envelopes", table: progress.table, field: progress.field, scanned: progress.scanned
      }));
      tablesDone += 1;
      // Envelope rewrites are where the upgrade spends its time; a periodic
      // table boundary keeps the heartbeat alive on tables with no envelopes.
      if (tablesDone % 20 === 0) stage("data.tables", { tablesDone, tablesTotal: tables.length });
    }
    if (schema.some(row => row.name === "state_sync_clock") && schema.some(row => row.name === "state_change_log")) {
      // Force connected clients to replace their cached collection names once.
      db.run("UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1");
      db.run(`INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
        SELECT revision,'protocol','project-identity-v2','upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM state_sync_clock WHERE singleton=1`);
    }
    for (const row of dependents) db.run(schemaSql(row.sql));
    stage("schema.dependentsRestored", { dependents: dependents.length });
    // Verifying the rebuilt tables only is deliberate. A whole-database
    // `PRAGMA foreign_key_check` costs a full referential scan of every table
    // (measured 88s on a 20GB Store) and this one ran inside the write
    // transaction, freezing every other writer and pushing the upgrade past the
    // installer's health window. The rebuilt tables are the only ones whose
    // rows this transaction rewrote, so they are the only ones that can have
    // lost a reference; the Store-wide check still runs once after commit, off
    // the startup path, as a diagnostic.
    for (const name of rebuilt) {
      if (db.get('PRAGMA foreign_key_check(' + quote(schemaName(name)) + ')')) {
        throw new Error("PROJECT_MIGRATION_FOREIGN_KEY_FAILURE");
      }
    }
    stage("schema.referencesVerified", { rebuilt: rebuilt.size });
    db.run("COMMIT");
    stage("schema.committed");
    return { migrated: true, rebuilt: [...rebuilt].map(schemaName) };
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  } finally {
    db.run("PRAGMA foreign_keys=ON");
  }
}

// Diagnostic pass for the whole Store. Runs on its own read-only connection
// after the upgrade has committed: it cannot repair anything, so it must never
// be allowed to delay or fail the upgrade itself.
export function verifyProjectIdentityReferences(database) {
  const startedAt = Date.now();
  try {
    database.run("PRAGMA busy_timeout = 5000");
    const violations = database.all("PRAGMA foreign_key_check");
    console.info("[project-identity]", JSON.stringify({
      stage: "references.verified", violations: violations.length, elapsedMs: Date.now() - startedAt
    }));
    return violations.length;
  } catch (error) {
    console.warn("[project-identity]", JSON.stringify({
      stage: "references.unverified", message: error?.message ?? String(error),
      elapsedMs: Date.now() - startedAt
    }));
    return null;
  }
}

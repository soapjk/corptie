import { applyDelta, changedFields, installVersionTriggers, snapshotFields, versionTables } from "../memoryRecallVersions.mjs";

const migration = "memory-recall-deltas-v1";
const versions = "memory_versions_upgrade";
const refs = "memory_refs_upgrade";

export function migrateMemoryRecallVersions({ db, selectAll, selectOne, runInTransaction, onProgress }) {
  if (selectOne("SELECT 1 FROM data_migrations WHERE migration_id=?", [migration])) return false;
  const columns = table => selectAll(`PRAGMA table_info(${table})`).map(row => row.name);
  const shape = columns("memory_recall_audit_entries");
  const legacy = columns("memory_recall_audit_entries_legacy").includes("entry_json");
  db.run(versionTables(versions, refs));
  db.run(`CREATE TABLE IF NOT EXISTS memory_delta_cursor(time TEXT, audit_row INTEGER);
    CREATE INDEX IF NOT EXISTS memory_delta_audit_order ON memory_recall_audit(created_at);`);

  function readBatch(cursor) {
    const audits = selectAll(`SELECT rowid,id,created_at,selected_ids_json,diagnostics_json FROM memory_recall_audit
      ${cursor ? "WHERE (created_at,rowid)>(?,?)" : ""} ORDER BY created_at,rowid LIMIT 64`,
      cursor ? [cursor.time,cursor.audit_row] : []);
    if (!audits.length) return [];
    const ids = [JSON.stringify(audits.map(a => a.id))];
    const byAudit = new Map();
    for (const a of audits) {
      const diag = JSON.parse(a.diagnostics_json);
      const selected = new Map(JSON.parse(a.selected_ids_json).map((id,i) => [id,{id,position:i}]));
      const candidate = new Map();
      for (const [role, map] of [["selected",selected],["candidate",candidate]]) {
        for (const [i, entry] of (diag[role+"Entries"] ?? []).entries()) {
          if (entry?.id) map.set(entry.id,{id:entry.id,position:i,entry});
        }
      }
      byAudit.set(a.id,{selected,candidate});
    }
    function merge(rows) {
      for (const row of rows) {
        const map = byAudit.get(row.audit_id)[row.role];
        const prior = map.get(row.memory_id);
        if (!prior?.entry) map.set(row.memory_id,{id:row.memory_id,position:row.position,entry:row.entry_json && JSON.parse(row.entry_json)});
      }
    }
    for (const table of [legacy && "memory_recall_audit_entries_legacy",shape.includes("entry_json") && "memory_recall_audit_entries"].filter(Boolean)) {
      merge(selectAll(`SELECT *, 'selected' AS role FROM ${table} WHERE audit_id IN (SELECT value FROM json_each(?))`,ids));
    }
    if (shape.includes("fingerprint")) {
      merge(selectAll(`SELECT e.*, CASE WHEN v.content IS NOT NULL THEN json_object('id',e.memory_id,'content',v.content,
        'kind',v.kind,'ownerType',v.owner_type,'ownerId',v.owner_id,'primaryTopic',v.primary_topic) END AS entry_json
        FROM memory_recall_audit_entries e LEFT JOIN memory_versions v USING(memory_id,fingerprint)
        WHERE audit_id IN (SELECT value FROM json_each(?))`,ids));
    }
    return audits.map(a=>({...a,roles:byAudit.get(a.id)}));
  }

  function scan(cursor,visit) {
    for (;;) {
      const batch = readBatch(cursor);
      if (!batch.length) return;
      const last = batch.at(-1);
      cursor = {time:last.created_at,audit_row:last.rowid};
      visit(batch,cursor);
      onProgress?.(last.rowid);
    }
  }

  // Only a unique observed topic may fill a missing legacy label.
  const topics = new Map();
  const topicKey = (id,content) => JSON.stringify([id,content]);
  scan(null,batch => {
    for (const a of batch) for (const map of Object.values(a.roles)) for (const {entry} of map.values()) {
      if (!entry?.primaryTopic) continue;
      const key = topicKey(entry.id,entry.content);
      if (!topics.has(key)) topics.set(key,entry.primaryTopic);
      else if (topics.get(key)!==entry.primaryTopic) topics.set(key,null);
    }
  });

  const heads = new Map();
  for (const row of selectAll(`SELECT * FROM ${versions} ORDER BY memory_id,revision`)) {
    const state = heads.get(row.memory_id)?.state ?? {};
    applyDelta(state,JSON.parse(row.delta_json));
    heads.set(row.memory_id,{state,revision:row.revision});
  }
  function observe(id,state,time) {
    const prev = heads.get(id);
    const delta = changedFields(prev?.state ?? {},state);
    if (prev && !Object.keys(delta).length) return prev.revision;
    const revision = (prev?.revision ?? 0)+1;
    db.run(`INSERT INTO ${versions} VALUES(?,?,?,?)`,[id,revision,JSON.stringify(delta),time]);
    heads.set(id,{revision,state});
    return revision;
  }
  scan(selectOne("SELECT * FROM memory_delta_cursor"),(batch,cursor) => runInTransaction(() => {
    const rows = [];
    for (const audit of batch) for (const [role,map] of Object.entries(audit.roles)) {
      for (const {id,position,entry} of map.values()) {
        let revision = null;
        if (entry?.content != null && entry.snapshotAtRecall !== false) {
          const state = snapshotFields(entry);
          const topic = topics.get(topicKey(id,state.content));
          if (!state.primaryTopic && topic) state.primaryTopic=topic;
          revision = observe(id,state,audit.created_at);
        }
        rows.push([audit.id,role,id,position,revision]);
      }
    }
    db.run(`INSERT INTO ${refs} SELECT value->>0,value->>1,value->>2,value->>3,value->>4 FROM json_each(?)`,[JSON.stringify(rows)]);
    db.run("DELETE FROM memory_delta_cursor");
    db.run("INSERT INTO memory_delta_cursor VALUES(?,?)",[cursor.time,cursor.audit_row]);
  }));

  runInTransaction(() => {
    db.run("UPDATE memories SET owner_type='project' WHERE owner_type='work'");
    for (const memory of selectAll("SELECT id,content,kind,owner_type,owner_id,primary_topic,updated_at FROM memories")) {
      const revision = observe(memory.id,snapshotFields(memory),memory.updated_at);
      db.run("UPDATE memories SET snapshot_revision=? WHERE id=?",[revision,memory.id]);
    }
    db.run(`UPDATE memory_recall_audit SET injection_status=coalesce(injection_status,diagnostics_json->>'$.injection.status'),
      diagnostics_json=json_remove(diagnostics_json,'$.selectedEntries','$.candidateEntries')
      WHERE injection_status IS NULL OR json_type(diagnostics_json,'$.selectedEntries') IS NOT NULL
      OR json_type(diagnostics_json,'$.candidateEntries') IS NOT NULL;
      DROP TABLE IF EXISTS memory_recall_audit_entries;
      DROP TABLE IF EXISTS memory_recall_audit_entries_legacy;
      DROP TABLE IF EXISTS memory_versions;
      ALTER TABLE ${versions} RENAME TO memory_versions;
      ALTER TABLE ${refs} RENAME TO memory_recall_audit_entries;
      CREATE INDEX idx_memory_recall_entries_memory ON memory_recall_audit_entries(memory_id,audit_id) WHERE role='selected';
      DROP TABLE memory_delta_cursor;
      DROP INDEX memory_delta_audit_order;`);
    installVersionTriggers(db);
    db.run("INSERT INTO data_migrations(migration_id,applied_at) VALUES(?,?)",[migration,new Date().toISOString()]);
  });
  return true;
}

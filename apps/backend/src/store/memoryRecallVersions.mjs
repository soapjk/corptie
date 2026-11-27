// A null in a delta removes the field (JSON Merge Patch semantics).
const columns = { content: "content", kind: "kind", ownerType: "owner_type", ownerId: "owner_id", primaryTopic: "primary_topic" };
export function snapshotFields(entry) {
  const fields = {};
  for (const [key, column] of Object.entries(columns)) {
    const value = entry[key] ?? entry[column];
    if (value != null) fields[key] = key === "ownerType" && value === "work" ? "project" : value;
  }
  return fields;
}

export function changedFields(before, after) {
  const delta = {};
  for (const key of Object.keys(columns)) {
    if (before[key] !== after[key]) delta[key] = after[key] ?? null;
  }
  return delta;
}

export function applyDelta(state, delta) {
  for (const [key, value] of Object.entries(delta)) {
    if (value === null) delete state[key];
    else state[key] = value;
  }
}

export function versionTables(versions, entries) {
  return `CREATE TABLE IF NOT EXISTS ${versions} (
    memory_id TEXT NOT NULL, revision INTEGER NOT NULL, delta_json TEXT NOT NULL, observed_at TEXT NOT NULL,
    PRIMARY KEY(memory_id, revision)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${entries} (
    audit_id TEXT NOT NULL, role TEXT NOT NULL, memory_id TEXT NOT NULL, position INTEGER NOT NULL, revision INTEGER,
    PRIMARY KEY(audit_id, role, memory_id)) WITHOUT ROWID;`;
}

// Triggers keep direct SQL writes, rollback and repository operations atomic.
export function installVersionTriggers(db) {
  const pairs = Object.entries(columns);
  const values = pairs.map(([key, col]) => `SELECT '${key}' AS key, NEW.${col} AS value`).join(" UNION ALL ");
  const changes = pairs.map(([key, col]) => `SELECT '${key}' AS key, NEW.${col} AS value WHERE NEW.${col} IS NOT OLD.${col}`).join(" UNION ALL ");
  const append = source => `INSERT INTO memory_versions(memory_id,revision,delta_json,observed_at)
    VALUES(NEW.id,(SELECT coalesce(max(revision),0)+1 FROM memory_versions WHERE memory_id=NEW.id AND revision>0),
      (SELECT json_group_object(key,value) FROM (${source})),NEW.updated_at);
    UPDATE memories SET snapshot_revision=(SELECT max(revision) FROM memory_versions WHERE memory_id=NEW.id) WHERE id=NEW.id;`;
  db.run(`CREATE TRIGGER IF NOT EXISTS memory_snapshot_insert AFTER INSERT ON memories BEGIN
    ${append(values)} END;
    CREATE TRIGGER IF NOT EXISTS memory_snapshot_edit AFTER UPDATE OF ${pairs.map(([,col])=>col).join(",")} ON memories
    WHEN ${pairs.map(([,col])=>`NEW.${col} IS NOT OLD.${col}`).join(" OR ")} BEGIN
    ${append(changes)} END;`);
}

// Read each requested chain once. Only the requested revisions escape this call.
export function readSnapshotEntries(selectAll, refs) {
  const wanted = new Map();
  for (const {memory_id, revision} of refs) {
    if (revision == null) continue;
    if (!wanted.has(memory_id)) wanted.set(memory_id, new Set());
    wanted.get(memory_id).add(revision);
  }
  const result = new Map();
  if (!wanted.size) return result;
  const bounds = Array.from(wanted, ([id, revisions]) => [id, Math.max(...revisions)]);
  const rows = selectAll(`SELECT v.* FROM json_each(?) AS requested JOIN memory_versions v
    ON v.memory_id=json_extract(requested.value,'$[0]') AND v.revision<=json_extract(requested.value,'$[1]')
    ORDER BY v.memory_id,v.revision`, [JSON.stringify(bounds)]);
  let id, state;
  for (const row of rows) {
    if (id !== row.memory_id || row.revision <= 1) {
      id = row.memory_id;
      state = {};
    }
    applyDelta(state, JSON.parse(row.delta_json));
    if (wanted.get(id).has(row.revision)) {
      if (!result.has(id)) result.set(id, new Map());
      result.get(id).set(row.revision,{id, ...state, snapshotAtRecall:true});
    }
  }
  return result;
}

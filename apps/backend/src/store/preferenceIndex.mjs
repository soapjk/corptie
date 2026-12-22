import { MEMORY_OWNER_TYPES } from "../application/memoryTaxonomy.mjs";
import { assertWorkerMemoryScope } from "../application/memorySourceSession.mjs";
import { preferenceRule } from "../application/preferenceSelection.mjs";

export function writePreferenceIndex(db, row) {
  if (row.kind !== "preference") return;
  db.run("DELETE FROM memory_preference_rules WHERE id=?", [row.id]);
  if (!MEMORY_OWNER_TYPES.includes(row.owner_type)
      || row.owner_type === "workerSession" && row.worker_session_id !== row.owner_id) return;
  const rule = preferenceRule(row.content, row.source_type, row.auto_applied, row.delivery_mode,
    row.structured_json, row.keywords_json);
  db.run("INSERT INTO memory_preference_rules VALUES(?,?)", [row.id, JSON.stringify(rule)]);
  db.run(`INSERT INTO memory_preference_terms SELECT ?,?,value,? FROM json_each(?)`,
    [row.owner_type, row.owner_id, row.id, JSON.stringify(rule.keys)]);
}

export function installPreferenceIndex(db) {
  db.run(`CREATE TABLE IF NOT EXISTS memory_preference_rules(id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,rule_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_preference_terms(owner_type TEXT,owner_id TEXT,term TEXT,id TEXT REFERENCES memory_preference_rules(id) ON DELETE CASCADE,
      PRIMARY KEY(owner_type,owner_id,term,id)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS memory_preference_terms_id ON memory_preference_terms(id);
    DELETE FROM memory_preference_rules;`);
  for (const row of db.iterate("SELECT * FROM memories WHERE kind='preference'")) writePreferenceIndex(db, row);
}

export function readPreferenceCandidates(store, scope, query) {
  assertWorkerMemoryScope(store, scope);
  const owners = [["global","user:local"],["project",scope.projectId],["workerSession",scope.workerSessionId],["agent",scope.agentId]].filter(([,id])=>id);
  return store.selectAll(`WITH hits AS (
    SELECT DISTINCT t.id,t.owner_type,t.owner_id FROM json_each(?) o CROSS JOIN json_each(?) k CROSS JOIN memory_preference_terms t
    WHERE t.owner_type=json_extract(o.value,'$[0]') AND t.owner_id=json_extract(o.value,'$[1]') AND t.term=k.value)
    SELECT m.id,m.owner_type,m.content,m.kind,m.created_at,m.applies_to_json,m.snapshot_revision,
      m.promotion_status,m.trust_level,m.source_type,r.rule_json FROM hits JOIN memories m ON m.id=hits.id AND m.owner_type=hits.owner_type AND m.owner_id=hits.owner_id
    JOIN memory_preference_rules r ON r.id=m.id
    WHERE (m.owner_type<>'workerSession' OR m.worker_session_id=m.owner_id)
      AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>?)`,
    [JSON.stringify(owners),JSON.stringify(query.keys),new Date().toISOString()]);
}

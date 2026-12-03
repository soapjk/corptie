export function installPreferenceIndex(db) {
  const fields = ["content","source_type","auto_applied","delivery_mode","structured_json","keywords_json"];
  const rule = prefix => `corptie_preference_rule_v1(${fields.map(key=>prefix+key).join(",")})`;
  const indexNew = `INSERT INTO memory_preference_rules SELECT NEW.id,${rule("NEW.")}
    WHERE NEW.kind='preference' AND NEW.owner_type IN ('global','project','task','agent');
    INSERT INTO memory_preference_terms SELECT NEW.owner_type,NEW.owner_id,j.value,NEW.id
    FROM memory_preference_rules r,json_each(r.rule_json,'$.keys') j WHERE r.id=NEW.id;`;
  const tracked = [...fields,"kind","owner_type","owner_id"];
  db.run(`CREATE TABLE memory_preference_rules(id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,rule_json TEXT NOT NULL);
    CREATE TABLE memory_preference_terms(owner_type TEXT,owner_id TEXT,term TEXT,id TEXT REFERENCES memory_preference_rules(id) ON DELETE CASCADE,
      PRIMARY KEY(owner_type,owner_id,term,id)) WITHOUT ROWID;
    CREATE INDEX memory_preference_terms_id ON memory_preference_terms(id);
    INSERT INTO memory_preference_rules SELECT id,${rule("")} FROM memories WHERE kind='preference' AND owner_type IN ('global','project','task','agent');
    INSERT INTO memory_preference_terms SELECT m.owner_type,m.owner_id,j.value,r.id
      FROM memory_preference_rules r JOIN memories m ON m.id=r.id,json_each(r.rule_json,'$.keys') j;
    CREATE TRIGGER memory_preference_insert AFTER INSERT ON memories WHEN NEW.kind='preference' BEGIN ${indexNew} END;
    CREATE TRIGGER memory_preference_edit AFTER UPDATE OF ${tracked.join(",")} ON memories
      WHEN (OLD.kind='preference' OR NEW.kind='preference') AND (${tracked.map(k=>`OLD.${k} IS NOT NEW.${k}`).join(" OR ")})
      BEGIN DELETE FROM memory_preference_terms WHERE id=NEW.id; DELETE FROM memory_preference_rules WHERE id=NEW.id; ${indexNew} END;
    CREATE TRIGGER memory_preference_delete AFTER DELETE ON memories WHEN OLD.kind='preference'
      BEGIN DELETE FROM memory_preference_terms WHERE id=OLD.id; DELETE FROM memory_preference_rules WHERE id=OLD.id; END;`);
}

export function readPreferenceCandidates(store, scope, query) {
  const owners = [["global","user:local"],["project",scope.projectId],["task",scope.taskId],["agent",scope.agentId]].filter(([,id])=>id);
  return store.selectAll(`WITH hits AS (
    SELECT DISTINCT t.id FROM json_each(?) o CROSS JOIN json_each(?) k CROSS JOIN memory_preference_terms t
    WHERE t.owner_type=json_extract(o.value,'$[0]') AND t.owner_id=json_extract(o.value,'$[1]') AND t.term=k.value)
    SELECT m.id,m.owner_type,m.content,m.kind,m.created_at,m.applies_to_json,m.snapshot_revision,
      m.promotion_status,m.trust_level,m.source_type,r.rule_json FROM hits JOIN memories m ON m.id=hits.id JOIN memory_preference_rules r ON r.id=m.id
    WHERE m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>?)`,
    [JSON.stringify(owners),JSON.stringify(query.keys),new Date().toISOString()]);
}

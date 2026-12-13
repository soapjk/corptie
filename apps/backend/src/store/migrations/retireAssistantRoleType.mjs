import { installRoleSyncTriggers } from "./stateSyncMigrations.mjs";
import { randomUUID } from "node:crypto";
import { BUILTIN_ROLE_AVATAR_PREFIX, CORPTIE_AVATAR_ID } from "../../domain/builtinRoleAvatar.mjs";

// The caller owns a single transaction. Keep the original row until all live
// references have moved so neither CASCADE nor SET NULL loses a binding.
export function retireAssistantRoleType({ db, selectAll, selectOne, dropColumnIfExists }) {
  // v40 has a trigger comparing OLD/NEW.agent_kind and role. Replace it
  // before ALTER TABLE without rescanning the session timeline.
  installRoleSyncTriggers(db);
  db.run("DROP INDEX IF EXISTS idx_agents_assistant_work_dir");
  dropColumnIfExists("agents", "agent_kind");
  dropColumnIfExists("agents", "role");
  dropColumnIfExists("collaborator_registry", "role");
  const legacyId = "assistant";
  if (!selectOne("SELECT 1 FROM agents WHERE agent_id=?", [legacyId])) return;

  const roleId = `agent:${randomUUID()}`;
  // Retain user choices and the existing directory. The previous description
  // and instructions were imposed at every boot and claimed admin privileges.
  db.run(`INSERT INTO agents (agent_id,name,description,status,capabilities_json,system_prompt,
      work_dir,avatar_path,current_session_id,created_at,updated_at)
    SELECT ?,name,'','available',capabilities_json,'',work_dir,
      COALESCE(NULLIF(avatar_path,''),?),current_session_id,created_at,updated_at
    FROM agents WHERE agent_id=?`, [roleId, BUILTIN_ROLE_AVATAR_PREFIX + CORPTIE_AVATAR_ID, legacyId]);

  // Only typed resource references move. Signed receipts, audit events,
  // conversation text, Provider roles and Session capability grants stay intact.
  db.run(`UPDATE projects SET updated_at=updated_at WHERE id IN
    (SELECT project_id FROM project_contributors WHERE agent_id=?)`, [legacyId]);
  const references = selectAll(`SELECT m.name AS table_name, p.name AS column_name
    FROM sqlite_schema m JOIN pragma_table_info(m.name) p
    WHERE m.type='table' AND m.name <> 'agents' AND m.name NOT GLOB '*[^a-z0-9_]*'
      AND p.name IN ('agent_id','role_id','source_role_id','assignee_agent_id','main_agent_id',
        'actor_agent_id','initiator_agent_id','producer_agent_id','recipient_agent_id',
        'sender_agent_id','source_agent_id')`);
  for (const { table_name, column_name } of references) {
    db.run(`UPDATE "${table_name}" SET "${column_name}"=? WHERE "${column_name}"=?`, [roleId, legacyId]);
  }
  for (const table of ["memories", "memory_preference_terms"]) {
    db.run(`UPDATE ${table} SET owner_id=? WHERE owner_type='agent' AND owner_id=?`, [roleId, legacyId]);
  }
  db.run("UPDATE collaborator_registry SET entry_id=? WHERE entry_type='agent' AND entry_id=?", [roleId, legacyId]);
  db.run("UPDATE collaboration_sessions SET candidate_entry_id=? WHERE candidate_entry_type='agent' AND candidate_entry_id=?", [roleId, legacyId]);
  db.run("UPDATE collab_reputation_cache SET entry_id=? WHERE entry_id=?", [roleId, legacyId]);
  db.run("DELETE FROM agents WHERE agent_id=?", [legacyId]);
}

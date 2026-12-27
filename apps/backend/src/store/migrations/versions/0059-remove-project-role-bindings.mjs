// Projects own workspaces. Role assignments live on Sessions, not on projects.
// Dropping the child table also removes its unique primary-role index.
export function apply(db) {
  db.run(`DROP TABLE project_contributors;
    DELETE FROM project_session_association_audit
      WHERE status='unresolved' AND (
        (entity_type='project' AND field IN ('contributorAgentIds','primaryAgentId'))
        OR reason='agent_outside_project_scope'
      );`);
}

export function verify(db) {
  return !db.get("SELECT 1 FROM sqlite_schema WHERE tbl_name='project_contributors'")
    && !!db.get("SELECT 1 FROM pragma_table_info('logical_sessions') WHERE name='role_id'");
}

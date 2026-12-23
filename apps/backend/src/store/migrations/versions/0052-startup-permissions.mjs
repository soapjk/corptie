// Existing operations used host defaults. Only explicit choices need a value.
export function apply(db) {
  db.run("ALTER TABLE project_session_startup_operations ADD COLUMN requested_permissions_json TEXT");
}

export function verify(db) {
  const column = db.get(`SELECT type, [notnull] FROM pragma_table_info('project_session_startup_operations')
    WHERE name='requested_permissions_json'`);
  return column?.type === "TEXT" && column.notnull === 0;
}

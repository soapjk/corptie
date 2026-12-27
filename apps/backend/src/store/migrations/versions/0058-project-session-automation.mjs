export function apply(db) {
  db.run(`ALTER TABLE projects ADD COLUMN auto_cleanup_sessions INTEGER NOT NULL DEFAULT 0 CHECK(auto_cleanup_sessions IN (0,1));
    ALTER TABLE projects ADD COLUMN auto_advance_sessions INTEGER NOT NULL DEFAULT 0 CHECK(auto_advance_sessions IN (0,1));
    ALTER TABLE projects ADD COLUMN automation_revision INTEGER NOT NULL DEFAULT 0 CHECK(automation_revision >= 0);`);
}

export function verify(db) {
  return db.get(`SELECT count(*) AS n FROM pragma_table_info('projects')
    WHERE name IN ('auto_cleanup_sessions','auto_advance_sessions','automation_revision')
      AND type='INTEGER' AND [notnull]=1 AND dflt_value='0'`).n === 3;
}

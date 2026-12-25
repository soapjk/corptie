// A queued cleanup keeps the policy under which it was submitted. Historical
// unbound documents have no evidence of retention and must remain inaccessible.
export function apply(db) {
  db.run(`ALTER TABLE session_cleanup_items ADD COLUMN intent TEXT NOT NULL DEFAULT 'batch'
            CHECK(intent IN ('single','batch'));
          ALTER TABLE artifacts ADD COLUMN retained_after_deletion INTEGER NOT NULL DEFAULT 0
            CHECK(retained_after_deletion IN (0,1));`);
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM pragma_table_info('session_cleanup_items')
      WHERE name='intent' AND [notnull]=1 AND dflt_value='''batch''' `)
    && db.get(`SELECT 1 FROM pragma_table_info('artifacts')
      WHERE name='retained_after_deletion' AND [notnull]=1 AND dflt_value='0'`));
}

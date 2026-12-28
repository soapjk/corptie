// Extend the constrained intent without rebuilding the receipt table, its
// indexes or the deletion trigger. Queued selections keep their original intent.
export function apply(db) {
  db.run(`ALTER TABLE session_cleanup_items RENAME COLUMN intent TO previous_intent;
    ALTER TABLE session_cleanup_items ADD COLUMN intent TEXT NOT NULL DEFAULT 'batch'
      CHECK(intent IN ('single','batch','completed'));
    UPDATE session_cleanup_items SET intent=previous_intent WHERE previous_intent!='batch';`);
  if (db.get("SELECT 1 FROM session_cleanup_items WHERE intent!=previous_intent LIMIT 1"))
    throw new Error("Session cleanup intent migration failed");
  db.run("ALTER TABLE session_cleanup_items DROP COLUMN previous_intent");
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_cleanup_items'
    AND instr(sql,'''completed''')>0 AND instr(sql,'previous_intent')=0`));
}

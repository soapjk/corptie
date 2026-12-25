const numericCode = `CASE WHEN json_valid(user_summary_json)
  THEN json_type(user_summary_json, '$.errorCode') IN ('integer', 'real') END`;

export function apply(db) {
  // Only touch affected summaries. Keep content, session order and newer jobs.
  const rows = db.all(`SELECT logical_session_id AS id,
    json_extract(user_summary_json,'$.state') AS state,
    user_summary_json -> '$.errorCode' AS code
    FROM logical_sessions WHERE ${numericCode}`);
  for (const { id, state, code } of rows) {
    db.run(`UPDATE logical_sessions SET user_summary_json=json_set(user_summary_json,'$.errorCode',?),
      ownership_revision=ownership_revision+1 WHERE logical_session_id=?`, [code, id]);
    // The SQLite binding previously stored integral JSON numbers as e.g. "-32603.0".
    db.run(`UPDATE session_summary_jobs SET error_code=?
      WHERE worker_session_id=? AND status=? AND error_code=?`, [code, id, state, code + ".0"]);
  }
}

export function verify(db) {
  return !db.get(`SELECT 1 FROM logical_sessions WHERE ${numericCode} LIMIT 1`);
}

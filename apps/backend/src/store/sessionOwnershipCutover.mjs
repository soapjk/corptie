// Inventory only. A matching name is not proof of ownership (e.g. resource_id).
// Include foreign keys even when the column has an unrelated name.
export function inspectSessionReferenceColumns(db) {
  return db.prepare(`
    SELECT m.name AS tableName, c.name AS columnName, f."table" AS referencedTable,
           f."to" AS referencedColumn
    FROM sqlite_schema AS m
    JOIN pragma_table_xinfo(m.name) AS c
    LEFT JOIN pragma_foreign_key_list(m.name) AS f ON f."from" = c.name COLLATE NOCASE
    WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
      AND (lower(f."table") IN ('tasks','sessions','logical_sessions','legacy_session_resolution')
        OR lower(c.name) IN ('task_id','session_id','resource_id','session_a_id','session_b_id')
        OR lower(c.name) GLOB '*_task_id' OR lower(c.name) GLOB '*_session_id'
        OR lower(c.name) GLOB '*task_ids*' OR lower(c.name) GLOB '*session_ids*')
    ORDER BY m.name,c.cid,f.id,f.seq
  `).all();
}

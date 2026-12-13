#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { inspectSessionReferenceColumns } from "../src/store/sessionOwnershipCutover.mjs";

// Stream the historical associations from one SQLite snapshot. Keep deleted
// Sessions as evidence, including current pointers that disagree with task_id.
const [databasePath, ...extra] = process.argv.slice(2);
if (!databasePath || extra.length > 1 || (extra.length && extra[0] !== "--columns")) {
  throw new Error("Usage: scan-task-session-mapping.mjs <database-copy> [--columns]");
}

const db = new DatabaseSync(databasePath, { readOnly: true });
try {
  const rows = extra.length ? inspectSessionReferenceColumns(db) : db.prepare(`
    WITH edges(task_id, session_id) AS (
      SELECT id, current_session_id FROM tasks WHERE current_session_id IS NOT NULL
      UNION
      SELECT task_id, id FROM sessions WHERE task_id IS NOT NULL
    )
    SELECT COALESCE(t.id, e.task_id) AS taskId, t.project_id AS taskProjectId,
           t.current_session_id AS currentSessionId, e.session_id AS sessionId,
           s.project_id AS sessionProjectId, s.task_id AS sessionTaskId,
           s.session_kind AS sessionKind, s.deleted_at AS sessionDeletedAt,
           l.logical_session_id AS logicalSessionId, l.deleted_at AS logicalDeletedAt
    FROM tasks t FULL OUTER JOIN edges e ON e.task_id=t.id
    LEFT JOIN sessions s ON s.id=e.session_id
    LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
    ORDER BY taskId, sessionId
  `).iterate();
  for (const row of rows) {
    if (!process.stdout.write(JSON.stringify(row) + "\n")) await once(process.stdout, "drain");
  }
} finally {
  db.close();
}

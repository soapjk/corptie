#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";

import { workerSessionSQL } from "../src/store/storedSessionProjection.mjs";

// Include reservations, detached projections and deleted rows in the same read snapshot.
const [databasePath, ...extra] = process.argv.slice(2);
if (!databasePath || extra.length) throw new Error("Usage: scan-task-session-mapping.mjs <database-copy>");

const db = new DatabaseSync(databasePath, { readOnly: true });
try {
  const rows = db.prepare(`
    SELECT l.logical_session_id AS workerSessionId, l.project_id AS workerProjectId,
           l.legacy_session_id AS legacySessionId, s.id AS sessionId,
           s.project_id AS sessionProjectId, s.session_kind AS sessionKind,
           s.deleted_at AS sessionDeletedAt, l.deleted_at AS logicalDeletedAt
    FROM logical_sessions l FULL OUTER JOIN sessions s ON s.id=l.legacy_session_id
    WHERE (${workerSessionSQL("l")}) OR (l.logical_session_id IS NULL AND s.session_kind='worker')
    ORDER BY workerSessionId, sessionId
  `);
  for (const row of rows.iterate()) {
    if (!process.stdout.write(JSON.stringify(row) + "\n")) await once(process.stdout, "drain");
  }
} finally {
  db.close();
}

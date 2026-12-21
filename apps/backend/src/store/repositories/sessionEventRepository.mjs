import { migrationComplete } from "../historyReadSources.mjs";
import { sessionEventFromRow } from "../sessionEventRow.mjs";
import { surfaceForEventType, formalMessageEventSQL, agentMessageEventSQL, eventHasAgentMessage, producerFromSource } from "../sessionEventSemantics.mjs";

export class SessionEventRepository {
  constructor({ getDatabase, normalizedSessionIdFilter, selectOne, selectAll, runInTransaction, scheduleSave, getSession }) {
    this.getDatabase = getDatabase;
    this.normalizedSessionIdFilter = normalizedSessionIdFilter;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
    this.getSession = getSession;
  }

  get db() {
    return this.getDatabase();
  }

  hasSessionEvent(eventId) {
    const normalizedEventId = String(eventId || "").trim();
    if (!normalizedEventId) return false;
    return Boolean(this.selectOne(
      "SELECT 1 FROM session_events WHERE event_id = ?",
      [normalizedEventId]
    ));
  }

  appendSessionEvent(event) {
    const sessionId = String(event.sessionId || "").trim();
    if (!sessionId) {
      return null;
    }
    const surface = event.surface == null
      ? surfaceForEventType(event.type)
      : (event.surface ? 1 : 0);
    const sourceEventSeqs = event.sourceEventSeqs ?? null;
    const callId = event.callId ?? null;
    const producer = event.producer ?? producerFromSource(event.source);

    // The outer Provider ingestion transaction, when present, owns commit and
    // rollback. Standalone callers still receive one BEGIN IMMEDIATE here.
    const appended = this.runInTransaction(() => {
      const row = this.selectOne(
        `SELECT EXISTS(SELECT 1 FROM session_events WHERE event_id=?) AS duplicate,
          EXISTS(SELECT 1 FROM session_logs WHERE session_id=s.id) AS has_log,
          (SELECT MAX(sequence) FROM session_events WHERE session_id=s.id) AS sequence,
          (SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=s.id AND deleted_at IS NULL) AS owner
          FROM sessions s WHERE s.id=? AND s.deleted_at IS NULL`, [event.eventId, sessionId]);
      if (!row) return null;
      if (row.duplicate) {
        throw new Error(`Duplicate event_id: ${event.eventId}`);
      }
      if (!row.has_log) this.ensureSessionLog(sessionId);
      if (row?.owner && event.logicalSessionId != null && event.logicalSessionId !== row.owner)
        throw Object.assign(new Error("SESSION_OWNER_CHANGED"),{code:"SESSION_OWNER_CHANGED",statusCode:409});
      const sequence = Number(row?.sequence ?? 0) + 1;
      this.db.run(
        `INSERT INTO session_events (
          event_id, session_id, log_id, sequence, type, producer, surface,
          source_event_seqs_json, call_id, source_json, payload_json, storage_version,
          has_agent_message, created_at, logical_session_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.eventId,
          sessionId,
          `log:${sessionId}`,
          sequence,
          event.type,
          producer,
          surface,
          sourceEventSeqs ? JSON.stringify(sourceEventSeqs) : null,
          callId,
          event.source ? JSON.stringify(event.source) : null,
          JSON.stringify(event.payload ?? {}),
          Math.max(1, Number(event.storageVersion) || 1),
          eventHasAgentMessage(event) ? 1 : 0,
          event.createdAt || new Date().toISOString(),
          row?.owner ?? null
        ]
      );
      this.scheduleSave();
      return {
        ...event,
        sessionId,
        ...(row?.owner ? { logicalSessionId: row.owner } : {}),
        logId: `log:${sessionId}`,
        sequence,
        producer,
        surface: surface === 1,
        sourceEventSeqs,
        callId
      };
    });
    return appended;
  }

  ensureSessionLog(sessionId) {
    this.db.run(
      `INSERT INTO session_logs (id, session_id, created_at)
       SELECT 'log:' || ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE NOT EXISTS (SELECT 1 FROM session_logs WHERE session_logs.session_id = ?)`,
      [sessionId, sessionId, sessionId]
    );
  }

  listSessionEvents(sessionId, after = 0, limit = 200) {
    const rows = this.selectAll(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM session_events
       WHERE session_id = ? AND sequence > ?
       ORDER BY sequence ASC LIMIT ?`,
      [sessionId, Math.max(0, Number(after) || 0), Math.max(1, Math.min(1000, Number(limit) || 200))]
    );
    return rows.map(sessionEventFromRow);
  }

  listSessionAutomationEvents(sessionId, limit = 200) {
    const rows = this.selectAll(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM (
         SELECT event_id, session_id, log_id, sequence, type, producer, surface,
                source_event_seqs_json, call_id, source_json, payload_json, created_at
         FROM session_events
         WHERE session_id = ?
           AND (type LIKE 'ScheduledSession%' OR type LIKE 'Automation%')
         ORDER BY sequence DESC LIMIT ?
       ) ORDER BY sequence ASC`,
      [sessionId, Math.max(1, Math.min(500, Number(limit) || 200))]
    );
    return rows.map(sessionEventFromRow);
  }

  listSessionEventPage(sessionId, { beforeSequence = null, limit = 200 } = {}) {
    const pageLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    const before = Number(beforeSequence);
    const hasBefore = Number.isSafeInteger(before) && before > 0;
    const rows = this.selectAll(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM (
         SELECT event_id, session_id, log_id, sequence, type, producer, surface,
                source_event_seqs_json, call_id, source_json, payload_json, created_at
         FROM session_events
         WHERE session_id = ? ${hasBefore ? "AND sequence < ?" : ""}
         ORDER BY sequence DESC LIMIT ?
       )
       ORDER BY sequence ASC`,
      hasBefore ? [sessionId, before, pageLimit] : [sessionId, pageLimit]
    );
    return rows.map(sessionEventFromRow);
  }

  listLatestSessionMessageTimes(sessionIds = null) {
    const ids = this.normalizedSessionIdFilter(sessionIds);
    if (ids?.length === 0) return new Map();
    const complete = migrationComplete(this.db,"session-event-message-projections-v1");
    const indexedTime = `(SELECT created_at FROM session_formal_messages WHERE session_id=requested.value
      ORDER BY created_at DESC LIMIT 1)`;
    const latest = complete ? indexedTime : `CASE WHEN EXISTS (SELECT 1 FROM migration_row_progress
      WHERE id='history-events-session:'||requested.value AND last_row=-1) THEN ${indexedTime}
      ELSE (SELECT MAX(created_at) FROM session_events WHERE session_id=requested.value AND ${formalMessageEventSQL()}) END`;
    const rows = ids ? this.selectAll(
      `SELECT value AS session_id,${latest} AS last_message_at FROM json_each(?) requested`, [JSON.stringify(ids)]
    ) : this.selectAll(
      `SELECT events.session_id, MAX(events.created_at) AS last_message_at
       FROM ${complete ? "session_formal_messages" : "session_events"} events
       JOIN sessions ON sessions.id=events.session_id AND sessions.deleted_at IS NULL
       ${complete ? "" : "WHERE " + formalMessageEventSQL("events")} GROUP BY events.session_id`
    );
    return new Map(rows.filter(row => row.last_message_at != null).map(row => [row.session_id, row.last_message_at]));
  }

  listSessionMessageCursors(sessionIds = null) {
    const ids = this.normalizedSessionIdFilter(sessionIds);
    if (ids?.length === 0) return new Map();
    const rows = ids ? this.selectAll(`
      SELECT sessions.id AS session_id,
             COALESCE((
               SELECT MAX(events.sequence) FROM session_events events
               WHERE events.session_id = sessions.id
                 AND ${agentMessageEventSQL("events")}
             ), 0) AS last_agent_message_sequence,
             COALESCE(session_read_receipts.last_read_agent_message_sequence, 0)
               AS last_read_message_sequence
      FROM sessions
      LEFT JOIN session_read_receipts ON session_read_receipts.session_id = sessions.id
      WHERE sessions.deleted_at IS NULL
        AND sessions.id IN (${ids.map(() => "?").join(", ")})
    `, ids) : this.selectAll(`
      SELECT sessions.id AS session_id,
             COALESCE(agent_messages.last_agent_message_sequence, 0)
               AS last_agent_message_sequence,
             COALESCE(session_read_receipts.last_read_agent_message_sequence, 0)
               AS last_read_message_sequence
      FROM sessions
      LEFT JOIN (
        SELECT session_id, MAX(sequence) AS last_agent_message_sequence
        FROM session_events
        WHERE ${agentMessageEventSQL("session_events")}
        GROUP BY session_id
      ) AS agent_messages ON agent_messages.session_id = sessions.id
      LEFT JOIN session_read_receipts ON session_read_receipts.session_id = sessions.id
      WHERE sessions.deleted_at IS NULL
    `);
    return new Map(rows.map((row) => [row.session_id, {
      lastAgentMessageSequence: Number(row.last_agent_message_sequence ?? 0),
      lastReadMessageSequence: Number(row.last_read_message_sequence ?? 0)
    }]));
  }



  lastAgentMessageSequence(sessionId) {
    const row = this.selectOne(`
      SELECT COALESCE(MAX(sequence), 0) AS sequence
      FROM session_events
      WHERE session_id = ? AND ${agentMessageEventSQL("session_events")}
    `, [sessionId]);
    return Number(row?.sequence ?? 0);
  }

  sessionReadPosition(sessionId, throughSequence, onlyIfAcknowledged = false) {
    const cursor = this.selectOne(`SELECT
      COALESCE((SELECT MAX(sequence) FROM session_events WHERE session_id=s.id AND ${agentMessageEventSQL("session_events")}),0) AS latest,
      COALESCE(r.last_read_agent_message_sequence,0) AS alreadyRead
      FROM sessions s LEFT JOIN session_read_receipts r ON r.session_id=s.id
      WHERE s.id=? AND s.deleted_at IS NULL ${onlyIfAcknowledged ? "AND COALESCE(r.last_read_agent_message_sequence,0)>=?" : ""}`,
      onlyIfAcknowledged ? [sessionId, Number(throughSequence)] : [sessionId]);
    if (!cursor && onlyIfAcknowledged) return null;
    if (!cursor) {
      const error = new Error("Session not found.");
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    const latest = Number(cursor.latest);
    const through = Number(throughSequence);
    if (!Number.isSafeInteger(through) || through < 0 || through > latest) {
      const error = new Error(`Invalid read sequence: expected an integer from 0 through ${latest}.`);
      error.code = "INVALID_READ_SEQUENCE";
      throw error;
    }
    const alreadyRead = Number(cursor.alreadyRead);
    return { latest, alreadyRead, through };
  }

  markSessionMessagesRead(sessionId, throughSequence, reportChange = false) {
    const {latest, alreadyRead, through} = this.sessionReadPosition(sessionId, throughSequence);
    if (alreadyRead >= through) {
      return {
        lastAgentMessageSequence: latest,
        lastReadMessageSequence: alreadyRead, ...(reportChange ? { changed: false } : {})
      };
    }
    const timestamp = new Date().toISOString();
    this.db.run(`
      INSERT INTO session_read_receipts (
        session_id, last_read_agent_message_sequence, updated_at
      ) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        last_read_agent_message_sequence = MAX(
          session_read_receipts.last_read_agent_message_sequence,
          excluded.last_read_agent_message_sequence
        ),
        updated_at = CASE
          WHEN excluded.last_read_agent_message_sequence > session_read_receipts.last_read_agent_message_sequence
          THEN excluded.updated_at ELSE session_read_receipts.updated_at END
    `, [sessionId, through, timestamp]);
    this.scheduleSave();
    return { lastAgentMessageSequence: latest, lastReadMessageSequence: through, ...(reportChange ? { changed: true } : {}) };
  }

  lastSessionEventSequence(sessionId) {
    const row = this.selectOne(
      "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM session_events WHERE session_id = ?",
      [sessionId]
    );
    return Number(row?.sequence ?? 0);
  }



  getSessionEventByIdentity(sessionId, eventId, sequence) {
    const row = this.selectOne(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM session_events WHERE session_id = ? AND event_id = ? AND sequence = ?`,
      [sessionId, eventId, Number(sequence)]
    );
    return row ? sessionEventFromRow(row) : null;
  }

  getSessionEvent(eventId) {
    const row = this.selectOne(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM session_events WHERE event_id = ?`,
      [eventId]
    );
    return row ? sessionEventFromRow(row) : null;
  }
}

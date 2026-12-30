import { createHash } from "node:crypto";
import { activeWorkerSessionSQL } from "../workerSessionScope.mjs";
import { historyVisibility /*, migrationComplete */ } from "../historyReadSources.mjs";
import { readChildOutlineActivity } from "./childOutlineActivity.mjs";
import { parseJson } from "../storedJson.mjs";
import { sessionEventFromRow } from "../sessionEventRow.mjs";
import { associateChecklistFailure, ACTIVE_USER_MESSAGE_STATUSES, isAgentNoise, normalizeStoredItem, normalizeStoredText } from "../storedTimelinePresentation.mjs";

// An item's `turn_status` is the Turn state captured when that item was
// written. Two ways it goes stale: the Turn settled after the item was stored,
// or the item never had a Turn row at all (legacy thread backfill and forks
// copy items without their Turns). Both are resolved here, in that order:
//   1. a terminal Turn row for the same (session, binding, turn) wins;
//   2. unbound history can inherit a settled Session. Bound deliveries and
//      early Provider items can precede turn.started for the next execution.
// Only rows still advertising an active Turn consult either table, so terminal
// history pays nothing extra.
const SETTLED_TURN_EXPRESSION = `COALESCE(
                     CASE WHEN lower(turn_status) IN ('running','inprogress','in_progress','processing','queued','pending','streaming','started','waiting_approval')
                       THEN COALESCE(
                         (SELECT turn.execution_status FROM session_turns turn
                           WHERE turn.session_id = session_items.session_id
                             AND turn.turn_id = session_items.turn_id
                             AND (session_items.binding_id IS NULL OR turn.binding_id = session_items.binding_id)
                             AND turn.execution_status IN ('completed','failed','cancelled')
                           LIMIT 1),
                         CASE WHEN session_items.binding_id IS NULL AND NOT EXISTS (
                             SELECT 1 FROM session_turns active
                             WHERE active.session_id = session_items.session_id
                               AND active.execution_status IN ('idle','running','blocked'))
                           THEN (SELECT CASE lower(sessions.status)
                                          WHEN 'complete' THEN 'completed'
                                          WHEN 'completed' THEN 'completed'
                                          WHEN 'failed' THEN 'failed'
                                          WHEN 'cancelled' THEN 'cancelled'
                                          WHEN 'canceled' THEN 'cancelled'
                                          WHEN 'interrupted' THEN 'cancelled'
                                        END
                                 FROM sessions WHERE sessions.id = session_items.session_id)
                         END)
                     END, turn_status) AS turn_status`;

const TURN_STATUS_COLUMN = SETTLED_TURN_EXPRESSION;
// Internal settlement reads (Provider projection) must see the stored value:
// they are the writers that converge it, so a read that already answers
// "completed" would make them skip the write.
const STORED_TURN_STATUS_COLUMN = `turn_status AS turn_status`;

export class TimelineReadRepository {
  constructor({ getDatabase, selectAll, selectOne, getSession }) {
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.getSession = getSession;
    const reader = {get: selectOne};
    this.getDatabase = getDatabase ?? (() => reader);
  }

  normalizeItem(item,provider,sessionId,operations=null,turns=null) {
    // Input creation includes its queue wait. Resolve the execution clock using
    // the same binding and turn for history, snapshots and incremental reads.
    if (item.type === "userMessage" && item.bindingId && item.turnId) {
      const turn = turns ? turns.get(JSON.stringify([item.bindingId, item.turnId])) : this.selectOne("SELECT started_at, ended_at, execution_status FROM session_turns WHERE session_id=? AND binding_id=? AND turn_id=?",
        [sessionId, item.bindingId, item.turnId]);
      if (turn) {
        item.executionTurn = { turnId: item.turnId, bindingId: item.bindingId, status: turn.execution_status,
          startedAt: turn.started_at, endedAt: turn.ended_at };
        if (turn.started_at) item.processStartedAt = turn.started_at;
      }
    }
    // Reconcile a completed reply's terminal status from the authoritative turn
    // so a late SSE drop does not leave a final answer rendered as in-flight.
    const card = item.type === "agentMessage" && (item.presentationText || item.text)?.includes("```corptie-ui");
    if (item.presentationRole === "final_answer" && item.bindingId && item.turnId
        && (card || !["completed", "cancelled", "failed"].includes(item.turnStatus))) {
      const turn = turns ? turns.get(JSON.stringify([item.bindingId, item.turnId])) : this.selectOne(`SELECT execution_status, final_item_id FROM session_turns
        WHERE session_id=? AND binding_id=? AND turn_id=? AND final_item_id=?
        LIMIT 1`, [sessionId, item.bindingId, item.turnId, item.id]);
      if (turn?.final_item_id === item.id && ["completed", "failed", "cancelled"].includes(turn.execution_status)) {
        item = { ...item, turnStatus: turn.execution_status, ...(card && turn.execution_status === "completed" && {interactionFinal:sessionId}) };
      }
    }
    const normalized = normalizeStoredItem(item,provider,operationId=>{
      if(operations)return operations.get(operationId) ?? null;
      const row=this.selectOne(`SELECT op.status,op.last_error,op.source_json,
        (SELECT d.last_error FROM message_deliveries d WHERE d.delivery_id=op.delivery_id AND d.session_id=op.session_id) delivery_error
        FROM agent_operations op WHERE op.operation_id=? AND op.session_id=?`,[operationId,sessionId]);
      return row?{status:row.status,lastError:[...new Set([row.last_error,row.delivery_error].filter(Boolean))].join('; ')||null,source:parseJson(row.source_json,{})}:null;
    });
    if (normalized?.interactionFinal && !item.interactionFinal) delete normalized.interactionFinal;
    return associateChecklistFailure(normalized, sessionId, this.selectOne);
  }

  messageHandlers(rows, sessionId) {
    const ids = rows.filter(row => row.type === "userMessage").map(row => row.id);
    const handlers = new Map();
    if (!ids.length) return handlers;
    // The origin request owns these dispatch IDs. A later assignment to the
    // same child must never become the handler of an older message.
    const records = this.selectAll(`SELECT r.message_id,r.status,r.phase,r.error_message,
        d.dispatch_id,d.status dispatch_status,l.logical_session_id worker_session_id,l.title,l.legacy_session_id,l.deletion_status,
        json_extract(a.state_json,'$.state') state,json_extract(a.state_json,'$.phase') child_phase,
        json_extract(a.state_json,'$.reason') reason,json_extract(d.request_json,'$.creation.title') requested_title
      FROM coordination_requests r LEFT JOIN json_each(r.dispatch_json) receipt ON true
      LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=json_extract(receipt.value,'$.dispatchId')
        AND d.parent_worker_session_id=r.parent_worker_session_id AND d.source_session_id=r.main_session_id
      LEFT JOIN coordination_progress_assignments a ON a.batch_id=d.progress_batch_id AND a.dispatch_id=d.dispatch_id
      LEFT JOIN logical_sessions l ON l.logical_session_id=d.target_worker_session_id AND ${activeWorkerSessionSQL}
      WHERE r.main_session_id=(SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=?)
        AND r.message_id IN (SELECT value FROM json_each(?)) ORDER BY r.message_id,receipt.key`,
    [sessionId, JSON.stringify(ids)]);
    const deliveryIds = [...new Set(records.filter(row => row.child_phase === "delivery" &&
      ["blocked", "waiting_dependency", "waiting_input"].includes(row.state)).map(row => row.worker_session_id).filter(Boolean))];
    const activities = deliveryIds.length ? readChildOutlineActivity(this.selectAll, deliveryIds).byWorkerSession : new Map();
    for (const row of records) {
      const child = Boolean(row.dispatch_id);
      const state = child ? row.state ?? row.dispatch_status : row.status;
      if (["idle","completed","cancelled","delivered","needs_review"].includes(state)
          && !(state === "needs_review" && ["delivery","reclamation"].includes(row.child_phase))) continue;
      if (row.deletion_status === "deleted" || (child && row.state === "accepted")) continue;
      const list = handlers.get(row.message_id) ?? [];
      list.push({ id: row.dispatch_id ?? "shadow", title: child ? row.title ?? row.requested_title ?? "子任务" : "影子会话",
        sessionId: child ? row.legacy_session_id : null, state, phase: child ? row.child_phase : row.phase,
        reason: child ? row.reason : row.error_message });
      const activity = row.child_phase === "delivery" && activities.get(row.worker_session_id);
      if (activity?.phase === "conflict_resolution" && activity.state === "waiting_input" && activity.sessionId) {
        Object.assign(list.at(-1), {state: activity.state, phase: activity.phase, sessionId: activity.sessionId,
          decisionMessageId: activity.messageId, decisionJobId: activity.jobId, reason: activity.reason});
      }
      handlers.set(row.message_id, list);
    }
    for (const list of handlers.values()) list.sort((a, b) => Number(b.state === "waiting_input") - Number(a.state === "waiting_input"));
    return handlers;
  }

  legacyTerminalOperations(rows,sessionId) {
    const ids=[];
    for(const row of rows) {
      if(row.type!=='userMessage')continue;
      // JSON.parse(null) and JSON.parse("null") return null, not the fallback.
      // Match normalizeStoredItem: only object metadata can override row fields.
      const parsed=parseJson(row.raw_metadata_json,null);
      const metadata=parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed : {};
      const terminal=['failed','cancelled'].includes(row.status);
      const declared=metadata.userMessageStatus ?? row.turn_status;
      // A terminal row may still carry an in-flight status, and an in-flight
      // row may be stale because its work settled before any Turn existed.
      // Both need the authoritative queue row, and one batched lookup serves
      // every message on the page.
      if(!terminal && !ACTIVE_USER_MESSAGE_STATUSES.includes(declared)
        && !ACTIVE_USER_MESSAGE_STATUSES.includes(row.status))continue;
      ids.push(metadata.operationId ?? row.id);
    }
    if(!ids.length)return new Map();
    const operations=this.selectAll(`SELECT op.operation_id,op.status,op.last_error,op.source_json,d.last_error AS delivery_error
      FROM agent_operations op LEFT JOIN message_deliveries d ON d.delivery_id=op.delivery_id AND d.session_id=op.session_id
      WHERE op.session_id=? AND op.operation_id IN (${ids.map(()=>'?').join(',')})`,[sessionId,...ids]);
    return new Map(operations.map(row=>[row.operation_id,{status:row.status,lastError:[...new Set([row.last_error,row.delivery_error].filter(Boolean))].join('; ')||null,source:parseJson(row.source_json,{})}]));
  }

//   // Bounded keyset scan using the existing latest index. No schema changes,
//   // provider history, raw metadata, or unbounded COUNT/OFFSET query.
//   readUserMessageNavigationPage(sessionId, { cursor = null, direction = "older" } = {}) {
//     let anchor = null;
//     if (cursor !== null) {
//       try {
//         if (typeof cursor !== "string" || cursor.length > 4096) throw new Error();
//         anchor = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
//         if (anchor.s !== sessionId || typeof anchor.t !== "string" || anchor.t.length > 128
//           || typeof anchor.i !== "string" || !anchor.i || anchor.i.length > 2048) throw new Error();
//       } catch { throw Object.assign(new Error("Invalid navigation cursor."), { statusCode: 400, code: "INVALID_NAVIGATION_CURSOR" }); }
//     }
//     if (!["older", "newer"].includes(direction) || (!anchor && direction === "newer")) {
//       throw Object.assign(new Error("Invalid navigation direction."), { statusCode: 400, code: "INVALID_NAVIGATION_DIRECTION" });
//     }
//     const ascending = direction === "newer";
//     const filter = historyVisibility(this.getDatabase());
//     const source = !filter && migrationComplete(this.getDatabase(),"navigation-messages-v1") ? "navigation_messages"
//       : `(SELECT id,session_id,turn_id,created_at,type,CASE WHEN COALESCE(presentation_role,'') NOT IN ('commentary','reasoning')
//         THEN substr(COALESCE(presentation_text,text,''),1,180) ELSE '' END AS preview FROM session_items WHERE 1 ${filter})`;
//     const rows = this.selectAll(`SELECT u.id, u.created_at,
//         u.preview,
//         (SELECT r.preview FROM ${source} r WHERE r.session_id=u.session_id AND r.turn_id=u.turn_id
//            AND r.type='agentMessage' AND r.preview<>''
//            AND (r.created_at,r.id)>(u.created_at,u.id)
//          ORDER BY r.created_at DESC,r.id DESC LIMIT 1) AS reply_preview
//       FROM ${source} u WHERE u.session_id=? AND u.type='userMessage'
//         ${anchor ? `AND (u.created_at,u.id) ${ascending ? ">" : "<"} (?,?)` : ""}
//       ORDER BY u.created_at ${ascending ? "ASC" : "DESC"}, u.id ${ascending ? "ASC" : "DESC"} LIMIT 128`,
//       [sessionId, ...(anchor ? [anchor.t, anchor.i] : [])]);
//     const entries = [];
//     let scanned = 0, bytes = 0;
//     for (const row of rows) {
//       const item = { id: row.id, createdAt: row.created_at, preview: row.preview.replace(/\s+/gu, " ").trim(),
//         replyPreview: row.reply_preview?.replace(/\s+/gu, " ").trim() ?? null };
//       if (Buffer.byteLength(item.id) > 2048) throw Object.assign(new Error("Message identity exceeds navigation limits."), { statusCode: 503, code: "NAVIGATION_ITEM_TOO_LARGE" });
//       const size = Buffer.byteLength(JSON.stringify(item));
//       if (entries.length && bytes + size > 100000) break;
//       entries.push(item);
//       bytes += size;
//       scanned += 1;
//     }
//     const used = rows.slice(0, scanned);
//     const newest = ascending ? used.at(-1) : used[0];
//     const oldest = ascending ? used[0] : used.at(-1);
//     const encode = row => row ? Buffer.from(JSON.stringify({ s: sessionId, t: row.created_at, i: row.id })).toString("base64url") : null;
//     const exists = (row, comparator) => row && this.selectOne(
//       `SELECT 1 AS found FROM session_items WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND type='userMessage' AND (created_at, id) ${comparator} (?, ?) LIMIT 1`,
//       [sessionId, row.created_at, row.id]);
//     return { schemaVersion: 1, items: ascending ? entries.reverse() : entries,
//       olderCursor: exists(oldest, "<") ? encode(oldest) : null,
//       newerCursor: exists(newest, ">") ? encode(newest) : null, scannedCount: scanned };
//   }

  getItems(sessionId, limit = 240, provider = "") {
    const pageLimit = Math.max(1, Math.min(500, Number.isFinite(limit) && Number(limit) > 0
      ? Math.floor(Number(limit))
      : 240));
    const rows = this.latestTimelineRowsWithConversationBoundaries(sessionId, pageLimit);
    const handlers = this.messageHandlers(rows, sessionId);
    const items = rows
      .map((row) => ({
        id: row.id, messageHandlers: handlers.get(row.id),
        turnId: row.turn_id,
        turnStatus: row.turn_status,
        type: row.type,
        title: row.title,
        text: normalizeStoredText(row.text, provider),
        options: parseJson(row.options_json, null),
        rawMetadataJSON: row.raw_metadata_json ?? null,
        bindingId: row.binding_id ?? null,
        presentationRole: row.presentation_role ?? null,
        presentationText: row.presentation_text ?? null,
        status: row.status,
        createdAt: row.created_at
      }))
      .filter((item) => !item.text || !isAgentNoise(item.text))
      .map((item) => this.normalizeItem(item, provider, sessionId)).filter(Boolean);
    return items;
  }

  // Product conversation only: no Provider transcript, tool payload, or raw metadata.
  readContextConversationPage(sessionId, { before = null, limit = 10, query = null } = {}) {
    const pageLimit = Math.max(1, Math.min(20, Number(limit) || 10));
    const terms = typeof query === "string" ? query.trim().split(/\s+/u).filter(Boolean).slice(0, 8)
      .map((term) => `%${term.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`) : [];
    const rows = this.selectAll(
      `SELECT id, turn_id, type, presentation_role, substr(text, 1, 6001) AS text, created_at
       FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND type IN ('userMessage', 'agentMessage')
         AND COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning')
         ${terms.length ? `AND (${terms.map(() => "text LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
         ${before ? "AND (created_at < ? OR (created_at = ? AND id < ?))" : ""}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      [sessionId, ...terms, ...(before ? [before.createdAt, before.createdAt, before.id] : []), pageLimit + 1]
    );
    const items = rows.slice(0, pageLimit).map((row) => ({
      id: row.id, turnId: row.turn_id, type: row.type,
      text: row.text ?? "", textTruncated: (row.text?.length ?? 0) > 6000,
      createdAt: row.created_at
    }));
    const tail = items.at(-1);
    return { items, hasMore: rows.length > pageLimit,
      nextCursor: rows.length > pageLimit && tail ? { createdAt: tail.createdAt, id: tail.id } : null };
  }

  readContextMessageChunk(sessionId, itemId, offset = 0, length = 2000, withContentTag = false) {
    const row = this.selectOne(
      `SELECT id, turn_id, type, created_at, length(text) AS text_length,
              substr(text, ?, ?) AS text
              ${withContentTag ? ", CASE WHEN length(text)>? THEN text END AS chunk_source" : ""}
       FROM session_items WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND id = ?
         AND type IN ('userMessage', 'agentMessage')
         AND COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning')`,
      [offset + 1, length, ...(withContentTag ? [length] : []), sessionId, itemId]
    );
    return row ? { id: row.id, turnId: row.turn_id, type: row.type,
      createdAt: row.created_at, text: row.text ?? "", totalCharacters: Number(row.text_length ?? 0),
      ...(row.chunk_source != null && { contentTag: createHash("sha256").update(row.chunk_source).digest("base64url") }) } : null;
  }

  // `rawTurnStatus` is for the settlement path only: it must observe what is
  // stored, otherwise a projected "completed" would make it skip the write
  // that converges the row. Every client-facing caller keeps the projection.
  getItemsForTurn(sessionId, turnId, provider = "", options = {}) {
    const turnStatusColumn = options?.rawTurnStatus ? STORED_TURN_STATUS_COLUMN : TURN_STATUS_COLUMN;
    const rows = this.selectAll(
      `SELECT id, turn_id, ${turnStatusColumn}, type, title, text, options_json,
              raw_metadata_json, binding_id, presentation_role, presentation_text,
              status, created_at
       FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND turn_id = ?
       ORDER BY created_at ASC, id ASC`,
      [sessionId, turnId]
    );
    return rows.map((row) => this.normalizeItem({
      id: row.id,
      turnId: row.turn_id,
      turnStatus: row.turn_status,
      type: row.type,
      title: row.title,
      text: normalizeStoredText(row.text, provider),
      options: parseJson(row.options_json, null),
      rawMetadataJSON: row.raw_metadata_json ?? null,
      bindingId: row.binding_id ?? null,
      presentationRole: row.presentation_role ?? null,
      presentationText: row.presentation_text ?? null,
      status: row.status,
      createdAt: row.created_at
    }, provider, sessionId)).filter(Boolean);
  }

  getFileChangeItemsForTurn(sessionId, turnId, provider = "", limit = 500, bindingId = null) {
    const pageLimit = Math.max(1, Math.min(500, Number(limit) || 500));
    const rows = this.selectAll(
      `SELECT id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
              raw_metadata_json, binding_id, presentation_role, presentation_text,
              status, created_at
       FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND turn_id = ? AND type = 'fileChange'
         ${bindingId ? "AND binding_id = ?" : ""}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      [sessionId, turnId, ...(bindingId ? [bindingId] : []), pageLimit + 1]
    );
    if (rows.length > pageLimit) {
      const error = new Error("The Turn contains too many file-change records for one safe operation.");
      error.code = "TURN_CHANGE_SET_TOO_LARGE";
      throw error;
    }
    return rows.map((row) => this.normalizeItem({
      id: row.id,
      turnId: row.turn_id,
      turnStatus: row.turn_status,
      type: row.type,
      title: row.title,
      text: normalizeStoredText(row.text, provider),
      options: parseJson(row.options_json, null),
      rawMetadataJSON: row.raw_metadata_json ?? null,
      bindingId: row.binding_id ?? null,
      presentationRole: row.presentation_role ?? null,
      presentationText: row.presentation_text ?? null,
      status: row.status,
      createdAt: row.created_at
    }, provider, sessionId)).filter(Boolean);
  }

  latestTimelineRowsWithConversationBoundaries(sessionId, pageLimit) {
    return this.latestTimelineWindowWithConversationBoundaries(sessionId, pageLimit, "history.items").rows;
  }

  latestTimelineWindowWithConversationBoundaries(sessionId, pageLimit, reason) {
    const columns = `id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
                     raw_metadata_json, binding_id, presentation_role, presentation_text,
                     status, created_at`;
    const baseRows = this.selectAll(
      `SELECT id, turn_id, turn_status, type, title, text, options_json,
              raw_metadata_json, binding_id, presentation_role, presentation_text,
              status, created_at
       FROM (
         SELECT id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
                raw_metadata_json, binding_id, presentation_role, presentation_text,
                status, created_at
         FROM session_items
         WHERE session_id = ? ${historyVisibility(this.getDatabase())}
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )
       ORDER BY created_at ASC, id ASC`,
      [sessionId, pageLimit], reason
    );
    const representedTurns = [...new Set(baseRows
      .filter((row) => row.type !== "userMessage" && row.type !== "agentMessage")
      .map((row) => row.turn_id)
      .filter(Boolean))].slice(-8);
    if (representedTurns.length === 0) {
      return {
        rows: baseRows,
        authoritativeItemIds: baseRows.map((row) => row.id),
        supplementalItemIds: []
      };
    }
    const placeholders = representedTurns.map(() => "?").join(", ");
    const conversationRows = this.selectAll(
      `SELECT rowid AS storage_order, ${columns} FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND turn_id IN (${placeholders})
         AND type IN ('userMessage', 'agentMessage')
       ORDER BY rowid ASC`,
      [sessionId, ...representedTurns]
    );
    const boundaryByTurn = new Map();
    for (const turnId of representedTurns) {
      const rows = conversationRows.filter((row) => row.turn_id === turnId);
      boundaryByTurn.set(turnId, {
        user: rows.find((row) => row.type === "userMessage") ?? null,
        agent: rows.findLast((row) => row.type === "agentMessage") ?? null
      });
    }
    const lastIndexByTurn = new Map();
    baseRows.forEach((row, index) => lastIndexByTurn.set(row.turn_id, index));
    const result = [];
    const emitted = new Set();
    for (let index = 0; index < baseRows.length; index += 1) {
      const row = baseRows[index];
      const boundary = boundaryByTurn.get(row.turn_id);
      if (boundary?.user && !emitted.has(boundary.user.id)) {
        result.push(boundary.user);
        emitted.add(boundary.user.id);
      }
      if (!emitted.has(row.id)) {
        result.push(row);
        emitted.add(row.id);
      }
      if (lastIndexByTurn.get(row.turn_id) === index
        && boundary?.agent && !emitted.has(boundary.agent.id)) {
        result.push(boundary.agent);
        emitted.add(boundary.agent.id);
      }
    }
    const authoritativeIDs = new Set(baseRows.map((row) => row.id));
    // A prompt from outside the raw tail can precede other conversations.
    // Include the intervening chat messages so scrolling past that prompt
    // cannot skip inputs which only appear on a later raw history page.
    const supplemental = result.filter(row => !authoritativeIDs.has(row.id));
    if (supplemental.length) {
      const earliestDate = supplemental.map(row => row.created_at).sort()[0];
      const first = baseRows[0];
      const context = this.selectAll(
        `SELECT ${columns} FROM session_items
         WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND created_at >= ? AND (created_at, id) < (?, ?)
           AND type IN ('userMessage', 'agentMessage')
           AND (type = 'userMessage' OR COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning'))
         ORDER BY created_at, id LIMIT ?`,
        [sessionId, earliestDate, first.created_at, first.id, pageLimit + 1]
      );
      if (context.length > pageLimit) {
        return { rows: baseRows, authoritativeItemIds: baseRows.map(row => row.id), supplementalItemIds: [] };
      }
      const missing = context.filter(row => !emitted.has(row.id));
      result.splice(result.findIndex(row => authoritativeIDs.has(row.id)), 0, ...missing);
    }
    return {
      rows: result,
      authoritativeItemIds: result.filter((row) => authoritativeIDs.has(row.id)).map((row) => row.id),
      supplementalItemIds: result.filter((row) => !authoritativeIDs.has(row.id)).map((row) => row.id)
    };
  }

  getTimelineItemWindow(
    sessionId,
    { anchorKind = "item", anchorId, before = 40, after = 40, provider = "" } = {}
  ) {
    const beforeLimit = Math.floor(Math.max(1, Math.min(200, Number(before) || 40)));
    const afterLimit = Math.floor(Math.max(1, Math.min(200, Number(after) || 40)));
    const columns = `id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
                     raw_metadata_json, binding_id, presentation_role, presentation_text,
                     status, created_at`;
    const anchorRows = anchorKind === "turn"
      ? this.selectAll(
        `SELECT ${columns} FROM session_items
         WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND turn_id = ?
         ORDER BY created_at ASC, id ASC LIMIT 200`,
        [sessionId, anchorId]
      )
      : this.selectAll(
        `SELECT ${columns} FROM session_items
         WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND id = ? LIMIT 1`,
        [sessionId, anchorId]
      );
    if (anchorRows.length === 0) return null;

    const firstAnchor = anchorRows[0];
    const lastAnchor = anchorRows.at(-1);
    const beforeRows = this.selectAll(
      `SELECT ${columns} FROM session_items INDEXED BY idx_session_items_latest
       WHERE session_id = ? ${historyVisibility(this.getDatabase())}
         AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      [sessionId, firstAnchor.created_at, firstAnchor.created_at, firstAnchor.id, beforeLimit]
    ).reverse();
    const afterRows = this.selectAll(
      `SELECT ${columns} FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())}
         AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      [sessionId, lastAnchor.created_at, lastAnchor.created_at, lastAnchor.id, afterLimit]
    );
    const rows = [...beforeRows, ...anchorRows, ...afterRows];
    const first = rows[0];
    const last = rows.at(-1);
    const hasEarlier = Boolean(this.selectOne(
      `SELECT 1 FROM session_items INDEXED BY idx_session_items_latest WHERE session_id = ? ${historyVisibility(this.getDatabase())}
       AND (created_at < ? OR (created_at = ? AND id < ?)) LIMIT 1`,
      [sessionId, first.created_at, first.created_at, first.id]
    ));
    const hasLater = Boolean(this.selectOne(
      `SELECT 1 FROM session_items WHERE session_id = ? ${historyVisibility(this.getDatabase())}
       AND (created_at > ? OR (created_at = ? AND id > ?)) LIMIT 1`,
      [sessionId, last.created_at, last.created_at, last.id]
    ));
    const handlers = this.messageHandlers(rows, sessionId);
    const operations=this.legacyTerminalOperations(rows,sessionId);
    return {
      items: rows.map((row) => this.normalizeItem({
        id: row.id, messageHandlers: handlers.get(row.id),
        turnId: row.turn_id,
        turnStatus: row.turn_status,
        type: row.type,
        title: row.title,
        text: normalizeStoredText(row.text, provider),
        options: parseJson(row.options_json, null),
        rawMetadataJSON: row.raw_metadata_json ?? null,
        bindingId: row.binding_id ?? null,
        presentationRole: row.presentation_role ?? null,
        presentationText: row.presentation_text ?? null,
        status: row.status,
        createdAt: row.created_at
      }, provider, sessionId, operations)).filter(Boolean),
      hasEarlier,
      hasLater
    };
  }

  getSessionTimelineHistoryPage(sessionId, { beforeId = null, limit = 200, provider = "" } = {}) {
    const pageLimit = Math.floor(Math.max(1, Math.min(200, Number(limit) || 200)));
    const columns = `id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
                     raw_metadata_json, binding_id, presentation_role, presentation_text,
                     status, created_at`;
    let boundary = null;
    if (beforeId) {
      boundary = this.selectOne(
        `SELECT created_at, id FROM session_items WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND id = ? LIMIT 1`,
        [sessionId, beforeId]
      );
      if (!boundary) {
        return { items: [], hasMoreHistory: false, historyItemsCount: 0, cursorStatus: "invalid" };
      }
    }
    const pageRows = this.selectAll(
      `SELECT ${columns} FROM session_items INDEXED BY idx_session_items_latest
       WHERE session_id = ? ${historyVisibility(this.getDatabase())}
         ${boundary ? "AND (created_at < ? OR (created_at = ? AND id < ?))" : ""}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      boundary
        ? [sessionId, boundary.created_at, boundary.created_at, boundary.id, pageLimit + 1]
        : [sessionId, pageLimit + 1]
    );
    const hasMoreHistory = pageRows.length > pageLimit;
    const rows = pageRows.slice(0, pageLimit).reverse();
    if (rows.length === 0) {
      return { items: [], hasMoreHistory: false, historyItemsCount: 0, cursorStatus: "exhausted" };
    }
    const handlers = this.messageHandlers(rows, sessionId);
    const operations=this.legacyTerminalOperations(rows,sessionId);
    return {
      items: rows.map((row) => this.normalizeItem({
        id: row.id, messageHandlers: handlers.get(row.id),
        turnId: row.turn_id,
        turnStatus: row.turn_status,
        type: row.type,
        title: row.title,
        text: normalizeStoredText(row.text, provider),
        options: parseJson(row.options_json, null),
        rawMetadataJSON: row.raw_metadata_json ?? null,
        bindingId: row.binding_id ?? null,
        presentationRole: row.presentation_role ?? null,
        presentationText: row.presentation_text ?? null,
        status: row.status,
        createdAt: row.created_at
      }, provider, sessionId, operations)).filter(Boolean),
      hasMoreHistory,
      // Exact remaining counts require a linear history scan and are not used
      // by the client. hasMoreHistory is the authoritative continuation signal.
      historyItemsCount: hasMoreHistory ? null : 0,
      cursorStatus: "found"
    };
  }

  getLatestTimelineItemWindow(sessionId, { limit = 200, provider = "", reason = "history.latest" } = {}) {
    const pageLimit = Math.floor(Math.max(1, Math.min(200, Number(limit) || 200)));
    const timelineWindow = this.latestTimelineWindowWithConversationBoundaries(sessionId, pageLimit, reason);
    const { rows, authoritativeItemIds, supplementalItemIds } = timelineWindow;
    // An existing Session with no Timeline items still has a valid, fully
    // authoritative local window. Returning null used to route the read into
    // the legacy detail/supplementary composer, which performed several
    // unrelated queue, collaboration, and automation queries per active
    // Session. Empty is data, not a cache miss.
    if (rows.length === 0) {
      return { items: [], hasEarlier: false, hasLater: false, historyItemsCount: 0 };
    }
    const authoritativeIDs = new Set(authoritativeItemIds);
    const first = rows.find((row) => authoritativeIDs.has(row.id));
    const hasEarlier = Boolean(this.selectOne(
      `SELECT 1 FROM session_items INDEXED BY idx_session_items_latest
       WHERE session_id = ? ${historyVisibility(this.getDatabase())}
         AND (created_at < ? OR (created_at = ? AND id < ?))
       LIMIT 1`,
      [sessionId, first.created_at, first.created_at, first.id]
    ));
    const handlers = this.messageHandlers(rows, sessionId);
    const operations=this.legacyTerminalOperations(rows,sessionId);
    return {
      items: rows.map((row) => this.normalizeItem({
        id: row.id, messageHandlers: handlers.get(row.id),
        turnId: row.turn_id,
        turnStatus: row.turn_status,
        type: row.type,
        title: row.title,
        text: normalizeStoredText(row.text, provider),
        options: parseJson(row.options_json, null),
        rawMetadataJSON: row.raw_metadata_json ?? null,
        bindingId: row.binding_id ?? null,
        presentationRole: row.presentation_role ?? null,
        presentationText: row.presentation_text ?? null,
        status: row.status,
        createdAt: row.created_at
      }, provider, sessionId, operations)).filter(Boolean),
      authoritativeItemIds,
      supplementalItemIds,
      hasEarlier,
      hasLater: false,
      historyItemsCount: hasEarlier ? null : 0
    };
  }

  listStoredTimelineEvents(sessionId, { beforeSequence = null, limit = 400 } = {}) {
    const pageLimit = Math.max(1, Math.min(500, Number(limit) || 400));
    const before = Number(beforeSequence);
    const hasBefore = Number.isSafeInteger(before) && before > 0;
    return this.selectAll(
      `SELECT event_id, session_id, log_id, sequence, type, producer, surface,
              source_event_seqs_json, call_id, source_json, payload_json, created_at
       FROM (
         SELECT event_id, session_id, log_id, sequence, type, producer, surface,
                source_event_seqs_json, call_id, source_json, payload_json, created_at
         FROM session_events
         WHERE session_id = ?
           ${hasBefore ? "AND sequence < ?" : ""}
           AND (type<>'SessionUserMessageCreated' OR NOT EXISTS (
             SELECT 1 FROM session_items i WHERE i.session_id=session_events.session_id
               AND i.id=json_extract(session_events.payload_json,'$.message.id') AND i.queue_visibility>0))
           AND type IN (
             'user/message', 'assistant/message', 'SessionUserMessageCreated',
             'CodexThreadCompleted', 'TaskCompleted', 'AgentTurnCompleted'
           )
         ORDER BY sequence DESC LIMIT ?
       )
       ORDER BY sequence ASC`,
      hasBefore ? [sessionId, before, pageLimit] : [sessionId, pageLimit]
    ).map(sessionEventFromRow);
  }

  getSessionItem(sessionId, itemId, includePending = true) {
    // Internal delivery, withdrawal and deletion commands need the stored row.
    return this.getSessionItems(sessionId, [itemId], undefined, new Map(), includePending)[0] ?? null;
  }

  getSessionItems(sessionId, ids, provider, turns = new Map(), includePending = false) {
    if (!ids.length) return [];
    const rows = this.selectAll(
      `SELECT id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
              raw_metadata_json, binding_id, presentation_role, presentation_text,
              status, created_at
       FROM session_items WHERE session_id = ? ${historyVisibility(this.getDatabase(), "session_items", includePending)} AND id IN (SELECT value FROM json_each(?))`,
      [sessionId, JSON.stringify(ids)]
    );
    if (!rows.length) return [];
    provider ??= this.getSession(sessionId)?.external?.provider ?? "";
    const missingTurns = new Map();
    for (const row of rows) {
      if (!row.turn_id || !row.binding_id || (row.type !== "userMessage" && row.presentation_role !== "final_answer")) continue;
      const key = JSON.stringify([row.binding_id, row.turn_id]);
      if (!turns.has(key)) missingTurns.set(key, row.turn_id);
    }
    if (missingTurns.size) {
      const turnRows = this.selectAll(`SELECT * FROM session_turns WHERE session_id=?
        AND turn_id IN (SELECT value FROM json_each(?))`, [sessionId, JSON.stringify([...new Set(missingTurns.values())])]);
      for (const key of missingTurns.keys()) turns.set(key, null);
      for (const turn of turnRows) turns.set(JSON.stringify([turn.binding_id, turn.turn_id]), turn);
    }
    const handlers = this.messageHandlers(rows, sessionId);
    const operations = this.legacyTerminalOperations(rows, sessionId);
    return rows.map(row => this.normalizeItem({
      id: row.id, messageHandlers: handlers.get(row.id),
      turnId: row.turn_id,
      turnStatus: row.turn_status,
      type: row.type,
      title: row.title,
      text: normalizeStoredText(row.text, provider),
      options: parseJson(row.options_json, null),
      rawMetadataJSON: row.raw_metadata_json ?? null,
      bindingId: row.binding_id ?? null,
      presentationRole: row.presentation_role ?? null,
      presentationText: row.presentation_text ?? null,
      status: row.status,
      createdAt: row.created_at
    }, provider, sessionId, operations, turns)).filter(Boolean);
  }

  getItemsForBinding(sessionId, bindingId, limit = 20_000, history = null) {
    const pageLimit = Math.max(1, Math.min(20_000, Number(limit) || 20_000));
    const provider = history?.providerId ?? this.getSession(sessionId)?.external?.provider ?? "";
    const args = [sessionId, bindingId];
    let cursor = "";
    if (history?.before) {
      const anchor = this.selectOne(`SELECT created_at FROM session_items
        WHERE session_id = ? AND binding_id = ? AND id = ? ${historyVisibility(this.getDatabase())}`, [...args,history.before]);
      if (!anchor) throw Object.assign(new Error("ANCHOR_NOT_FOUND"), {code:"ANCHOR_NOT_FOUND",statusCode:409});
      cursor = "AND (created_at,id) < (?,?)";
      args.push(anchor.created_at,history.before);
    }
    const rows = this.selectAll(
      `SELECT id, turn_id, ${TURN_STATUS_COLUMN}, type, title, text, options_json,
              raw_metadata_json, binding_id, presentation_role, presentation_text,
              status, created_at
       FROM session_items
       WHERE session_id = ? ${historyVisibility(this.getDatabase())} AND binding_id = ? ${cursor}
       ORDER BY ${history ? "created_at DESC, id DESC" : "created_at ASC, id ASC"} LIMIT ?`,
      [...args, pageLimit]
    );
    if (history) rows.reverse();
    return rows.map((row) => this.normalizeItem({
      id: row.id,
      turnId: row.turn_id,
      turnStatus: row.turn_status,
      type: row.type,
      title: row.title,
      text: normalizeStoredText(row.text, provider),
      options: parseJson(row.options_json, null),
      rawMetadataJSON: row.raw_metadata_json ?? null,
      bindingId: row.binding_id ?? null,
      presentationRole: row.presentation_role ?? null,
      presentationText: row.presentation_text ?? null,
      status: row.status,
      createdAt: row.created_at
    }, provider, sessionId)).filter(Boolean);
  }
}

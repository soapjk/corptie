import { MEMORY_OWNER_TYPES } from "../../application/memoryTaxonomy.mjs";
import { canAccessWorkerMemory, isWorkerMemorySource } from "../../application/memorySourceSession.mjs";
import { createCoordinationDelegationRecords } from "./business/coordinationDelegation.mjs";
import { writePreferenceIndex, readPreferenceCandidates } from "../preferenceIndex.mjs";
import { memorySequenceSource } from "../historyReadSources.mjs";
import { readSnapshotEntries, snapshotFields } from "../memoryRecallVersions.mjs";
import { readMemoryMessageWindow, readExtractionCandidates } from "../dispatchReadQueries.mjs";
import { activeMemoryIdsForSourceSql, readMemoryEvidence, readMessageMemoryMarkers, readProvenMemorySources } from "../memoryMessageSources.mjs";
import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";

const validMemoryOwner = "(owner_type <> 'workerSession' OR worker_session_id = owner_id)";

// Session readers enforce existing association rules on the same Store snapshot.
// Transactions and connection ownership stay with the caller.
export class MemorySkillRepository {
  constructor({ getDatabase, selectAll, selectOne, scheduleSave, getWorkerSession, getSession, getLogicalSession, afterCommit, runInTransaction }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
    this.afterCommit = afterCommit;
    this.runInTransaction = runInTransaction;
    this.getWorkerSession = getWorkerSession;
    this.getSession = getSession;
    this.getLogicalSession = getLogicalSession;
    this.records = { coordinationDelegation: createCoordinationDelegationRecords(this) };
  }

  get db() {
    return this.getDatabase();
  }

  readPreferenceCandidates(scope, query) {
    return readPreferenceCandidates(this, scope, query);
  }

  createMemory(input = {}) {
    return this.runInTransaction(() => this.insertMemory(input));
  }

  insertMemory(input) {
    if (input.ownerType === "work") input = { ...input, ownerType: "project" };
    const association = this.validateMemoryAssociation(input);
    const id = input.id ?? `memory:${randomUUID()}`;
    const now = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO memories (
        id, owner_type, owner_id, worker_session_id, kind, content, structured_json, tags_json,
        primary_topic, secondary_topics_json, keywords_json, applies_to_json, delivery_mode,
        base_confidence, confidence, recency_score, usage_count, last_accessed_at,
        source_type, source_session_id, source_event_sequence, source_event_seqs_json,
        promotion_status, promoted_skill_id, access_policy, trust_level, expires_at, replaces_memory_id, version,
        auto_applied, applied_at, revoked_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.ownerType,
        input.ownerId,
        association.workerSessionId,
        input.kind,
        input.content,
        JSON.stringify(input.structuredJson ?? {}),
        JSON.stringify(input.tags ?? []),
        input.primaryTopic ?? null,
        JSON.stringify(input.secondaryTopics ?? []),
        JSON.stringify(input.keywords ?? []),
        JSON.stringify(input.appliesTo ?? []),
        input.deliveryMode ?? "on_demand",
        input.baseConfidence ?? 0.5,
        input.confidence ?? input.baseConfidence ?? 0.5,
        input.recencyScore ?? 0,
        input.usageCount ?? 0,
        input.lastAccessedAt ?? null,
        input.sourceType ?? "user",
        input.sourceSessionId ?? null,
        input.sourceEventSequence ?? null,
        JSON.stringify(input.sourceEventSeqs ?? []),
        input.promotionStatus ?? "active",
        input.promotedSkillId ?? null,
        JSON.stringify(input.accessPolicy ?? {}),
        input.trustLevel ?? ((input.sourceType ?? "user") === "user" ? "trusted" : "untrusted"),
        input.expiresAt ?? null,
        input.replacesMemoryId ?? null,
        input.version ?? 1,
        input.autoApplied ? 1 : 0,
        input.appliedAt ?? null,
        input.revokedAt ?? null,
        now,
        now
      ]
    );
    const created = this.getMemory(id);
    writePreferenceIndex(this.db, created);
    this.scheduleSave();
    return created;
  }

  getMemory(id) {
    return this.selectOne(`SELECT * FROM memories WHERE id = ?`, [id]);
  }

  listMemoriesByOwner(ownerType, ownerId) {
    return this.selectAll(
      `SELECT * FROM memories WHERE owner_type = ? AND owner_id = ?
        AND ${validMemoryOwner} ORDER BY confidence DESC`,
      [ownerType, ownerId]
    );
  }

  setMemorySourcesChangedListener(listener) {
    this.sourcesChanged = listener;
  }

  notifySourceRows(rows) {
    if (rows.length) this.durableSourceRowsWriter?.(rows);
    if (this.sourcesChanged && rows.length) this.afterCommit(() => this.sourcesChanged?.(rows));
  }

  linkMemorySource({ sessionId, itemId, memoryId, eventSequence }) {
    this.db.run(`INSERT OR IGNORE INTO memory_message_sources(session_id,item_id,memory_id,event_sequence)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM session_items WHERE session_id = ? AND id = ?)`,
    [sessionId, itemId, memoryId, eventSequence, sessionId, itemId]);
    const inserted = this.db.getRowsModified() > 0;
    if (inserted) this.notifySourceRows([{ sessionId, itemId }]);
    return inserted;
  }

  listSourceItemsForMemories(memoryIds) {
    return this.selectAll(`SELECT DISTINCT session_id AS sessionId, item_id AS itemId FROM memory_message_sources
      WHERE memory_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(memoryIds)]);
  }

  copyMemorySources(sourceIds, memoryId) {
    this.db.run(`INSERT OR IGNORE INTO memory_message_sources(session_id,item_id,memory_id,event_sequence)
      SELECT session_id,item_id,?,MIN(event_sequence) FROM memory_message_sources
      WHERE memory_id IN (SELECT value FROM json_each(?)) GROUP BY session_id,item_id`, [memoryId, JSON.stringify(sourceIds)]);
    this.notifySourceRows(this.listSourceItemsForMemories([memoryId]));
  }

  listActiveMemoryMarkers(sessionId, itemIds) {
    return readMessageMemoryMarkers(this.db, { sessionId, itemIds });
  }

  backfillMemorySourcePage(afterRow = 0) {
    const key = "verified-message-sources-v1";
    if (this.selectOne("SELECT 1 FROM memory_extraction_metadata WHERE key = ?", [key])) return null;
    const rows = this.selectAll(`SELECT rowid AS cursor, id, source_session_id, source_type, source_event_sequence, source_event_seqs_json, structured_json
      FROM memories WHERE rowid > ? AND source_type = 'extracted' AND source_session_id IS NOT NULL
      ORDER BY rowid LIMIT 40`, [afterRow]);
    for (const memory of rows) {
      for (const event of readProvenMemorySources(this.db, memory)) {
        this.linkMemorySource({ sessionId: event.sessionId, itemId: event.memorySource.itemId,
          memoryId: memory.id, eventSequence: event.sequence });
      }
    }
    if (rows.length === 40) return rows.at(-1).cursor;
    this.db.run("INSERT OR IGNORE INTO memory_extraction_metadata(key) VALUES (?)", [key]);
    return null;
  }

  getSessionMemoryTopics(sessionId) {
    const row = this.selectOne("SELECT * FROM session_memory_topics WHERE session_id = ?", [sessionId]);
    return row ? { profile: safeJsonValue(row.profile_json, {}), messageSequence: row.message_sequence } : null;
  }

  upsertSessionMemoryTopics(sessionId, profile, messageSequence = 0) {
    this.db.run(`INSERT INTO session_memory_topics (session_id, profile_json, message_sequence, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET profile_json = excluded.profile_json,
      message_sequence = excluded.message_sequence, updated_at = excluded.updated_at`,
    [sessionId, JSON.stringify(profile), messageSequence, createdAtFromOrNow()]);
    this.scheduleSave();
  }

  listMemoriesForExtraction(ownerType, ownerId, limit = 100) {
    return this.selectAll(`SELECT * FROM memories WHERE owner_type = ? AND owner_id = ?
      AND ${validMemoryOwner} ORDER BY updated_at DESC LIMIT ?`, [ownerType, ownerId, limit]);
  }

  findMemoryByContent(ownerType, ownerId, content) {
    return this.selectOne(`SELECT * FROM memories WHERE owner_type = ? AND owner_id = ?
      AND ${validMemoryOwner} AND LOWER(TRIM(content)) = LOWER(TRIM(?))
      ORDER BY CASE WHEN revoked_at IS NOT NULL OR promotion_status IN ('archived','rejected','rolled_back','superseded') THEN 0
        WHEN promotion_status = 'active' THEN 1 ELSE 2 END, updated_at DESC, id LIMIT 1`, [ownerType, ownerId, content]);
  }

  enqueueCommittedMemoryMessage(sessionId, sequence) {
    const previous = Number.isSafeInteger(sequence) && this.selectOne(
      "SELECT reason,history_through_sequence FROM memory_extraction_jobs WHERE session_id = ?", [sessionId]);
    const firstLive = Number.isSafeInteger(sequence) && !previous?.history_through_sequence
      && previous?.reason !== "message_committed" && previous?.reason !== "history";
    const after = firstLive ? this.getMemoryExtractionProgress(sessionId) : 0;
    this.enqueueMemoryExtraction(sessionId, "message_committed", new Date(Date.now() + 2000).toISOString());
    if (firstLive && sequence - 1 > after && this.selectOne(`SELECT 1 FROM ${memorySequenceSource(this.db)}
        WHERE session_id = ? AND sequence > ? AND sequence < ? LIMIT 1`,
        [sessionId, after, sequence])) {
      this.db.run(`UPDATE memory_extraction_jobs SET history_after_sequence = ?, history_through_sequence = ?
        WHERE session_id = ?`, [after, sequence - 1, sessionId]);
      this.setMemoryExtractionProgress(sessionId, sequence - 1);
    }
  }

  advanceMemoryExtractionHistory(sessionId, sequence) {
    this.db.run(`UPDATE memory_extraction_jobs SET
      history_after_sequence = CASE WHEN ? < history_through_sequence THEN MAX(history_after_sequence, ?) END,
      history_through_sequence = CASE WHEN ? < history_through_sequence THEN history_through_sequence END
      WHERE session_id = ? AND history_after_sequence IS NOT NULL`, [sequence, sequence, sequence, sessionId]);
  }

  enqueueMemoryExtraction(sessionId, reason = "session_end", retryAt = null) {
    const now = createdAtFromOrNow();
    this.db.run(`INSERT INTO memory_extraction_jobs
      (session_id, reason, state, attempts, retry_at, created_at, updated_at)
      SELECT ?, ?, 'queued', 0, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND deleted_at IS NULL)
      ON CONFLICT(session_id) DO UPDATE SET
        reason = CASE WHEN excluded.reason = 'message_committed' THEN excluded.reason
          WHEN memory_extraction_jobs.state IN ('queued','running') THEN memory_extraction_jobs.reason ELSE excluded.reason END,
        state = CASE WHEN memory_extraction_jobs.state IN ('running', 'blocked', 'skipped')
          THEN memory_extraction_jobs.state ELSE 'queued' END,
        retry_at = CASE WHEN memory_extraction_jobs.state IN ('blocked', 'skipped')
          THEN memory_extraction_jobs.retry_at
          WHEN memory_extraction_jobs.state = 'queued' AND memory_extraction_jobs.last_error IS NULL
            THEN MIN(memory_extraction_jobs.retry_at, excluded.retry_at)
          WHEN memory_extraction_jobs.state = 'queued' AND memory_extraction_jobs.last_error IS NOT NULL
            AND memory_extraction_jobs.last_error <> 'MEMORY_DAILY_CALL_BUDGET'
            AND memory_extraction_jobs.retry_at > excluded.retry_at
          THEN memory_extraction_jobs.retry_at ELSE excluded.retry_at END,
        updated_at = CASE WHEN memory_extraction_jobs.state IN ('blocked', 'skipped')
          THEN memory_extraction_jobs.updated_at ELSE excluded.updated_at END`,
    [sessionId, reason, retryAt, now, now, sessionId]);
    this.scheduleSave();
  }

  // A job can outlive its Session: Sessions are soft-deleted while their
  // extraction jobs stay queued. Those rows can never complete — extraction
  // requires a live Session — so selecting them produced a zero-delay retry
  // loop that pegged the backend. Filter them at the source. The job row is
  // retained as a durable record; the scheduler settles it to `skipped`.
  nextMemoryExtractionJob(now = createdAtFromOrNow()) {
    return this.selectOne(`SELECT * FROM memory_extraction_jobs
      WHERE state IN ('queued', 'running') AND (retry_at IS NULL OR retry_at <= ?)
        AND EXISTS (SELECT 1 FROM sessions s
          WHERE s.id = memory_extraction_jobs.session_id AND s.deleted_at IS NULL)
      ORDER BY CASE WHEN reason = 'message_committed' THEN 0 ELSE 1 END, created_at, session_id LIMIT 1`, [now]);
  }

  nextMemoryExtractionWakeAt() {
    return this.selectOne(`SELECT MIN(COALESCE(retry_at, '1970-01-01T00:00:00.000Z')) AS retry_at
      FROM memory_extraction_jobs
      WHERE state IN ('queued', 'running')
        AND EXISTS (SELECT 1 FROM sessions s
          WHERE s.id = memory_extraction_jobs.session_id AND s.deleted_at IS NULL)`)?.retry_at ?? null;
  }

  countPendingMemoryExtractionJobs() {
    return Number(this.selectOne(`SELECT COUNT(*) AS count FROM memory_extraction_jobs
      WHERE state IN ('queued', 'running')
        AND EXISTS (SELECT 1 FROM sessions s
          WHERE s.id = memory_extraction_jobs.session_id AND s.deleted_at IS NULL)`)?.count ?? 0);
  }

  // Settle jobs whose Session went away while they were queued. Called on
  // scheduler start so an orphan cannot keep a future wake alive forever.
  skipDeletedSessionExtractionJobs() {
    const now = createdAtFromOrNow();
    const result = this.db.run(`UPDATE memory_extraction_jobs SET
      state = 'skipped', retry_at = NULL, last_error = 'SESSION_NOT_FOUND', updated_at = ?
      WHERE state IN ('queued', 'running')
        AND NOT EXISTS (SELECT 1 FROM sessions s
          WHERE s.id = memory_extraction_jobs.session_id AND s.deleted_at IS NULL)`, [now]);
    if (Number(result?.changes ?? 0) > 0) this.scheduleSave();
    return Number(result?.changes ?? 0);
  }

  resumeBlockedMemoryExtractionJobs() {
    const now = createdAtFromOrNow();
    this.db.run(`UPDATE memory_extraction_jobs SET state = 'queued', retry_at = ?, updated_at = ?, last_error = NULL
      WHERE ((state = 'blocked' AND last_error IN ('BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED',
        'BACKGROUND_EXECUTION_DISABLED', 'BACKGROUND_AGENT_UNAVAILABLE'))
        OR (state = 'queued' AND last_error = 'MEMORY_DAILY_CALL_BUDGET'))
        AND EXISTS (SELECT 1 FROM sessions WHERE id = session_id AND deleted_at IS NULL)`, [now, now]);
    this.scheduleSave();
  }

  finishMemoryExtractionJob(sessionId, { error = null, retryAt = null, hasMore = false, processedThrough = null,
    terminalState = null, expectedUpdatedAt = null } = {}) {
    const now = createdAtFromOrNow();
    const moreLive = processedThrough != null && Boolean(this.selectOne(`SELECT 1 FROM ${memorySequenceSource(this.db)}
      WHERE session_id = ? AND sequence > ? LIMIT 1`, [sessionId, processedThrough]));
    const live = !error && (hasMore || moreLive);
    this.db.run(`UPDATE memory_extraction_jobs SET
      state = CASE WHEN ? IS NOT NULL THEN ? WHEN ? OR history_after_sequence IS NOT NULL THEN 'queued' ELSE 'done' END,
      reason = CASE WHEN ? OR ? IS NOT NULL OR history_after_sequence IS NULL THEN reason ELSE 'history' END,
      attempts = CASE WHEN ? IS NOT NULL THEN attempts + 1 ELSE 0 END, retry_at = ?, last_error = ?, updated_at = ?,
      created_at = CASE WHEN ? OR history_after_sequence IS NOT NULL THEN ? ELSE created_at END
      WHERE session_id = ? AND (? IS NULL OR updated_at = ?)`,
    [error, terminalState ?? "queued", live ? 1 : 0, live ? 1 : 0, error, error, retryAt, error, now,
      hasMore ? 1 : 0, now, sessionId, expectedUpdatedAt, expectedUpdatedAt]);
    this.scheduleSave();
  }

  listMemoryExtractionJobs(limit = 100) {
    return this.selectAll(`SELECT * FROM memory_extraction_jobs
      ORDER BY updated_at DESC LIMIT ?`, [Math.max(1, Math.min(500, Number(limit) || 100))]);
  }

  getMemoryBySourceEvent({ ownerType, ownerId, sourceSessionId, sourceEventSequence }) {
    return this.selectOne(
      `SELECT * FROM memories
       WHERE owner_type = ? AND owner_id = ? AND source_session_id = ? AND source_event_sequence = ?
         AND ${validMemoryOwner}`,
      [ownerType, ownerId, sourceSessionId, sourceEventSequence]
    );
  }

  getMemoryExtractionProgress(sessionId) {
    return Number(this.selectOne(
      "SELECT last_event_sequence FROM memory_extraction_progress WHERE session_id = ?", [sessionId]
    )?.last_event_sequence ?? 0);
  }

  readMemoryEvidence(sessionId, sequences) {
    return readMemoryEvidence(this.db, sessionId, sequences);
  }

  readExtractionCandidates(input) { return readExtractionCandidates(this.db, input); }

  readMemoryMessageWindow(input) {
    return readMemoryMessageWindow(this.db, input);
  }

  setMemoryExtractionProgress(sessionId, sequence) {
    this.db.run(
      `INSERT INTO memory_extraction_progress (session_id, last_event_sequence, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_event_sequence = MAX(memory_extraction_progress.last_event_sequence, excluded.last_event_sequence),
         updated_at = excluded.updated_at`,
      [sessionId, sequence, createdAtFromOrNow()]
    );
    this.scheduleSave();
  }

  getMemoryBackfillProgress(sessionId) {
    return Number(this.selectOne(
      "SELECT last_event_sequence FROM memory_backfill_progress WHERE session_id = ?", [sessionId]
    )?.last_event_sequence ?? 0);
  }

  setMemoryBackfillProgress(sessionId, sequence) {
    this.db.run(
      `INSERT INTO memory_backfill_progress (session_id, last_event_sequence, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_event_sequence = MAX(memory_backfill_progress.last_event_sequence, excluded.last_event_sequence),
         updated_at = excluded.updated_at`,
      [sessionId, sequence, createdAtFromOrNow()]
    );
    this.scheduleSave();
  }

  getMemoryRememberOperation(sessionId, idempotencyKey) {
    return this.selectOne(
      `SELECT * FROM memory_remember_operations WHERE session_id = ? AND idempotency_key = ?`,
      [sessionId, idempotencyKey]
    );
  }

  createMemoryRememberOperation(input = {}) {
    const createdAt = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO memory_remember_operations (
        session_id, idempotency_key, request_fingerprint, project_id, memory_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [input.sessionId, input.idempotencyKey, input.requestFingerprint,
        input.projectId ?? null, input.memoryId, createdAt]
    );
    this.scheduleSave();
    return this.getMemoryRememberOperation(input.sessionId, input.idempotencyKey);
  }

  validateMemoryAssociation(input = {}) {
    const ownerType = input.ownerType;
    const ownerId = typeof input.ownerId === "string" ? input.ownerId.trim() : "";
    if (!MEMORY_OWNER_TYPES.includes(ownerType) || !ownerId) {
      throw memoryAssociationError("INVALID_MEMORY_ASSOCIATION", "A supported memory ownerType and ownerId are required.");
    }
    if (ownerType === "global") {
      if (ownerId !== "user:local" || input.workerSessionId != null) {
        throw memoryAssociationError("INVALID_MEMORY_ASSOCIATION", "Global Memory must belong to the local user.");
      }
      return { workerSessionId: null };
    }
    if (ownerType !== "workerSession") {
      if (input.workerSessionId != null && String(input.workerSessionId).trim()) {
        throw memoryAssociationError(
          "INVALID_MEMORY_ASSOCIATION",
          "workerSessionId is only valid for Worker Session memories."
        );
      }
      return { workerSessionId: null };
    }
    const workerSessionId = input.workerSessionId ?? ownerId;
    if (workerSessionId !== ownerId || input.ownerId !== ownerId) {
      throw memoryAssociationError(
        "INVALID_MEMORY_ASSOCIATION",
        "workerSessionId must match ownerId for Worker Session memories."
      );
    }
    const task = this.getWorkerSession(workerSessionId);
    if (!task) {
      throw memoryAssociationError("TASK_NOT_FOUND", `Worker Session not found: ${workerSessionId}`);
    }
    if (!task.legacy_session_id) {
      throw memoryAssociationError(
        "TASK_NOT_STARTED",
        "Worker Session memories cannot be created before execution starts."
      );
    }
    const sourceSession = input.sourceSessionId ? this.getSession(input.sourceSessionId) : null;
    // An explicit remember event belongs to the calling shadow. Extraction
    // and manual source claims still require the owner's own transcript.
    const delegatedRemember = sourceSession?.sessionPurpose === "coordinationShadow" && input.sourceType === "user"
      && canAccessWorkerMemory(this, task, sourceSession)
      && this.selectOne(`SELECT 1 FROM session_events WHERE session_id=? AND sequence=?
        AND type='memory/remember' AND producer='host-tool'
        AND json_extract(payload_json,'$.memoryId')=? AND json_extract(payload_json,'$.workerSessionId')=?`,
        [sourceSession.id, input.sourceEventSeqs?.[0] ?? null, input.id ?? null, task.id]);
    if (!delegatedRemember && !isWorkerMemorySource(task, sourceSession)) {
      throw memoryAssociationError(
        "INVALID_MEMORY_SOURCE_SESSION",
        "Worker memory requires an owner transcript or an authorized remember event."
      );
    }
    return { workerSessionId };
  }

  listMemoriesByKind(kind) {
    return this.selectAll(
      `SELECT * FROM memories WHERE kind = ? ORDER BY confidence DESC`,
      [kind]
    );
  }

  listAllMemories() {
    return this.selectAll(`SELECT * FROM memories ORDER BY updated_at DESC`);
  }

  listUnclassifiedMemories(limit = 20) {
    return this.selectAll(`SELECT * FROM memories WHERE primary_topic IS NULL
      AND revoked_at IS NULL AND promotion_status IN ('active', 'candidate')
      ORDER BY created_at, id LIMIT ?`, [limit]);
  }

  listMemoryPage(options = {}) {
    const ownerType = typeof options.ownerType === "string" && options.ownerType ? options.ownerType : null;
    const ownerId = typeof options.ownerId === "string" && options.ownerId ? options.ownerId : null;
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
    const cursor = options.cursor ?? null;
    const hasCursor = typeof cursor?.updatedAt === "string" && typeof cursor?.id === "string";
    const clauses = [validMemoryOwner];
    const params = [];
    if (options.sourceSessionId && options.sourceItemId) {
      clauses.push(`id IN (${activeMemoryIdsForSourceSql()})`);
      params.push(options.sourceSessionId, options.sourceItemId, createdAtFromOrNow());
    }
    if (ownerType && ownerId) {
      clauses.push("owner_type = ?", "owner_id = ?");
      params.push(ownerType, ownerId);
    }
    if (options.revokedOnly === true) clauses.push("revoked_at IS NOT NULL");
    else if (options.includeRevoked !== true) clauses.push("revoked_at IS NULL");
    if (options.status === "current") clauses.push("promotion_status IN ('active', 'candidate')");
    for (const [column, value] of [
      ["kind", options.kind],
      ["promotion_status", options.status === "current" ? null : options.status],
      ["source_type", options.sourceType],
      ["trust_level", options.trustLevel]
    ]) {
      if (typeof value === "string" && value) {
        clauses.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (typeof options.query === "string" && options.query) {
      clauses.push("(LOWER(content) LIKE ? OR LOWER(tags_json) LIKE ? OR LOWER(keywords_json) LIKE ?)");
      params.push(...Array(3).fill(`%${options.query.toLocaleLowerCase()}%`));
    }
    if (options.primaryTopic) { clauses.push("primary_topic = ?"); params.push(options.primaryTopic); }
    if (options.deliveryMode) { clauses.push("delivery_mode = ?"); params.push(options.deliveryMode); }
    if (options.appliesTo) {
      clauses.push("EXISTS (SELECT 1 FROM json_each(memories.applies_to_json) WHERE value = ?)");
      params.push(options.appliesTo);
    }
    if (hasCursor) {
      clauses.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
    }
    const rows = this.selectAll(
      `SELECT * FROM memories ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
      [...params, limit + 1]
    );
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const tail = items.at(-1);
    return {
      items,
      hasMore,
      nextCursor: hasMore && tail ? { updatedAt: tail.updated_at, id: tail.id } : null
    };
  }

  updateMemory(id, patch = {}) {
    return this.runInTransaction(() => this.applyMemoryUpdate(id, patch));
  }

  applyMemoryUpdate(id, patch) {
    const current = this.getMemory(id);
    if (!current) return null;
    this.db.run(
      `UPDATE memories SET
        content=?, structured_json=?, tags_json=?, primary_topic=?, secondary_topics_json=?,
        keywords_json=?, applies_to_json=?, delivery_mode=?, base_confidence=?, confidence=?, recency_score=?,
        usage_count=?, last_accessed_at=?, promotion_status=?, promoted_skill_id=?,
        access_policy=?, trust_level=?, expires_at=?, replaces_memory_id=?, version=?, auto_applied=?, applied_at=?, revoked_at=?, updated_at=?
       WHERE id=?`,
      [
        patch.content ?? current.content,
        JSON.stringify(patch.structuredJson ?? JSON.parse(current.structured_json || "{}")),
        JSON.stringify(patch.tags ?? JSON.parse(current.tags_json || "[]")),
        patch.primaryTopic !== undefined ? patch.primaryTopic : current.primary_topic,
        JSON.stringify(patch.secondaryTopics ?? JSON.parse(current.secondary_topics_json || "[]")),
        JSON.stringify(patch.keywords ?? JSON.parse(current.keywords_json || "[]")),
        JSON.stringify(patch.appliesTo ?? JSON.parse(current.applies_to_json || "[]")),
        patch.deliveryMode ?? current.delivery_mode,
        patch.baseConfidence ?? current.base_confidence,
        patch.confidence ?? current.confidence,
        patch.recencyScore ?? current.recency_score,
        patch.usageCount ?? current.usage_count,
        patch.lastAccessedAt ?? current.last_accessed_at,
        patch.promotionStatus ?? current.promotion_status,
        patch.promotedSkillId ?? current.promoted_skill_id,
        JSON.stringify(patch.accessPolicy ?? JSON.parse(current.access_policy || "{}")),
        patch.trustLevel ?? current.trust_level,
        patch.expiresAt !== undefined ? patch.expiresAt : current.expires_at,
        patch.replacesMemoryId !== undefined ? patch.replacesMemoryId : current.replaces_memory_id,
        patch.version ?? current.version,
        patch.autoApplied !== undefined ? (patch.autoApplied ? 1 : 0) : current.auto_applied,
        patch.appliedAt !== undefined ? patch.appliedAt : current.applied_at,
        patch.revokedAt !== undefined ? patch.revokedAt : current.revoked_at,
        createdAtFromOrNow(),
        id
      ]
    );
    if (patch.content != null && patch.content !== current.content) {
      this.db.run("DELETE FROM memory_embeddings WHERE memory_id = ?", [id]);
    }
    const updated = this.getMemory(id);
    if (["content", "structured_json", "keywords_json", "delivery_mode", "auto_applied"]
        .some(field => current[field] !== updated[field])) writePreferenceIndex(this.db, updated);
    this.scheduleSave();
    if ((this.sourcesChanged || this.durableSourceRowsWriter) && Object.keys(patch).some(key =>
      !["usageCount", "lastAccessedAt", "recencyScore"].includes(key))) {
      this.notifySourceRows(this.listSourceItemsForMemories([id]));
    }
    return updated;
  }

  deleteMemory(id) {
    const sources = this.sourcesChanged || this.durableSourceRowsWriter ? this.listSourceItemsForMemories([id]) : [];
    this.db.run(`DELETE FROM memories WHERE id = ?`, [id]);
    this.notifySourceRows(sources);
    this.scheduleSave();
  }

  createMemoryAudit(input = {}) {
    const id = input.id ?? `memory-audit:${randomUUID()}`;
    this.db.run(
      `INSERT INTO memory_audit (
        id, memory_id, action, actor_type, actor_id, reason,
        before_json, after_json, rollback_of, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.memoryId ?? null, input.action, input.actorType ?? "system", input.actorId ?? null,
        input.reason ?? null, input.before ? JSON.stringify(input.before) : null,
        input.after ? JSON.stringify(input.after) : null, input.rollbackOf ?? null, createdAtFromOrNow()]
    );
    this.scheduleSave();
    return this.getMemoryAudit(id);
  }

  getMemoryAudit(id) {
    return presentMemoryAudit(this.selectOne(`SELECT * FROM memory_audit WHERE id = ?`, [id]));
  }

  listMemoryAudit({ memoryId = null, limit = 200 } = {}) {
    const rows = memoryId
      ? this.selectAll(`SELECT * FROM memory_audit WHERE memory_id = ? ORDER BY created_at DESC LIMIT ?`, [memoryId, limit])
      : this.selectAll(`SELECT * FROM memory_audit ORDER BY created_at DESC LIMIT ?`, [limit]);
    return rows.map(presentMemoryAudit);
  }

  rollbackMemoryAudit(auditId, actorId = null) {
    const audit = this.getMemoryAudit(auditId);
    if (!audit?.memoryId || !audit.before) return null;
    const current = this.getMemory(audit.memoryId);
    if (!current) return null;
    const before = audit.before;
    const restored = this.updateMemory(current.id, {
      content: before.content,
      structuredJson: safeJsonValue(before.structured_json, before.structured ?? {}),
      tags: safeJsonValue(before.tags_json, before.tags ?? []),
      primaryTopic: before.primary_topic ?? before.primaryTopic ?? null,
      secondaryTopics: safeJsonValue(before.secondary_topics_json, before.secondaryTopics ?? []),
      keywords: safeJsonValue(before.keywords_json, before.keywords ?? []),
      appliesTo: safeJsonValue(before.applies_to_json, before.appliesTo ?? []),
      deliveryMode: before.delivery_mode ?? before.deliveryMode ?? "on_demand",
      confidence: before.confidence,
      promotionStatus: before.promotion_status ?? before.promotionStatus,
      promotedSkillId: before.promoted_skill_id ?? before.promotedSkillId,
      trustLevel: before.trust_level ?? before.trustLevel,
      expiresAt: before.expires_at ?? before.expiresAt ?? null,
      replacesMemoryId: before.replaces_memory_id ?? before.replacesMemoryId ?? null,
      revokedAt: before.revoked_at ?? before.revokedAt ?? null,
      version: Number(current.version ?? 1) + 1
    });
    this.createMemoryAudit({
      memoryId: current.id, action: "rollback", actorType: "user", actorId,
      reason: `Rollback ${auditId}`, before: current, after: restored, rollbackOf: auditId
    });
    return restored;
  }

  createMemoryRecallAudit(input = {}) {
    const id = input.id ?? `memory-recall:${randomUUID()}`;
    const createdAt = createdAtFromOrNow();
    const diagnostics = input.diagnostics ?? {};
    // Snapshots live in memory_recall_audit_entries. Keeping a second copy in
    // the audit body is what made one recall rewrite megabytes of identical
    // memory text, so the body only keeps the small scoring/injection fields.
    const { selectedEntries = [], candidateEntries = [], ...retainedDiagnostics } = diagnostics;
    const write = () => {
      this.db.run(
        `INSERT INTO memory_recall_audit (
          id, session_id, phase, mode, reason, scope_json, candidate_ids_json,
          selected_ids_json, diagnostics_json, injection_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.sessionId ?? null, input.phase, input.mode, input.reason,
          JSON.stringify(input.scope ?? {}), JSON.stringify(input.candidateIds ?? []),
          JSON.stringify(input.selectedIds ?? []), JSON.stringify(retainedDiagnostics),
          retainedDiagnostics.injection?.status ?? null, createdAt]
      );
      const refs = [];
      for (const [role, entries] of [["selected", selectedEntries], ["candidate", candidateEntries]]) {
        const byId = new Map(entries.map(entry => [entry.id, entry]));
        const ids = role === "selected" ? input.selectedIds ?? [...byId.keys()] : [...byId.keys()];
        for (const [position, memoryId] of ids.entries()) {
          const entry = byId.get(memoryId);
          let revision = input.revisions?.[role]?.[position] ?? null;
          // Older direct callers supply a captured entry without a revision.
          // Preserve its own evidence independently of the live version chain.
          if (revision === null && entry?.content != null && entry.snapshotAtRecall !== false) {
            const delta = JSON.stringify(snapshotFields(entry));
            revision = this.selectOne(`SELECT revision FROM memory_versions WHERE memory_id=? AND revision<0
              AND delta_json=? LIMIT 1`, [memoryId, delta])?.revision;
            if (revision == null) {
              revision = this.selectOne("SELECT min(coalesce(min(revision),0),0)-1 AS rev FROM memory_versions WHERE memory_id=?", [memoryId]).rev;
              this.db.run("INSERT INTO memory_versions VALUES(?,?,?,?)", [memoryId, revision, delta, createdAt]);
            }
          }
          refs.push([id, role, memoryId, position, revision]);
        }
      }
      this.db.run(`INSERT OR IGNORE INTO memory_recall_audit_entries(audit_id,role,memory_id,position,revision)
        SELECT value->>0,value->>1,value->>2,value->>3,value->>4 FROM json_each(?)`, [JSON.stringify(refs)]);
    };
    if (this.runInTransaction) this.runInTransaction(write); else write();
    this.scheduleSave();
    return {
      id, sessionId: input.sessionId ?? null, phase: input.phase, mode: input.mode,
      reason: input.reason, scope: input.scope ?? {}, candidateIds: input.candidateIds ?? [],
      selectedIds: input.selectedIds ?? [], diagnostics, createdAt
    };
  }

  listMemoryRecallAudit({ sessionId = null, memoryId = null, limit = 200 } = {}) {
    const conditions = [];
    const params = [];
    if (sessionId) { conditions.push("session_id = ?"); params.push(sessionId); }
    if (memoryId) {
      conditions.push(`coalesce(entry_set_id,a.id) IN (SELECT audit_id FROM memory_recall_audit_entries WHERE memory_id = ? AND role='selected')`);
      params.push(memoryId);
    }
    const rows = this.selectAll(`SELECT a.*, s.manifest FROM memory_recall_audit a
      LEFT JOIN memory_dispatch_snapshots s ON s.id=a.entry_set_id
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`, [...params, limit]);
    const snapshots = this.#recallSnapshots(rows.map((row) => row.entry_set_id ?? row.id));
    return rows.map((row) => {
      const diagnostics = safeJsonValue(row.diagnostics_json, {});
      const entries = snapshots.get(row.entry_set_id ?? row.id) ?? {};
      const manifest = row.manifest ? JSON.parse(row.manifest) : null;
      return {
        id: row.id, sessionId: row.session_id, phase: row.phase, mode: row.mode, reason: row.reason,
        scope: safeJsonValue(row.scope_json, {}), candidateIds: manifest ? (manifest.candidates ?? manifest.selected).map(([id]) => id) : safeJsonValue(row.candidate_ids_json, []),
        selectedIds: manifest ? manifest.selected.map(([id]) => id) : safeJsonValue(row.selected_ids_json, []),
        diagnostics: { ...diagnostics, ...entries },
        createdAt: row.created_at
      };
    });
  }

  // Rebuilds the recall snapshots of the given audits from the entries table.
  // Audits written before the split keep theirs inside diagnostics_json, and
  // audits whose snapshots were never recorded have none at all.
  #recallSnapshots(auditIds) {
    const byAudit = new Map();
    if (auditIds.length === 0) return byAudit;
    const rows = this.selectAll(`SELECT audit_id,role,memory_id,revision FROM memory_recall_audit_entries
      WHERE audit_id IN (SELECT value FROM json_each(?)) ORDER BY audit_id,role,position`, [JSON.stringify(auditIds)]);
    const snapshots = readSnapshotEntries(this.selectAll, rows);
    for (const row of rows) {
      const entry = snapshots.get(row.memory_id)?.get(row.revision);
      if (!entry && row.role === "selected") continue;
      if (!byAudit.has(row.audit_id)) byAudit.set(row.audit_id, {});
      const roles = byAudit.get(row.audit_id);
      (roles[row.role + "Entries"] ??= []).push(entry ?? {id:row.memory_id, snapshotAtRecall:false});
    }
    return byAudit;
  }

  listSessionMemoryHits(sessionId) {
    return this.presentMemoryHitRows(this.readLatestMemoryHitRows(sessionId));
  }

  presentMemoryHitRows(rows) {
    const snapshots = readSnapshotEntries(this.selectAll, rows);
    return rows.map(row => {
      const entry = snapshots.get(row.memory_id)?.get(row.revision);
      return { memoryId: row.memory_id, diagnostics: entry ? {selectedEntries: [entry]} : {},
        reason: row.reason, lastHitAt: row.created_at };
    });
  }

  readLatestMemoryHitRows(sessionId, position = null, limit = null) {
    const page = position
      ? `SELECT * FROM session_latest_memory_hits WHERE session_id=? AND created_at=? AND memory_id>?
         UNION ALL SELECT * FROM session_latest_memory_hits WHERE session_id=? AND created_at<?`
      : "SELECT * FROM session_latest_memory_hits WHERE session_id=?";
    const params = position ? [sessionId,position[0],position[1],sessionId,position[0]] : [sessionId];
    if (limit !== null) params.push(limit);
    return this.selectAll(`WITH winners AS MATERIALIZED (
      ${page} ORDER BY created_at DESC,memory_id ${limit === null ? "" : "LIMIT ?"})
      SELECT w.memory_id,e.revision,a.reason,w.created_at FROM winners w
      JOIN memory_recall_audit a ON a.id=w.audit_id
      JOIN memory_recall_audit_entries e ON e.audit_id=COALESCE(a.entry_set_id,a.id)
        AND e.role='selected' AND e.memory_id=w.memory_id
      ORDER BY w.created_at DESC,w.memory_id`, params);
  }

  listSessionMemoryHitsPage(sessionId, { limit = 20, cursor = null } = {}) {
    const invalid = () => Object.assign(new Error("Invalid memory hit page"), { code: "DETAIL_CURSOR_INVALID", status: 409 });
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw invalid();
    let position = null;
    if (cursor !== null) {
      if (typeof cursor !== "string" || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
      try { position = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw invalid(); }
      if (!Array.isArray(position) || position.length !== 2 || position.some(v => typeof v !== "string" || !v.length)
        || position[0].length > 64 || position[1].length > 256) throw invalid();
    }
    const rows = this.readLatestMemoryHitRows(sessionId, position, limit + 1);
    const items = this.presentMemoryHitRows(rows.slice(0, limit)), last = items.at(-1), hasMore = rows.length > limit;
    return { items, hasMore, nextCursor: hasMore
      ? Buffer.from(JSON.stringify([last.lastHitAt, last.memoryId])).toString("base64url") : null };
  }

  hasMemoryStartupRecall(sessionId) {
    return Boolean(this.selectOne(
      `SELECT 1 FROM memory_recall_audit
       WHERE session_id = ? AND phase = 'startup'
         AND injection_status IN ('provider_accepted', 'not_selected')
       LIMIT 1`, [sessionId]
    ));
  }

  updateMemoryRecallAuditInjection(id, status) {
    const row = this.selectOne(
      `SELECT injection_status, json_extract(diagnostics_json, '$.injection.status') AS recorded_status
       FROM memory_recall_audit WHERE id = ?`, [id]);
    if (!row) return false;
    if ((row.injection_status ?? row.recorded_status ?? null) === status) return false;
    // json_set keeps the audit body readable for callers that still ask for
    // diagnostics.injection, while the column answers the queries.
    this.db.run(
      `UPDATE memory_recall_audit
       SET injection_status = ?, diagnostics_json = json_set(diagnostics_json, '$.injection.status', ?)
       WHERE id = ?`, [status, status, id]);
    this.scheduleSave();
    return true;
  }

  // 置信度衰减（13）：按 factor 下调某 owner 下所有记忆的 confidence
  decayMemories(ownerType, ownerId, factor = 0.9) {
    this.db.run(
      `UPDATE memories SET confidence = confidence * ? WHERE owner_type = ? AND owner_id = ?`,
      [factor, ownerType, ownerId]
    );
    this.scheduleSave();
  }

  // 记忆访问：usage_count +1、recency 提升、刷新 last_accessed_at（供检索排序）
  touchMemory(id) {
    this.db.run(
      `UPDATE memories SET usage_count = usage_count + 1, recency_score = recency_score + 1, last_accessed_at = ? WHERE id = ?`,
      [createdAtFromOrNow(), id]
    );
    this.scheduleSave();
  }

  // 置信度衰减（13.6）：confidence = clamp(base × recency_score × (1 + 0.1 × min(usage,10)), 0, 1)
  // recency_score = exp(-λ·Δt_days)，λ 按 kind 衰减速度不同；confidence < 0.2 视为归档。
  applyConfidenceDecay(ownerType, ownerId, now = new Date()) {
    const mems = this.listMemoriesByOwner(ownerType, ownerId);
    const LAMBDA = {
      episodic: 0.05,
      lesson: 0.02,
      fact: 0.01,
      preference: 0.005,
      skill: 0.002,
      procedure: 0.002,
      dev_experience: 0.002
    };
    for (const m of mems) {
      const base = Number(m.base_confidence ?? 0.5);
      const usage = Number(m.usage_count ?? 0);
      const updated = m.updated_at ? new Date(m.updated_at) : now;
      const deltaDays = Math.max(0, (now - updated) / 86400000);
      const lambda = LAMBDA[m.kind] ?? 0.01;
      const recency = Math.exp(-lambda * deltaDays);
      const confidence = Math.min(1, Math.max(0, base * recency * (1 + 0.1 * Math.min(usage, 10))));
      const status = confidence < 0.2 ? "archived" : m.promotion_status ?? "active";
      this.db.run(
        `UPDATE memories SET confidence=?, recency_score=?, promotion_status=?, updated_at=? WHERE id=?`,
        [confidence, recency, status, createdAtFromOrNow(), m.id]
      );
    }
    this.scheduleSave();
    return this.listMemoriesByOwner(ownerType, ownerId);
  }

  // 晋升候选（13.7）：仅 owner=agent 的 skill/procedure/dev_experience 类记忆，
  // 且 confidence ≥ 0.7 且 usage_count ≥ 5。
  listPromotionCandidates() {
    return this.selectAll(
      `SELECT * FROM memories
        WHERE owner_type = 'agent'
          AND kind IN ('skill', 'procedure', 'dev_experience')
          AND confidence >= 0.7
          AND usage_count >= 5
          AND promotion_status != 'promoted_to_skill'
          AND trust_level = 'trusted'
          AND revoked_at IS NULL
        ORDER BY confidence DESC`
    );
  }

  // 晋升落库（13.7）：记忆 → SkillDraft → skills 表；保留溯源，原记忆标记 promoted_to_skill。
  promoteMemoryToSkill(memoryId, draft = {}) {
    const mem = this.getMemory(memoryId);
    if (!mem) return null;
    if (mem.trust_level !== "trusted") {
      throw memoryAssociationError(
        "UNTRUSTED_MEMORY_PROMOTION_FORBIDDEN",
        "Untrusted memory cannot be promoted to a Skill."
      );
    }
    const id = draft.id ?? `skill:${randomUUID()}`;
    const now = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO skills (
        id, name, scenario, trigger_condition, steps_json, risk_level,
        source_memory_id, source_agent_id, status, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        draft.name ?? `skill_${memoryId.split(":")[1]}`,
        draft.scenario ?? mem.content ?? "",
        draft.trigger ?? "",
        JSON.stringify(draft.steps ?? []),
        draft.riskLevel ?? "moderate",
        memoryId,
        mem.owner_id ?? null,
        draft.status ?? "draft",
        draft.version ?? 1,
        now,
        now
      ]
    );
    this.updateMemory(memoryId, {
      promotionStatus: "promoted_to_skill",
      promotedSkillId: id
    });
    this.createMemoryAudit({
      memoryId, action: "promote_to_skill", actorType: "system",
      before: mem, after: this.getMemory(memoryId), reason: `Promoted to ${id}`
    });
    this.scheduleSave();
    return this.getSkill(id);
  }

  // 独立创建技能草稿（12.6 none 三岔路 proposeSkill 用，无 source_memory 溯源）。
  createSkill(draft = {}) {
    const id = draft.id ?? `skill:${randomUUID()}`;
    const now = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO skills (
        id, name, scenario, trigger_condition, steps_json, risk_level,
        source_memory_id, source_agent_id, status, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        draft.name,
        draft.scenario ?? "",
        draft.trigger ?? "",
        JSON.stringify(draft.steps ?? []),
        draft.riskLevel ?? "moderate",
        draft.sourceMemoryId ?? null,
        draft.sourceAgentId ?? null,
        draft.status ?? "draft",
        draft.version ?? 1,
        now,
        now
      ]
    );
    this.scheduleSave();
    return this.getSkill(id);
  }

  getSkill(id) {
    return this.selectOne(`SELECT * FROM skills WHERE id = ?`, [id]);
  }

  listSkillsByAgent(agentId) {
    return this.selectAll(`SELECT * FROM skills WHERE source_agent_id = ? ORDER BY updated_at DESC`, [agentId]);
  }

  // 供 hub 发现：仅返回已发布（approved/published）的技能
  listDiscoverableSkills() {
    return this.selectAll(`SELECT * FROM skills WHERE status IN ('approved', 'published') ORDER BY updated_at DESC`);
  }

  updateSkillStatus(id, status) {
    this.db.run(`UPDATE skills SET status = ?, updated_at = ? WHERE id = ?`, [status, createdAtFromOrNow(), id]);
    this.scheduleSave();
    return this.getSkill(id);
  }

  // ===== 向量索引（12.7：embedding 语义召回；向量由 embedder 注入，存储只负责持久化）=====

  setMemoryEmbedding(memoryId, vector) {
    this.db.run(
      `INSERT INTO memory_embeddings (memory_id, vector, created_at) VALUES (?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET vector = excluded.vector, created_at = excluded.created_at`,
      [memoryId, JSON.stringify(vector), createdAtFromOrNow()]
    );
    this.scheduleSave();
  }

  getMemoryEmbedding(memoryId) {
    const row = this.selectOne(`SELECT vector FROM memory_embeddings WHERE memory_id = ?`, [memoryId]);
    if (!row) return null;
    try {
      return JSON.parse(row.vector);
    } catch {
      return null;
    }
  }

  // 返回 { memoryId, vector }[] 供 hub 做余弦相似度召回（内存中计算，万级片段 P95 < 20ms）
  listMemoryEmbeddings() {
    const rows = this.selectAll(`SELECT memory_id, vector FROM memory_embeddings`);
    return rows
      .map((row) => {
        try {
          return { memoryId: row.memory_id, vector: JSON.parse(row.vector) };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  deleteMemoryEmbedding(memoryId) {
    this.db.run(`DELETE FROM memory_embeddings WHERE memory_id = ?`, [memoryId]);
    this.scheduleSave();
  }
}

function memoryAssociationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}


function presentMemoryAudit(row) {
  if (!row) return null;
  return {
    id: row.id,
    memoryId: row.memory_id,
    action: row.action,
    actorType: row.actor_type,
    actorId: row.actor_id,
    reason: row.reason,
    before: safeJsonValue(row.before_json, null),
    after: safeJsonValue(row.after_json, null),
    rollbackOf: row.rollback_of,
    createdAt: row.created_at
  };
}

function safeJsonValue(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

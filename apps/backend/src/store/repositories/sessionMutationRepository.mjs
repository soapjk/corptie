import { retireArtifactReferenceTarget } from "./artifactRetention.mjs";
import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { inferSessionKind, assertExplicitSessionKind, SESSION_KIND } from "../../utils/sessionKinds.mjs";
import { assertManualSessionArchiveAllowed } from "../../domain/sessionArchivePolicy.mjs";
import { projectedWorkerSessionIdSQL, sessionOwnershipJoinsSQL } from "../storedSessionProjection.mjs";
import { attachWorkerProjection } from "./sessionOwnershipRepository.mjs";
import { requiredText, storeDomainError } from "../validation.mjs";
import { serializeActiveChoicePrompt, toSessionSummary, toRawStatus } from "../storedSessionInput.mjs";

// Uses the Store-owned connection and notification/transaction coordinator.
export class SessionMutationRepository {
  constructor({ getDatabase, selectOne, selectAll, scheduleSave, runInTransaction, getSession, listSessions, ensureSessionLog, assertSessionAssociation, getLogicalSessionByLegacySessionId, getLogicalSession, notifyTimelineDirty = () => {} }) {
    this.notifyTimelineDirty = notifyTimelineDirty;
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.scheduleSave = scheduleSave;
    this.runInTransaction = runInTransaction;
    this.getSession = getSession;
    this.listSessions = listSessions;
    this.ensureSessionLog = ensureSessionLog;
    this.assertSessionAssociation = assertSessionAssociation;
    this.getLogicalSessionByLegacySessionId = getLogicalSessionByLegacySessionId;
    this.getLogicalSession = getLogicalSession;
  }

  get db() { return this.getDatabase(); }

  touchSessionProjectionDependency(sessionId) {
    this.db.run(
      `UPDATE sessions SET archive_dependency_version = archive_dependency_version + 1
       WHERE id = ?`,
      [sessionId]
    );
    this.scheduleSave();
  }

  #reservation(input, sessionId, sessionKind) {
    requiredText(sessionId, "sessionId");
    if (input.parentLogicalSessionId !== undefined && input.parentWorkerSessionId !== undefined
        && input.parentLogicalSessionId !== input.parentWorkerSessionId)
      throw storeDomainError("SESSION_PARENT_SCOPE_MISMATCH", "Session parent changed.", 409);
    const workerSessionId = input.workerSessionId ?? (sessionKind === "worker" ? input.logicalSessionId ?? input.id : null);
    if (workerSessionId && input.logicalSessionId && input.logicalSessionId !== workerSessionId)
      throw storeDomainError("SESSION_BINDING_CHANGED", "A worker must use its own reservation.", 409);
    if (!workerSessionId && this.selectOne("SELECT 1 FROM logical_sessions WHERE logical_session_id=? OR legacy_session_id=?", [sessionId,sessionId]))
      throw storeDomainError("SESSION_BINDING_CHANGED", "Session ID is already reserved.", 409);
    return this.assertSessionAssociation({
      sessionId, sessionKind, workerSessionId, projectId:input.projectId, agentId:input.agentId,
      parentLogicalSessionId:input.parentWorkerSessionId !== undefined ? input.parentWorkerSessionId : input.parentLogicalSessionId
    });
  }

  upsertSession(session, { allowCreate = true } = {}) {
    // Read projection and owner together. Polling an existing Provider session
    // cannot move it between actors, projects or coordination delegations.
    const existing = this.selectOne(
      `SELECT sessions.*, projection_logical.logical_session_id AS logical_id,
         projection_logical.deleted_at AS owner_deleted_at, projection_logical.deletion_status,
         projection_logical.role_id,projection_logical.project_id AS owner_project_id,
         projection_logical.parent_logical_session_id AS owner_parent_id,
         projection_logical.session_kind AS owner_kind, ${projectedWorkerSessionIdSQL} AS worker_session_id
       FROM sessions ${sessionOwnershipJoinsSQL} WHERE sessions.id=?`, [session.id]);
    if ((!existing && !allowCreate) || existing?.deleted_at || existing?.owner_deleted_at
        || existing?.deletion_status === "deleted") return false;
    const suppliedKind = session.sessionKind == null ? null
      : assertExplicitSessionKind(session.sessionKind, { allowLegacy:true });
    const effectiveSessionKind = suppliedKind && suppliedKind !== SESSION_KIND.legacy ? suppliedKind
      : existing?.session_kind ?? (session.workerSessionId ? SESSION_KIND.worker : inferSessionKind({projectId:session.projectId}));
    const effectiveProjectId = session.projectId ?? existing?.project_id ?? null;
    if (existing && (effectiveSessionKind !== existing.session_kind || effectiveProjectId !== existing.project_id
        || (session.workerSessionId != null && session.workerSessionId !== existing.worker_session_id)
        || (session.logicalSessionId != null && session.logicalSessionId !== existing.logical_id)
        || (session.parentWorkerSessionId !== undefined && session.parentWorkerSessionId !== existing.owner_parent_id)
        || (session.parentLogicalSessionId !== undefined && session.parentLogicalSessionId !== existing.owner_parent_id)
        || (existing.logical_id && (existing.owner_project_id !== existing.project_id || existing.owner_kind !== existing.session_kind))
        || (existing.owner_kind === SESSION_KIND.worker && session.agentId != null && existing.role_id !== session.agentId))) {
      throw storeDomainError("SESSION_BINDING_CHANGED", "Provider projection does not match its Session.", 409);
    }
    const reservation = existing ? null : this.#reservation(session, session.id, effectiveSessionKind);
    const summary = toSessionSummary(session);
    const values = [
      session.id,
      reservation?.title ?? session.title,
      session.agentName || session.agent || "Agent",
      session.provider || session.external?.provider || "unknown",
      session.command || session.external?.source || null,
      JSON.stringify(session.args || []),
      session.cwd || session.external?.cwd || null,
      summary.status,
      summary.progress,
      summary.summary,
      session.accent || summary.accent || "cyan",
      createdAtFromOrNow(session.createdAt, session.updatedAt),
      createdAtFromOrNow(session.updatedAt),
      existing?.archived ?? reservation?.archived ?? (session.archived ? 1 : 0),
      existing?.pinned ?? reservation?.pinned ?? (session.pinned ? 1 : 0),
      Number.isFinite(session.sortOrder) ? session.sortOrder : existing ? existing.sort_order : this.nextTopSortOrder(session.archived === true),
      serializeActiveChoicePrompt(summary.suggestedOptions, summary.summary, session.activeChoicePrompt),
      JSON.stringify(toRawStatus(session)),
      effectiveProjectId,
      effectiveSessionKind,
      existing?.role_id ?? reservation?.role_id ?? session.agentId ?? existing?.agent_id ?? null
    ];

    // Change-detection: an UPDATE bumps the state_sync_clock revision (via the
    // sessions trigger) and fans out a change-set to every connected client, so a
    // no-op write is a real source of idle churn. Compare the normalized row against
    // what is already persisted and skip the write entirely when nothing changed.
    if (existing) {
      // Fields omitted by Provider polling retain their persisted storage
      // identity/order. Generating a fresh fallback here turns every poll into
      // a semantic UPDATE even though the visible Session is unchanged.
      values[1] = existing.title;
      values[11] = existing.created_at;
      const columns = [
        "title", "agent", "provider", "command", "args_json", "cwd", "status", "progress",
        "summary", "accent", "created_at", "updated_at", "archived", "pinned", "sort_order",
        "active_choice_json", "raw_json", "project_id", "session_kind", "agent_id"
      ];
      let changed = false;
      for (let i = 0; i < columns.length; i++) {
        if (columns[i] === "updated_at") continue;
        const next = values[i + 1];
        const prev = existing[columns[i]];
        // SQLite returns integers/bools as numbers and NULL for absent values;
        // normalize both sides so `0` matches `false` and `null` matches `undefined`.
        const a = next == null ? null : next;
        const b = prev == null ? null : prev;
        if (a !== b) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        this.ensureSessionLog(session.id);
        return;
      }
    }

    const persist = () => {
      if (reservation) attachWorkerProjection(this.db, reservation, session.id, session.agentId, createdAtFromOrNow());
      this.db.run(
        `INSERT INTO sessions (
          id, title, agent, provider, command, args_json, cwd, status, progress, summary, accent, created_at, updated_at, archived, pinned, sort_order, active_choice_json, raw_json, project_id, session_kind, agent_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ${existing ? `ON CONFLICT(id) DO UPDATE SET
          agent=excluded.agent,
          provider=excluded.provider,
          command=excluded.command,
          args_json=excluded.args_json,
          cwd=excluded.cwd,
          status=excluded.status,
          progress=excluded.progress,
          summary=excluded.summary,
          accent=excluded.accent,
          updated_at=excluded.updated_at,
          archived=excluded.archived,
          pinned=excluded.pinned,
          sort_order=excluded.sort_order,
          active_choice_json=excluded.active_choice_json,
          raw_json=excluded.raw_json,
          agent_id=COALESCE(excluded.agent_id, sessions.agent_id)` : ""}`,
        values
      );
      this.ensureSessionLog(session.id);
      this.scheduleSave();
    };
    return reservation ? this.runInTransaction(persist) : persist();
  }

  createSession(input = {}) {
    const id = input.id ?? input.workerSessionId ?? input.logicalSessionId ?? `session:${randomUUID()}`;
    const now = createdAtFromOrNow();
    const sessionKind = input.sessionKind == null
      ? input.workerSessionId ? SESSION_KIND.worker : inferSessionKind({projectId:input.projectId})
      : assertExplicitSessionKind(input.sessionKind);
    return this.runInTransaction(() => {
      const reservation = this.#reservation(input, id, sessionKind);
      if (reservation) attachWorkerProjection(this.db, reservation, id, input.agentId, now);
      this.db.run(
        `INSERT INTO sessions (
          id, title, agent, provider, command, args_json, cwd, status, progress, summary, accent,
          created_at, updated_at, archived, pinned, sort_order, active_choice_json, raw_json,
          project_id, session_kind, agent_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, reservation?.title ?? input.title ?? "新会话", input.agentName ?? "Agent",
          input.provider ?? "codex-app-server", input.command ?? null, JSON.stringify(input.args ?? []),
          input.cwd ?? null, input.status ?? "running", input.progress ?? 0,
          input.summary ?? "", input.accent ?? "cyan", now, now,
          reservation?.archived ?? (input.archived ? 1 : 0), reservation?.pinned ?? (input.pinned ? 1 : 0),
          input.sortOrder ?? null, input.activeChoiceJson ?? null, JSON.stringify(input.raw ?? {}),
          input.projectId ?? null, sessionKind, reservation?.role_id ?? input.agentId ?? null
        ]
      );
      this.ensureSessionLog(id);
      this.scheduleSave();
      return this.getSession(id);
    });
  }

  closeSession(id) {
    this.db.run(
      `UPDATE sessions SET status = 'completed', updated_at = ? WHERE id = ?`,
      [createdAtFromOrNow(), id]
    );
    this.scheduleSave();
    return this.getSession(id);
  }

  archiveSession(id, archived = true) {
    const session = this.getSession(id);
    if (!session) return null;
    assertManualSessionArchiveAllowed(session);
    const updatedAt = new Date().toISOString();
    return this.runInTransaction(() => {
      const sortOrder = this.nextTopSortOrder(archived);
      if (session.logicalSessionId) {
        this.db.run(`UPDATE logical_sessions SET archived=?,ownership_revision=ownership_revision+1,updated_at=?
          WHERE logical_session_id=? AND legacy_session_id=? AND session_kind='assistantChat' AND deleted_at IS NULL`,
        [Number(archived),updatedAt,session.logicalSessionId,id]);
        if (!this.db.getRowsModified()) throw storeDomainError("SESSION_BINDING_CHANGED", "Session changed.", 409);
      }
      this.db.run("UPDATE sessions SET archived=?,sort_order=?,updated_at=? WHERE id=?",
        [Number(archived),sortOrder,updatedAt,id]);
      if (!archived) this.clearSessionRuntimeReleaseReceipt(id);
      this.scheduleSave();
      return this.getSession(id);
    });
  }

  markSessionRuntimeReleased(sessionId, reason = "archived", releasedAt = new Date().toISOString()) {
    this.db.run(
      `INSERT INTO session_runtime_release_receipts (session_id, reason, released_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         reason=excluded.reason,
         released_at=excluded.released_at`,
      [sessionId, reason, releasedAt]
    );
    this.scheduleSave();
  }

  clearSessionRuntimeReleaseReceipt(sessionId) {
    this.db.run("DELETE FROM session_runtime_release_receipts WHERE session_id = ?", [sessionId]);
    this.scheduleSave();
  }

  pinSession(id, pinned = true) {
    this.db.run(`UPDATE logical_sessions SET pinned=?,updated_at=? WHERE legacy_session_id=? AND deleted_at IS NULL`,
      [Number(pinned),createdAtFromOrNow(),id]);
    if (!this.db.getRowsModified())
      this.db.run("UPDATE sessions SET pinned=? WHERE id=? AND deleted_at IS NULL", [Number(pinned),id]);
    this.scheduleSave();
    return this.getSession(id);
  }

  reorderSessions(sessionIds = []) {
    const ids = sessionIds.map((id) => String(id)).filter(Boolean);
    ids.forEach((id, index) => {
      this.db.run(
        "UPDATE sessions SET sort_order = ? WHERE id = ? AND sort_order IS NOT ?",
        [index, id, index]
      );
    });
    this.scheduleSave();
    return this.listSessions({ archived: false });
  }

  renameSession(id, title) {
    return this.runInTransaction(() => {
      const sessionName = requiredText(title, "title");
      const logical = this.getLogicalSessionByLegacySessionId(id) ?? this.getLogicalSession(id);
      const storageSessionId = logical?.legacySessionId ?? id;
      if (logical) {
        this.db.run('UPDATE logical_sessions SET title=?,ownership_revision=ownership_revision+1,updated_at=? WHERE logical_session_id=? AND deleted_at IS NULL',
          [sessionName, new Date().toISOString(), logical.logicalSessionId]);
        this.scheduleSave();
        return this.getSession(storageSessionId);
      }
      this.db.run("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        [sessionName, new Date().toISOString(), storageSessionId]);
      this.scheduleSave();
      return this.getSession(storageSessionId);
    });
  }

  setActiveChoicePrompt(sessionId, prompt = "", options = []) {
    const rawId = String(sessionId);
    const activeChoice = serializeActiveChoicePrompt(options, prompt);
    this.db.run(
      "UPDATE sessions SET active_choice_json = ?, updated_at = ? WHERE id = ?",
      [activeChoice, new Date().toISOString(), rawId]
    );
    this.scheduleSave();
    return this.getSession(rawId);
  }

  clearActiveChoicePrompt(sessionId) {
    const rawId = String(sessionId);
    this.db.run(
      "UPDATE sessions SET active_choice_json = NULL, updated_at = ? WHERE id = ? AND active_choice_json IS NOT NULL",
      [new Date().toISOString(), rawId]
    );
    const changed = this.db.getRowsModified() > 0;
    if (changed) this.scheduleSave();
    return { changed };
  }

  deleteSession(id, { deferItems = false } = {}) {
    const timestamp = new Date().toISOString();
    const existing = this.selectOne("SELECT deleted_at FROM sessions WHERE id = ?", [id]);
    if (!existing || existing.deleted_at) return false;
    this.runInTransaction(() => {
      this.db.run(
        `UPDATE agent_operations
         SET status = 'cancelled', completed_at = ?, updated_at = ?,
             last_error = COALESCE(last_error, 'Target Session was cleared or deleted before this message was processed.')
         WHERE session_id = ? AND status IN ('queued', 'running')`,
        [timestamp, timestamp, id]
      );
      // Retain the public key as deletion evidence. The worker deletion
      // workflow owns its own tombstone while it is reclaiming the workspace.
      this.db.run(`UPDATE provider_thread_bindings SET state='invalid',updated_at=?
        WHERE state='active' AND logical_session_id=(SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=?)`,
      [timestamp,id]);
      this.db.run(`UPDATE logical_sessions SET active_thread_id=NULL,active_workspace_id=NULL,
        deleted_at=?,updated_at=?,archived=1,pinned=0,routing_version=routing_version+1
        WHERE legacy_session_id=? AND deleted_at IS NULL AND deletion_status IS NOT 'deleting'`,
      [timestamp,timestamp,id]);
      this.db.run(
        `UPDATE agent_sessions SET unbound_at = COALESCE(unbound_at, ?)
         WHERE session_id = ? AND unbound_at IS NULL`,
        [timestamp, id]
      );
      retireArtifactReferenceTarget(this.db, "session", id);
      if (!deferItems) this.db.run("DELETE FROM session_items WHERE session_id = ?", [id]);
      this.db.run(
        `UPDATE sessions
         SET deleted_at = ?, status = 'deleted', progress = 1,
             archived = 1, pinned = 0, active_choice_json = NULL, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        [timestamp, timestamp, id]
      );
      this.notifyTimelineDirty(id, { quickMessagesChanged: true, quickMessagesGlobalChanged: true });
    });
    this.scheduleSave();
    return true;
  }

  initializeSortOrder() {
    const rows = this.selectAll(
      "SELECT id FROM sessions WHERE sort_order IS NULL AND deleted_at IS NULL ORDER BY archived ASC, updated_at DESC"
    );
    rows.forEach((row, index) => {
      this.db.run("UPDATE sessions SET sort_order = ? WHERE id = ?", [index, row.id]);
    });
  }

  nextTopSortOrder(archived = false) {
    const row = this.selectOne(
      "SELECT MIN(sort_order) AS min_order FROM sessions WHERE archived = ? AND deleted_at IS NULL",
      [archived ? 1 : 0]
    );
    const minOrder = Number(row?.min_order);
    return Number.isFinite(minOrder) ? minOrder - 1 : 0;
  }
}

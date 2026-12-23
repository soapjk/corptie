import { createCoordinationDelegationRecords } from "./business/coordinationDelegation.mjs";
import { coordinationDelegation } from "../../domain/coordinationDelegation.mjs";
import { ACTIVE_DELIVERY_STATUSES, ACTIVE_DELIVERY_STATUSES_WITH_QUEUED } from "../../domain/sessionActivityPolicy.mjs";
import { randomUUID } from "node:crypto";
import { normalizeSessionTitle } from "../../utils/sessionTitles.mjs";
import { SESSION_KIND, assertExplicitSessionKind } from "../../utils/sessionKinds.mjs";
import { requiredText, storeDomainError } from "../validation.mjs";
import { assertWorkerSessionScope, assertWorktreeAssignable, attachWorkerProjection } from "./sessionOwnershipRepository.mjs";
import { ordinarySessionSQL } from "../storedSessionProjection.mjs";
import { parseJson } from "../storedJson.mjs";

import { queuedChildInstruction } from "../mailboxDeliveryEvidence.mjs";

export class SessionRouteRepository {
  constructor({
    getDatabase,
    selectOne,
    scheduleSave,
    getSession,
    selectAll,
    runInTransaction,
    getGitWorktree,
    getWorkerSession
  }) {
    this.getDatabase = getDatabase;
    this.records = { coordinationDelegation: createCoordinationDelegationRecords(this) };
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
    this.getSession = getSession;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.getGitWorktree = getGitWorktree;
    this.getWorkerSession = getWorkerSession;
  }

  get db() {
    return this.getDatabase();
  }

  createLogicalSessionRoute(input) {
    const logicalSessionId = requiredText(input?.logicalSessionId, "logicalSessionId");
    const providerThreadId = requiredText(input?.providerThreadId, "providerThreadId");
    const providerId = requiredText(input?.providerId ?? "codex-app-server", "providerId");
    const providerSessionId = requiredText(input?.providerSessionId ?? providerThreadId, "providerSessionId");
    const bindingId = requiredText(input?.bindingId ?? `binding:${randomUUID()}`, "bindingId");
    const boundCwd = requiredText(input?.boundCwd, "boundCwd");
    const timestamp = input.createdAt || new Date().toISOString();
    const legacySessionId = input.legacySessionId ?? null;
    this.runInTransaction(() => {
      const existing = this.selectOne(`SELECT l.*, ${ordinarySessionSQL("l")} AS ordinary
        FROM logical_sessions l WHERE l.logical_session_id=?`, [logicalSessionId]);
      const projection = legacySessionId && this.selectOne(`SELECT id,title,project_id,session_kind,agent_id,archived,pinned
        FROM sessions WHERE id=? AND deleted_at IS NULL`, [legacySessionId]);
      const fail = () => { throw storeDomainError("SESSION_BINDING_CHANGED", "Session reservation or route changed.", 409); };
      if (legacySessionId && !projection) fail();
      assertWorktreeAssignable(this, input.worktreeId);
      const kind = assertExplicitSessionKind(input.sessionKind ?? projection?.session_kind ?? SESSION_KIND.assistantChat);
      const projectId = input.projectId ?? projection?.project_id ?? null;
      const roleId = input.agentId ?? input.mainAgentId ?? projection?.agent_id ?? null;
      if (input.parentWorkerSessionId !== undefined && input.parentLogicalSessionId !== undefined
          && input.parentWorkerSessionId !== input.parentLogicalSessionId) fail();
      if (input.agentId != null && input.mainAgentId != null && input.agentId !== input.mainAgentId) fail();
      if (projection && (projection.project_id !== projectId || projection.session_kind !== kind
          || (projection.agent_id && roleId !== projection.agent_id))) fail();
      if (input.workerSessionId != null && (kind !== SESSION_KIND.worker || input.workerSessionId !== logicalSessionId)) fail();
      if (kind !== SESSION_KIND.worker && (input.parentWorkerSessionId != null || input.parentLogicalSessionId != null)) fail();
      if (existing) {
        if (existing.active_thread_id || existing.transition_state || existing.deleted_at || existing.deletion_status
            || existing.session_kind !== kind || existing.project_id !== projectId
            || (existing.role_id && roleId && existing.role_id !== roleId)
            || (existing.legacy_session_id && existing.legacy_session_id !== legacySessionId)
            || (existing.active_workspace_id && existing.active_workspace_id !== input.worktreeId)
            || (existing.repository_id && existing.repository_id !== input.repositoryId)
            || !existing.ordinary) fail();
        if (kind === SESSION_KIND.worker) {
          if (!projection || projection.archived) fail();
          assertWorkerSessionScope(existing, {sessionId:legacySessionId,projectId,agentId:roleId,
            parentLogicalSessionId:input.parentWorkerSessionId !== undefined ? input.parentWorkerSessionId : input.parentLogicalSessionId});
          if (!existing.legacy_session_id)
            attachWorkerProjection(this.db, existing, legacySessionId, roleId, timestamp);
        } else if (existing.legacy_session_id !== legacySessionId) fail();
        // Preserve the reservation's title, parent, lifecycle and revision.
        this.db.run(`UPDATE logical_sessions SET active_workspace_id=?,repository_id=?,updated_at=?
          WHERE logical_session_id=? AND legacy_session_id IS ? AND active_thread_id IS NULL
            AND transition_state IS NULL AND deleted_at IS NULL`,
        [input.worktreeId ?? null, input.repositoryId ?? null, timestamp, logicalSessionId, legacySessionId]);
        if (this.db.getRowsModified() !== 1) fail();
      } else {
        // A new chat may acquire its first route here. Worker routes always
        // target an explicit reservation, never a newly allocated second ID.
        if (kind === SESSION_KIND.worker
            || (kind === SESSION_KIND.projectChat && !projectId)
            || (kind === SESSION_KIND.assistantChat && projectId)
            || this.selectOne(`SELECT 1 FROM logical_sessions
              WHERE legacy_session_id=? OR logical_session_id=? OR legacy_session_id=?
              UNION ALL SELECT 1 FROM sessions WHERE id=? AND id IS NOT ? LIMIT 1`,
              [legacySessionId,legacySessionId,logicalSessionId,logicalSessionId,legacySessionId])) fail();
        this.db.run(`INSERT INTO logical_sessions (
          logical_session_id,legacy_session_id,active_workspace_id,repository_id,routing_version,pinned,
          archived,created_at,updated_at,project_id,title,lifecycle_state,session_kind,role_id,creation_state
        ) VALUES (?,?,?,?,1,?,?,?,?,?,?,'in_progress',?,?,'ready')`,
        [logicalSessionId,legacySessionId,input.worktreeId ?? null,input.repositoryId ?? null,
          projection?.pinned ?? Number(Boolean(input.pinned)),projection?.archived ?? Number(Boolean(input.archived)),
          timestamp,timestamp,projectId,input.title ?? projection?.title ?? input.sessionName ?? logicalSessionId,kind,roleId]);
      }
      this.db.run(
        `INSERT INTO provider_thread_bindings (
          provider_thread_id, binding_id, provider_id, provider_session_id,
          logical_session_id, worktree_id, bound_cwd,
          parent_thread_id, parent_binding_id, forked_at_turn_id, instruction_sources_json,
          permission_snapshot_json, provider_metadata_json,
          routing_version, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?,
          (SELECT routing_version FROM logical_sessions WHERE logical_session_id=?), 'active', ?, ?)`,
        [
          providerThreadId,
          bindingId,
          providerId,
          providerSessionId,
          logicalSessionId,
          input.worktreeId || null,
          boundCwd,
          JSON.stringify(input.instructionSources ?? []),
          JSON.stringify(input.permissionSnapshot ?? {}),
          JSON.stringify(input.providerMetadata ?? {}),
          logicalSessionId,
          timestamp,
          timestamp
        ]
      );
      this.db.run(
        "UPDATE logical_sessions SET active_thread_id = ? WHERE logical_session_id = ?",
        [providerThreadId, logicalSessionId]
      );
      this.assertLogicalSessionRoute(logicalSessionId);
    });
    this.scheduleSave();
    return this.getLogicalSession(logicalSessionId);
  }

  getLogicalSession(logicalSessionId) {
    return this.#readLogicalSession("logical_session_id", logicalSessionId);
  }

  getLogicalSessionByLegacySessionId(legacySessionId) {
    return this.#readLogicalSession("legacy_session_id", legacySessionId);
  }

  // Both keys have unique indexes. Routine route reads need no execution
  // evidence or second trip to resolve a public projection.
  #readLogicalSession(column, id) {
    const row = this.selectOne(
      `SELECT l.logical_session_id,l.project_id,l.parent_logical_session_id,l.lifecycle_state,l.deletion_status,
        l.session_kind,l.role_id,l.legacy_session_id,l.active_thread_id,l.active_workspace_id,l.repository_id,
        l.routing_version,l.ownership_revision,l.transition_state,l.title,l.pinned,l.archived,l.created_at,l.updated_at,
        b.binding_id,b.provider_id,b.provider_session_id,b.provider_thread_id,b.worktree_id,b.bound_cwd,
        b.parent_thread_id,b.parent_binding_id,b.forked_at_turn_id,b.instruction_sources_json,
        b.permission_snapshot_json,b.provider_metadata_json,b.binding_generation,b.capability_revision,b.state,
        b.created_at AS binding_created_at,b.updated_at AS binding_updated_at,
        b.routing_version AS binding_routing_version
       FROM logical_sessions l
       LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
         AND b.logical_session_id=l.logical_session_id AND b.state='active'
       WHERE l.${column} = ? AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'`,
      [id]
    );
    if (!row) return null;
    return {
      logicalSessionId: row.logical_session_id,
      projectId: row.project_id ?? null,
      parentLogicalSessionId: row.parent_logical_session_id ?? null,
      lifecycleState: row.lifecycle_state,
      ...(row.deletion_status && {deleting:true}),
      sessionKind: row.session_kind ?? null,
      agentId: row.role_id ?? null,
      legacySessionId: row.legacy_session_id,
      activeThreadId: row.active_thread_id,
      activeWorkspaceId: row.active_workspace_id,
      repositoryId: row.repository_id,
      routingVersion: Number(row.routing_version),
      ownershipRevision: Number(row.ownership_revision ?? 1),
      transitionState: row.transition_state,
      sessionName: row.title,
      title: row.title,
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      activeBinding: row.binding_id
        ? providerThreadBindingFromRow({ ...row, created_at: row.binding_created_at,
          updated_at: row.binding_updated_at, routing_version: row.binding_routing_version })
        : null
    };
  }

  getLogicalSessionByName(sessionName) {
    const matches = this.findLogicalSessionsByName(sessionName);
    return matches.length === 1 ? matches[0] : null;
  }

  findLogicalSessionsByName(sessionName) {
    const alias = String(sessionName ?? "").trim().replace(/^[@＠]\s*/, "");
    const key = normalizeSessionTitle(alias);
    if (!key) return [];
    const rows = this.selectAll(`SELECT l.logical_session_id,l.title FROM logical_sessions l
      JOIN sessions s ON s.id=l.legacy_session_id AND s.deleted_at IS NULL
        AND s.session_kind=l.session_kind AND s.project_id IS l.project_id
      WHERE l.deleted_at IS NULL AND l.deletion_status IS NULL AND ${ordinarySessionSQL("l")}
        AND (l.session_kind<>'worker' OR l.creation_state='ready')`);
    return rows.filter(row => normalizeSessionTitle(row.title) === key)
      .map(row => this.getLogicalSession(row.logical_session_id)).filter(Boolean);
  }

  getLogicalSessionByProviderThreadId(providerThreadId) {
    const row = this.selectOne(
      "SELECT logical_session_id FROM provider_thread_bindings WHERE provider_thread_id = ?",
      [providerThreadId]
    );
    return row ? this.getLogicalSession(row.logical_session_id) : null;
  }

  getLogicalSessionByProviderSessionId(providerId, providerSessionId) {
    const row = this.selectOne(
      `SELECT logical_session_id FROM provider_thread_bindings
       WHERE provider_id = ? AND provider_session_id = ? AND state = 'active'`,
      [providerId, providerSessionId]
    );
    return row ? this.getLogicalSession(row.logical_session_id) : null;
  }

  deleteLogicalSessionByLegacySessionId(legacySessionId) {
    const row = this.selectOne(
      "SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id = ? AND deleted_at IS NULL",
      [legacySessionId]
    );
    if (!row) return false;
    const timestamp = new Date().toISOString();
    this.runInTransaction(() => {
      // Provider bindings and the Logical Session remain as immutable routing
      // evidence for startup/recovery audit rows. Clearing the active route
      // makes the tombstone unusable for execution and releases its workspace.
      this.db.run(
        `UPDATE provider_thread_bindings
         SET state=CASE WHEN state='active' THEN 'invalid' ELSE state END, updated_at=?
         WHERE logical_session_id=?`,
        [timestamp, row.logical_session_id]
      );
      this.db.run(
        `UPDATE logical_sessions
         SET active_thread_id=NULL, active_workspace_id=NULL,
             transition_state=NULL, pinned=0, archived=1,
             deleted_at=?, updated_at=?
         WHERE logical_session_id=? AND deleted_at IS NULL`,
        [timestamp, timestamp, row.logical_session_id]
      );
    });
    this.scheduleSave();
    return true;
  }

  listLogicalSessionsByWorkspaceId(worktreeId) {
    return this.selectAll(
      "SELECT logical_session_id FROM logical_sessions WHERE active_workspace_id = ?",
      [worktreeId]
    ).map((row) => this.getLogicalSession(row.logical_session_id));
  }

  rebindActiveWorkspacePath(input) {
    const logicalSessionId = requiredText(input?.logicalSessionId, "logicalSessionId");
    const providerThreadId = requiredText(input?.providerThreadId, "providerThreadId");
    const worktreeId = requiredText(input?.worktreeId, "worktreeId");
    const boundCwd = requiredText(input?.boundCwd, "boundCwd");
    const routingVersion = Number(input.routingVersion);
    const timestamp = input.updatedAt || new Date().toISOString();
    const target = this.getGitWorktree(worktreeId);
    if (!target || target.availability !== "available") {
      throw new Error(`Worktree ${worktreeId} is not available.`);
    }
    if (boundCwd !== (target.canonicalPath || target.path)) {
      throw new Error("The rebound cwd does not match the registered worktree path.");
    }
    this.runInTransaction(() => {
      const logical = this.selectOne(
        "SELECT * FROM logical_sessions WHERE logical_session_id = ?",
        [logicalSessionId]
      );
      if (!logical
        || logical.deleted_at || logical.deletion_status || logical.transition_state
        || logical.active_thread_id !== providerThreadId
        || logical.active_workspace_id !== worktreeId
        || Number(logical.routing_version) !== routingVersion) {
        throw new Error("The logical session route changed before its workspace path could be rebound.");
      }
      this.db.run(
        `UPDATE provider_thread_bindings
         SET bound_cwd = ?, instruction_sources_json = ?, permission_snapshot_json = ?,
             routing_version = ?, updated_at = ?
         WHERE provider_thread_id = ? AND state = 'active' AND logical_session_id=?
           AND routing_version=? AND worktree_id=?`,
        [
          boundCwd,
          JSON.stringify(input.instructionSources ?? []),
          JSON.stringify(input.permissionSnapshot ?? {}),
          routingVersion + 1,
          timestamp,
          providerThreadId, logicalSessionId, routingVersion, worktreeId
        ]
      );
      if (this.db.getRowsModified() !== 1)
        throw storeDomainError("WORKSPACE_ROUTE_CHANGED", "The active Session binding changed.", 409);
      this.db.run(
        `UPDATE logical_sessions
         SET routing_version = routing_version + 1, updated_at = ?
         WHERE logical_session_id = ?`,
        [timestamp, logicalSessionId]
      );
      this.db.run(
        `UPDATE sessions SET cwd = ?, updated_at = ?
         WHERE id = (SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id = ?)`,
        [boundCwd, timestamp, logicalSessionId]
      );
      this.assertLogicalSessionRoute(logicalSessionId);
    });
    this.scheduleSave();
    return this.getLogicalSession(logicalSessionId);
  }

  getProviderThreadBinding(providerThreadId) {
    const row = this.selectOne(
      "SELECT * FROM provider_thread_bindings WHERE provider_thread_id = ?",
      [providerThreadId]
    );
    return row ? providerThreadBindingFromRow(row) : null;
  }


  getAgentSessionBinding(bindingId) {
    const row = this.selectOne(
      "SELECT * FROM provider_thread_bindings WHERE binding_id = ?",
      [bindingId]
    );
    return row ? providerThreadBindingFromRow(row) : null;
  }

  getAgentSessionBindingByProviderSession(providerId, providerSessionId) {
    const row = this.selectOne(
      `SELECT * FROM provider_thread_bindings
       WHERE provider_id = ? AND provider_session_id = ?
       ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, routing_version DESC
       LIMIT 1`,
      [providerId, providerSessionId]
    );
    return row ? providerThreadBindingFromRow(row) : null;
  }

  listProviderThreadBindings(logicalSessionId) {
    return this.selectAll(
      `SELECT * FROM provider_thread_bindings
       WHERE logical_session_id = ?
       ORDER BY created_at ASC, provider_thread_id ASC`,
      [logicalSessionId]
    ).map(providerThreadBindingFromRow);
  }

  listActiveProviderSessionIds(providerId) {
    const normalizedProviderId = requiredText(providerId, "providerId");
    return this.selectAll(
      `SELECT DISTINCT bindings.provider_session_id
       FROM provider_thread_bindings bindings
       LEFT JOIN logical_sessions logical
         ON logical.logical_session_id = bindings.logical_session_id
       LEFT JOIN sessions
         ON sessions.id = logical.legacy_session_id
       WHERE bindings.provider_id = ?
         AND bindings.state = 'active'
         AND bindings.provider_session_id IS NOT NULL
         AND logical.deleted_at IS NULL AND sessions.deleted_at IS NULL AND logical.archived=0
       ORDER BY provider_session_id ASC`,
      [normalizedProviderId]
    ).map((row) => row.provider_session_id);
  }

  hasUnsettledSessionRuntimeWork(sessionId) {
    return this.getSessionRuntimeBlocker(sessionId, { includeCount: false }) !== null;
  }

  getSessionRuntimeBlocker(sessionId, { includeCount = true, includeQueued = true, includeDeliveries = true,
    deferChildInstructions = false, includeDeliveryId = false } = {}) {
    const id = requiredText(sessionId, "sessionId");
    // A Turn is the durable authority for "still running". It is checked
    // before, and independently of, the terminal-Session short circuit below:
    // a Turn left running by a crash must still block even if the Session
    // projection already says complete.
    const activeTurn = this.selectOne(
      `SELECT execution_status FROM session_turns
       WHERE session_id=? AND execution_status IN ('running','blocked') LIMIT 1`,
      [id]
    );
    if (activeTurn) return { reason: activeTurn.execution_status === "blocked" ? "WAITING_APPROVAL" : "ACTIVE_TURN" };

    // Delivery states come from sessionActivityPolicy — the same vocabulary
    // sessionHasActiveRun uses. `delivery_unknown` is deliberately absent: it
    // means "outcome unresolved", not "still in flight", and is settled as
    // failed by B3. A stale row therefore cannot block Worktree sync forever.
    // Do NOT short-circuit on a terminal Session status here: persistence only
    // stores settled statuses, so that would also release genuinely queued
    // work. The Turn check above is the durable authority for "still running".
    const deliveryStatuses = includeQueued ? ACTIVE_DELIVERY_STATUSES_WITH_QUEUED : ACTIVE_DELIVERY_STATUSES;
    const statusList = deliveryStatuses.map((value) => `'${value}'`).join(",");
    // The same pair must be safe to defer from both sides. An orphan on
    // either queue, a claimed operation or a tentative receipt still blocks.
    const defer = includeQueued && deferChildInstructions;
    const deliveries = `FROM message_deliveries d WHERE session_id=? AND status IN (${statusList})` +
      (defer ? ` AND NOT EXISTS (SELECT 1 FROM agent_operations o WHERE ${queuedChildInstruction})` : "");
    const activeDelivery = includeDeliveries && this.selectOne(`SELECT ${includeDeliveryId ? "d.delivery_id AS deliveryId" : "1 AS active"} ${deliveries} LIMIT 1`, [id]);
    if (activeDelivery) return { reason: "UNSETTLED_DELIVERY", ...(includeDeliveryId && {deliveryId:activeDelivery.deliveryId}), ...(includeCount ? { count: Number(this.selectOne(
      `SELECT COUNT(*) AS count ${deliveries}`, [id]
    ).count) } : {}) };
    const activeWork = this.selectOne(
      `SELECT ${defer ? `CASE WHEN json_extract(o.execution_evidence_json,'$.restartRecovery.state')
          IN ('awaiting_provider_receipt','outcome_unknown') THEN (SELECT d.delivery_id FROM message_deliveries d
            WHERE d.message_id=o.operation_id AND d.session_id=o.session_id
              AND d.delivery_id=json_extract(o.source_json,'$.deliveryId')) END AS receiptId` : "1 AS active"}
       FROM agent_operations o
       WHERE session_id=? AND status IN (${includeQueued ? "'queued'," : ""}'running')
         ${defer ? `AND NOT EXISTS (SELECT 1 FROM message_deliveries d WHERE ${queuedChildInstruction})` : ""}
         ${includeDeliveries ? "" : `AND NOT EXISTS (SELECT 1 FROM message_deliveries d
           WHERE d.message_id=o.operation_id AND d.session_id=o.session_id)`} LIMIT 1`,
      [id]
    );
    // Startup can move a tentative receipt to failed while its owning
    // operation remains live to reconcile a late Provider response.
    if (activeWork?.receiptId) return { reason:"UNSETTLED_DELIVERY", ...(includeDeliveryId && {deliveryId:activeWork.receiptId}) };
    return activeWork ? { reason: "BACKGROUND_OPERATION" } : null;
  }


  recordProviderThreadBinding(input) {
    const providerThreadId = requiredText(input?.providerThreadId, "providerThreadId");
    const providerId = requiredText(input?.providerId ?? "codex-app-server", "providerId");
    const providerSessionId = requiredText(input?.providerSessionId ?? providerThreadId, "providerSessionId");
    const bindingId = requiredText(input?.bindingId ?? `binding:${randomUUID()}`, "bindingId");
    if (providerSessionId !== providerThreadId) {
      throw new Error("providerSessionId must match providerThreadId during the compatibility migration.");
    }
    const logicalSessionId = requiredText(input?.logicalSessionId, "logicalSessionId");
    const boundCwd = requiredText(input?.boundCwd, "boundCwd");
    const state = input.state || "orphaned";
    if (!["invalid", "orphaned"].includes(state)) {
      throw new Error("Detached provider bindings must be invalid or orphaned.");
    }
    const timestamp = input.createdAt || new Date().toISOString();
    this.db.run(
      `INSERT INTO provider_thread_bindings (
        provider_thread_id, binding_id, provider_id, provider_session_id,
        logical_session_id, worktree_id, bound_cwd,
        parent_thread_id, parent_binding_id, forked_at_turn_id, instruction_sources_json,
        permission_snapshot_json, provider_metadata_json,
        routing_version, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_thread_id) DO UPDATE SET
        provider_id=excluded.provider_id,
        provider_session_id=excluded.provider_session_id,
        instruction_sources_json=excluded.instruction_sources_json,
        permission_snapshot_json=excluded.permission_snapshot_json,
        provider_metadata_json=excluded.provider_metadata_json,
        state=excluded.state,
        updated_at=excluded.updated_at`,
      [
        providerThreadId,
        bindingId,
        providerId,
        providerSessionId,
        logicalSessionId,
        input.worktreeId || null,
        boundCwd,
        input.parentThreadId || null,
        input.parentBindingId || null,
        input.forkedAtTurnId || null,
        JSON.stringify(input.instructionSources ?? []),
        JSON.stringify(input.permissionSnapshot ?? {}),
        JSON.stringify(input.providerMetadata ?? {}),
        Number(input.routingVersion) || 1,
        state,
        timestamp,
        timestamp
      ]
    );
    if (!this.db.getRowsModified())
      throw storeDomainError("SESSION_BINDING_CHANGED", "Cannot replace another Session's Provider binding.", 409);
    this.scheduleSave();
    return this.getProviderThreadBinding(providerThreadId);
  }


  assertLogicalSessionRoute(logicalSessionId) {
    const row = this.selectOne(
      `SELECT ls.active_thread_id, ls.active_workspace_id, binding.worktree_id, binding.state
       FROM logical_sessions ls
       LEFT JOIN provider_thread_bindings binding
         ON binding.provider_thread_id = ls.active_thread_id AND binding.logical_session_id=ls.logical_session_id
           AND binding.routing_version=ls.routing_version
       WHERE ls.logical_session_id = ? AND ls.deleted_at IS NULL AND ls.deletion_status IS NOT 'deleted'`,
      [logicalSessionId]
    );
    if (!row?.active_thread_id || row.state !== "active") {
      throw new Error(`Logical session ${logicalSessionId} has no valid active thread.`);
    }
    if ((row.active_workspace_id ?? null) !== (row.worktree_id ?? null)) {
      throw new Error(`Logical session ${logicalSessionId} has mismatched thread and workspace bindings.`);
    }
    return true;
  }

  retireLogicalSessionWorkspace(logicalSessionId, expectedWorktreeId) {
    const logical = this.getLogicalSession(logicalSessionId);
    if (!logical?.activeBinding || logical.activeWorkspaceId !== expectedWorktreeId) {
      const error = new Error(`Logical Session ${logicalSessionId} is no longer bound to the selected Worktree.`);
      error.code = "WORKSPACE_ROUTE_CHANGED";
      throw error;
    }
    const timestamp = new Date().toISOString();
    const session = logical.legacySessionId ? this.getSession(logical.legacySessionId) : null;
    const rawStatus = {
      ...(session?.rawStatus ?? {}),
      capabilities: {
        ...(session?.rawStatus?.capabilities ?? session?.capabilities ?? {}),
        canSend: false,
        canInterrupt: false,
        canReconnect: false
      },
      workspaceRetired: {
        worktreeId: expectedWorktreeId,
        path: logical.activeBinding.boundCwd,
        retiredAt: timestamp
      }
    };
    this.runInTransaction(() => {
      this.db.run(
        `UPDATE provider_thread_bindings
         SET worktree_id = NULL, updated_at = ?
         WHERE provider_thread_id = ? AND state = 'active'`,
        [timestamp, logical.activeThreadId]
      );
      this.db.run(
        `UPDATE logical_sessions
         SET active_workspace_id = NULL, archived = 1, ownership_revision=ownership_revision+(archived<>1), updated_at = ?
         WHERE logical_session_id = ?`,
        [timestamp, logicalSessionId]
      );
      if (logical.legacySessionId) {
        this.db.run(
          `UPDATE sessions
           SET archived = 1, status = 'complete', raw_json = ?, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(rawStatus), timestamp, logical.legacySessionId]
        );
      }
      this.assertLogicalSessionRoute(logicalSessionId);
    });
    this.scheduleSave();
    return this.getLogicalSession(logicalSessionId);
  }

  restoreLogicalSessionWorkspace(logicalSessionId) {
    const logical = this.getLogicalSession(logicalSessionId);
    if (!logical?.activeBinding || !logical.activeWorkspaceId) {
      const error = new Error(`Logical Session ${logicalSessionId} has no active Workspace to restore.`);
      error.code = "WORKSPACE_ROUTE_UNAVAILABLE";
      throw error;
    }
    const timestamp = new Date().toISOString();
    const session = logical.legacySessionId ? this.getSession(logical.legacySessionId) : null;
    const rawStatus = { ...(session?.rawStatus ?? {}) };
    delete rawStatus.workspaceRetired;
    this.runInTransaction(() => {
      this.db.run(
        `UPDATE logical_sessions SET archived = 0, ownership_revision=ownership_revision+(archived<>0), updated_at = ? WHERE logical_session_id = ?`,
        [timestamp, logicalSessionId]
      );
      if (logical.legacySessionId) {
        this.db.run(
          `UPDATE sessions SET archived = 0, raw_json = ?, updated_at = ? WHERE id = ?`,
          [JSON.stringify(rawStatus), timestamp, logical.legacySessionId]
        );
      }
      this.assertLogicalSessionRoute(logicalSessionId);
    });
    this.scheduleSave();
    return this.getLogicalSession(logicalSessionId);
  }

  // Called on both sides of a workspace switch. Check the persisted public
  // projection against its owner before a replacement binding can be used.
  assertLogicalProjectSessionBinding(logicalSessionId) {
    const row = this.selectOne(`SELECT l.logical_session_id,l.legacy_session_id,l.project_id,l.role_id,
        l.active_thread_id,b.binding_id,
        l.parent_logical_session_id,l.session_kind,l.routing_version,l.deletion_status,
        s.id AS projection_id,s.session_kind AS projection_kind,s.project_id AS projection_project,
        s.agent_id AS projection_agent,${ordinarySessionSQL("l")} AS ordinary
      FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.legacy_session_id AND s.deleted_at IS NULL
      LEFT JOIN provider_thread_bindings b ON b.logical_session_id=l.logical_session_id
        AND b.provider_thread_id=l.active_thread_id AND b.routing_version=l.routing_version AND b.state='active'
      WHERE l.logical_session_id=? AND l.deleted_at IS NULL`, [logicalSessionId]);
    if (!row || row.deletion_status || (row.active_thread_id && !row.binding_id) || (row.legacy_session_id && (!row.projection_id
        || row.project_id !== row.projection_project || row.session_kind !== row.projection_kind
        || (row.session_kind === SESSION_KIND.worker && row.role_id !== row.projection_agent)))) {
      throw storeDomainError("PROJECT_SESSION_BINDING_INVALID", "Session projection does not match its owner.", 409);
    }
    let workerSessionId = null;
    if (row.session_kind === SESSION_KIND.worker) {
      if (!row.project_id || !row.projection_id || !row.binding_id)
        throw storeDomainError("PROJECT_SESSION_BINDING_INVALID", "Worker Session is not bound.", 409);
      if (row.ordinary) workerSessionId = logicalSessionId;
      else {
        const delegation = coordinationDelegation(this, logicalSessionId);
        if (!delegation || delegation.workerSessionId !== delegation.mainSessionId || delegation.mainSessionId === logicalSessionId)
          throw storeDomainError("COORDINATION_DELEGATION_UNAVAILABLE", "Shadow delegation is unavailable.", 409);
        workerSessionId = delegation.workerSessionId;
      }
    }
    return {
      logicalSessionId, sessionId:row.legacy_session_id, workerSessionId,
      projectId:row.project_id, agentId:row.role_id ?? null,
      parentLogicalSessionId:row.parent_logical_session_id, routingVersion:row.routing_version
    };
  }
}

function providerThreadBindingFromRow(row) {
  return {
    bindingId: row.binding_id,
    providerId: row.provider_id,
    providerSessionId: row.provider_session_id ?? row.provider_thread_id,
    providerThreadId: row.provider_thread_id,
    logicalSessionId: row.logical_session_id,
    worktreeId: row.worktree_id,
    boundCwd: row.bound_cwd,
    parentThreadId: row.parent_thread_id,
    parentBindingId: row.parent_binding_id,
    forkedAtTurnId: row.forked_at_turn_id,
    instructionSources: parseJson(row.instruction_sources_json, []),
    permissionSnapshot: parseJson(row.permission_snapshot_json, {}),
    providerMetadata: parseJson(row.provider_metadata_json, {}),
    routingVersion: Number(row.routing_version ?? 1),
    bindingGeneration: Number(row.binding_generation ?? 1),
    capabilityRevision: row.capability_revision ?? "legacy:unknown",
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

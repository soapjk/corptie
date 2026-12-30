import { sessionAttention } from "../../utils/sessionAttention.mjs";
import { inferSessionKind } from "../../utils/sessionKinds.mjs";
import { resolveSessionArchiveState } from "../../domain/sessionArchivePolicy.mjs";
import { parseJson } from "../storedJson.mjs";
import { liveProjectionSQL, sessionProjectionSelectSQL, projectedWorkerSessionIdSQL, ordinarySessionSQL, sessionPresentationTitle, effectiveSessionArchivedSQL, normalizedExecutionStatus, normalizedProviderConnectionStatus, parseActiveChoicePrompt, normalizedStoredProviderCapabilities, modelFromArgs, reasoningFromArgs } from "../storedSessionProjection.mjs";

// Client lists include shadows. Other consumers see only the
// interactive actor, including after a shadow request has been retired.
function visibleSessionScope(options) {
  // A fork's Provider route can exist before the history transaction publishes it.
  // Only pending reservations need the indexed fork check.
  const published = `AND (projection_logical.creation_state IS NOT 'pending' OR NOT EXISTS (
    SELECT 1 FROM session_fork_operations f WHERE f.target_session_id=sessions.id))`;
  if (options.includeCoordinationShadows) return `${published} AND projection_logical.deletion_status IS NOT 'deleting'`;
  return `${published} AND projection_logical.deletion_status IS NULL AND projection_summary.shadow_session_id IS NULL AND projection_request.shadow_session_id IS NULL`;
}

// Read projections only; database and transaction lifecycles remain owned by Store.
export class SessionReadRepository {
  constructor({ selectOne, selectAll, getItems }) {
    this.getItems = getItems;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
  }

  getDetail(id, { includeItems = true } = {}) {
    const session = this.getSession(id);
    if (!session || session.deleting) {
      return null;
    }

    return {
      id,
      title: session.title,
      status: session.external?.provider === "claude-sdk" && session.status === "running" ? "failed" : session.status,
      source: session.external?.provider,
      connectionStatus: "disconnected",
      currentModel: session.external?.currentModel ?? session.rawStatus?.currentModel ?? session.rawStatus?.resume?.currentModel ?? null,
      cwd: session.external?.cwd,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      rawStatus: session.rawStatus,
      capabilities: normalizedStoredProviderCapabilities(
        session.external?.provider,
        session.status,
        session.rawStatus?.capabilities
      ),
      canSend: false,
      sendUnavailableReason: session.external?.provider === "claude-sdk"
          ? "This Claude Code session is no longer connected. Start a new Claude session to continue."
        : "This session is not currently attached to a running process.",
      turnCount: 1,
      items: includeItems ? this.getItems(id, 240, session.external?.provider) : []
    };
  }

  hasVisibleProvider(providerId) {
    return Boolean(this.selectOne(
      `SELECT 1 FROM (${sessionProjectionSelectSQL()} WHERE ${liveProjectionSQL()}
         ${visibleSessionScope({})}
         AND ${effectiveSessionArchivedSQL()} = ?)
       WHERE COALESCE(projection_provider_id, provider) = ? LIMIT 1`, [0, providerId]));
  }

  visibleSessionIdsForProviders(names) {
    return this.selectAll(`SELECT sessions.id FROM sessions
      LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id
      LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
        AND b.logical_session_id=l.logical_session_id AND b.state='active'
      WHERE ${liveProjectionSQL("l")} AND l.deletion_status IS NULL AND ${effectiveSessionArchivedSQL("l")}=0
        AND lower(COALESCE(b.provider_id,sessions.provider)) IN (SELECT value FROM json_each(?))
        AND ${ordinarySessionSQL("l")}`, [JSON.stringify(names)]);
  }

  listSessions(options = {}) {
    const archived = options.archived === true ? 1 : 0;
    const rows = this.selectAll(
      `${sessionProjectionSelectSQL()}
       WHERE ${liveProjectionSQL()}
         ${visibleSessionScope(options)}
         AND ${effectiveSessionArchivedSQL()} = ?
       ORDER BY sessions.pinned DESC, sessions.sort_order ASC, sessions.sort_at DESC, sessions.id ASC`,
      [archived]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  listSessionTitleIdentities() {
    return this.selectAll(`SELECT sessions.id, COALESCE(l.title,sessions.title) AS title
      FROM sessions LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id
      WHERE ${liveProjectionSQL("l")} AND l.deletion_status IS NULL`)
      .sort((left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id));
  }

  listSessionPage(options = {}) {
    const archived = options.archived === true ? 1 : 0;
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
    const cursor = options.cursor ?? null;
    const sessionKind = typeof options.sessionKind === "string" && options.sessionKind
      ? options.sessionKind
      : null;
    const sessionId = typeof options.sessionId === "string" && options.sessionId
      ? options.sessionId
      : null;
    const projectId = typeof options.projectId === "string" && options.projectId ? options.projectId : null;
    const workerSessionId = typeof options.workerSessionId === "string" && options.workerSessionId ? options.workerSessionId : null;
    const includeArchived = options.includeArchived === true;
    const queryTerms = typeof options.query === "string"
      ? options.query.trim().split(/\s+/u).filter(Boolean).slice(0, 8)
        .map((term) => `%${term.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`) : [];
    const sortColumn = options.orderByCreation ? "sessions.created_at" : "sessions.sort_at";
    const hasCursor = typeof cursor?.sortAt === "string" && cursor.sortAt.length > 0
      && typeof cursor.id === "string" && cursor.id.length > 0 && !Object.hasOwn(cursor, "updatedAt");
    if (cursor && !hasCursor) throw Object.assign(new Error("Invalid Session cursor."), {
      code: "INVALID_SESSION_CURSOR", statusCode: 400
    });
    const rows = this.selectAll(
      `${sessionProjectionSelectSQL()}
       WHERE ${liveProjectionSQL()}
         ${visibleSessionScope(options)}
         ${includeArchived ? "" : `AND ${effectiveSessionArchivedSQL()} = ?`}
         ${sessionId ? "AND sessions.id = ?" : ""}
         ${options.sessionIds ? "AND sessions.id IN (SELECT value FROM json_each(?))" : ""}
         ${projectId ? "AND sessions.project_id = ?" : ""}
         ${workerSessionId ? `AND ${projectedWorkerSessionIdSQL} = ?` : ""}
         ${queryTerms.length ? `AND (${queryTerms.map(() => "COALESCE(projection_logical.title,sessions.title) LIKE ? ESCAPE '\\' OR sessions.summary LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
         ${sessionKind ? "AND sessions.session_kind = ?" : ""}
         ${hasCursor ? `AND (
           ${sortColumn} < ?
           OR (${sortColumn} = ? AND sessions.id > ?)
         )` : ""}
       ORDER BY ${sortColumn} DESC, sessions.id ASC
       LIMIT ?`,
      [
        ...(includeArchived ? [] : [archived]),
        ...(sessionId ? [sessionId] : []),
        ...(options.sessionIds ? [JSON.stringify(options.sessionIds)] : []),
        ...(projectId ? [projectId] : []),
        ...(workerSessionId ? [workerSessionId] : []),
        ...queryTerms.flatMap((term) => [term, term]),
        ...(sessionKind ? [sessionKind] : []),
        ...(hasCursor ? [cursor.sortAt, cursor.sortAt, cursor.id] : []),
        limit + 1
      ]
    );
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => this.rowToSession(row));
    const tail = items.at(-1);
    return {
      items,
      hasMore,
      nextCursor: hasMore && tail
        ? { sortAt: options.orderByCreation ? tail.createdAt : tail.sortAt, id: tail.id }
        : null
    };
  }

  hasLiveSession(id) {
    return Boolean(this.selectOne(`SELECT 1 FROM sessions LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id
      WHERE sessions.id=? AND ${liveProjectionSQL("l")}`, [id]));
  }

  getSession(id) {
    const row = this.selectOne(
      `${sessionProjectionSelectSQL()} WHERE sessions.id = ? AND ${liveProjectionSQL()}`,
      [id]
    );
    return row ? this.rowToSession(row) : null;
  }

  listSessionsByWorkerSession(workerSessionId) {
    const rows = this.selectAll(
      `${sessionProjectionSelectSQL()} WHERE sessions.id IN (
        SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id IN (
          SELECT ? UNION ALL SELECT shadow_session_id FROM coordination_shadow_sessions WHERE main_session_id=?
          UNION ALL SELECT shadow_session_id FROM coordination_requests WHERE main_session_id=?))
        AND ${projectedWorkerSessionIdSQL} = ? AND ${liveProjectionSQL()} ORDER BY sessions.created_at ASC`,
      [workerSessionId, workerSessionId, workerSessionId, workerSessionId]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  listSessionsByProject(projectId) {
    const rows = this.selectAll(
      `${sessionProjectionSelectSQL()} WHERE sessions.project_id = ? AND ${liveProjectionSQL()} ORDER BY sessions.created_at ASC`,
      [projectId]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  getProjectChatSession(projectId) {
    const row = this.selectOne(
      `${sessionProjectionSelectSQL()}
       WHERE sessions.project_id = ? AND sessions.session_kind = 'projectChat' AND ${liveProjectionSQL()}
       ORDER BY sessions.created_at ASC, sessions.id ASC LIMIT 1`,
      [projectId]
    );
    return row ? this.rowToSession(row) : null;
  }

  listSessionsByAgent(agentId) {
    const rows = this.selectAll(
      `${sessionProjectionSelectSQL()}
       WHERE ${liveProjectionSQL()} AND (sessions.agent_id = ? OR EXISTS (
         SELECT 1 FROM agent_sessions bindings
         WHERE bindings.session_id = sessions.id AND bindings.agent_id = ?
       ))
       ORDER BY sessions.created_at ASC`,
      [agentId, agentId]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  listArchivedSessionsPendingRuntimeRelease({ workerSessionId = null, limit = 100 } = {}) {
    const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.selectAll(
      `${sessionProjectionSelectSQL()}
       WHERE ${effectiveSessionArchivedSQL()} = 1
         AND ${liveProjectionSQL()}
         AND NOT EXISTS (
           SELECT 1 FROM session_runtime_release_receipts receipt
           WHERE receipt.session_id = sessions.id
         )
         ${workerSessionId ? `AND ${projectedWorkerSessionIdSQL} = ?` : ""}
       ORDER BY sessions.pinned DESC, sessions.sort_order ASC, sessions.id ASC
       LIMIT ?`,
      workerSessionId ? [workerSessionId, boundedLimit] : [boundedLimit]
    ).map((row) => this.rowToSession(row));
  }

  rowToSession(row) {
    if (!Object.hasOwn(row, "projection_logical_session_id")) return this.getSession(row.id);
    if (row.projection_owner_kind != null) {
      row = { ...row, project_id: row.projection_owner_project_id, archived: row.projection_owner_archived,
        title: row.projection_owner_title ?? row.title, session_kind: row.projection_owner_kind,
        super_agent_enabled: row.projection_owner_coordination,
        agent_id: row.projection_owner_role_id ?? row.agent_id };
    }
    const rawStatus = parseJson(row.raw_json, {});
    const args = parseJson(row.args_json, []);
    // Stored Provider turn outcomes use "completed"; the product Session
    // contract exposed to both clients uses "complete". A legacy value must
    // not make an entire State Sync snapshot undecodable on macOS.
    const status = row.status === "completed" ? "complete" : row.status;
    const projectedProvider = row.projection_provider_id ?? row.provider;
    const isCodexAppServer = projectedProvider === "codex-app-server";
    const publicId = row.id;
    const threadId = rawStatus.awaitingStartupBinding ? null : row.projection_provider_thread_id
      ?? rawStatus.threadId
      ?? (isCodexAppServer ? String(row.id).replace(/^codex:/, "") : row.id);
    // A retired checklist stopped this attempt. Preserve the Turn diagnostic
    // without attributing a failure to the current shadow or claiming success.
    const retired = row.projection_summary_owner && row.projection_retired_continuation;
    const displayStatus = retired && status === "failed" ? "cancelled" : status;
    const executionStatus = retired ? "cancelled" : row.projection_execution_status
      ?? normalizedExecutionStatus(displayStatus);
    const deliveryStatus = row.projection_delivery_status ?? null;
    const providerConnectionStatus = row.projection_provider_connection_status
      ?? normalizedProviderConnectionStatus(rawStatus.connectionStatus);
    const syncHealth = row.projection_sync_health ?? "healthy";
    const activeChoicePrompt = parseActiveChoicePrompt(row.active_choice_json);
    const suggestedOptions = activeChoicePrompt?.options ?? null;
    const logicalIdentity = {
      logical_session_id: row.projection_logical_session_id,
      transition_state: row.projection_transition_state,
      routing_version: row.projection_routing_version,
      active_workspace_id: row.projection_active_workspace_id,
      repository_id: row.projection_repository_id
    };
    const routingVersion = logicalIdentity.routing_version == null
      ? Number(rawStatus.routingVersion ?? 0)
      : Number(logicalIdentity.routing_version);
    const activeCwd = row.projection_bound_cwd ?? row.cwd;
    const repositoryId = logicalIdentity.repository_id ?? null;
    const worktreeId = logicalIdentity.active_workspace_id ?? null;
    const savedWorkspace = rawStatus.workspace;
    const sameWorkspace = savedWorkspace?.id === worktreeId && savedWorkspace?.repositoryId === repositoryId;
    const workspace = repositoryId || worktreeId ? {
      ...(sameWorkspace ? savedWorkspace : {}),
      id: worktreeId,
      repositoryId,
      path: row.projection_bound_cwd ?? (sameWorkspace ? savedWorkspace.path : null) ?? null
    } : null;
    const sessionKind = inferSessionKind({
      sessionKind: row.session_kind,
      projectId: row.project_id,
      workerSessionId: row.projection_worker_session_id
    });
    const archiveState = resolveSessionArchiveState(
      { sessionKind, archived: Boolean(row.archived) }
    );
    return {
      id: publicId,
      title: sessionPresentationTitle(row),
      sessionName: sessionPresentationTitle(row),
      logicalSessionId: logicalIdentity.logical_session_id ?? null,
      lifecycleState: row.projection_owner_lifecycle ?? null,
      parentLogicalSessionId: row.projection_owner_parent_id ?? null,
      transitionState: logicalIdentity.transition_state ?? null,
      agent: row.agent,
      agentId: row.agent_id ?? row.projection_binding_agent_id ?? null,
      sessionKind,
      superAgentEnabled: sessionKind === "worker" && row.super_agent_enabled === 1,
      ...(sessionKind === "worker" ? {superAgentRevision: row.projection_owner_revision} : {}),
      modeOwnerSessionId: row.projection_worker_session_id && row.projection_worker_session_id === logicalIdentity.logical_session_id ? row.id : null,
      hasRunningRequestShadow: Boolean(row.running_request_shadow_count),
      runningRequestShadowCount: row.running_request_shadow_count ?? 0,
      superAgentRole: row.projection_request_owner ? "request" : row.projection_summary_owner ? "summary" : "ordinary",
      shadowOwnerSessionId: (row.projection_summary_owner || row.projection_request_owner) ? row.projection_worker_session_id ?? null : null,
      sessionPurpose: (row.projection_summary_owner || row.projection_request_owner) ? "coordinationShadow" : row.processing_source ? "temporaryProcessing" : "ordinary",
      processingSource: row.processing_source ?? null,
      ...(row.deletion_status && { deleting: true, deletionStatus: row.deletion_status }),
      status: displayStatus,
      executionStatus,
      executionTurn: row.projection_turn_id ? {
        turnId: row.projection_turn_id, bindingId: row.projection_turn_binding, status: executionStatus,
        startedAt: row.projection_turn_start, endedAt: row.projection_turn_end
      } : null,
      deliveryStatus,
      providerConnectionStatus,
      syncHealth,
      progress: displayStatus === "running" || displayStatus === "blocked" ? Number(row.progress) : 1,
      summary: row.summary,
      awaitingStartupBinding: rawStatus.awaitingStartupBinding === true,
      canSend: rawStatus.awaitingStartupBinding || logicalIdentity.transition_state === "sessionRecovery" ? false : undefined,
      sendUnavailableReason: logicalIdentity.transition_state === "sessionRecovery"
        ? "Session recovery is in progress. Sending messages is temporarily unavailable."
        : rawStatus.sendUnavailableReason ?? null,
      activityStatus: rawStatus.activityStatus ?? null,
      suggestedOptions,
      suggestedPrompt: activeChoicePrompt?.prompt ?? null,
      attention: sessionAttention({ status: displayStatus, executionStatus,
        choice: activeChoicePrompt, failureReason: rawStatus.sendUnavailableReason,
        updatedAt: row.updated_at }),
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      sortAt: row.sort_at,
      accent: row.accent,
      archived: archiveState.archived,
      archiveReason: archiveState.reason,
      pinned: Boolean(row.pinned),
      sortOrder: Number(row.sort_order ?? 0),
      projectId: row.project_id ?? null,
      workerSessionId: row.projection_worker_session_id ?? null,
      capabilities: {
        ...normalizedStoredProviderCapabilities(projectedProvider, displayStatus, rawStatus.capabilities),
        ...(rawStatus.awaitingStartupBinding || logicalIdentity.transition_state === "sessionRecovery" ? { canSend: false } : {})
      },
      rawStatus,
      external: {
        provider: projectedProvider,
        threadId,
        sessionId: row.projection_provider_session_id ?? rawStatus.sessionId ?? threadId,
        activeTurnId: rawStatus.activeTurnId ?? null,
        lastSettledTurnId: rawStatus.lastSettledTurnId ?? null,
        sandbox: rawStatus.sandbox ?? rawStatus.sandboxMode ?? null,
        approvalPolicy: rawStatus.approvalPolicy ?? null,
        logicalSessionId: logicalIdentity.logical_session_id ?? null,
        workspace,
        routingVersion,
        agentSessionId: rawStatus.agentSessionId ?? rawStatus.resume?.agentSessionId ?? null,
        connectionStatus: providerConnectionStatus,
        currentModel: rawStatus.currentModel ?? rawStatus.resume?.currentModel ?? modelFromArgs(args),
        currentReasoningLevel: rawStatus.currentReasoningLevel ?? rawStatus.resume?.currentReasoningLevel ?? reasoningFromArgs(args),
        currentServiceTier: rawStatus.currentServiceTier ?? rawStatus.resume?.currentServiceTier ?? null,
        cwd: activeCwd,
        source: rawStatus.source ?? row.command,
        args
      }
    };
  }
}

import { clientProjectSelect, projectMaintenanceFields } from "./repositories/projectRepository.mjs";
import { activeWorkerSessionSQL, visibleWorkerSessionSQL } from "./workerSessionScope.mjs";
import {isMainThread} from "node:worker_threads";
import {deviceError} from "../application/clientDeviceAuthority.mjs";
import { readReplyHeads, replyPreview } from "./sessionReplyPreview.mjs";

const projectors = {
  // `hasAvatar` is the only avatar signal; bytes travel through `projectAvatar()` and the path never leaves the host.
  projects: row => ({ id: row.id, name: row.name, ...projectMaintenanceFields(row), status: row.status, hasAvatar: typeof row.avatar_path === "string" && row.avatar_path.length > 0,
    updatedAt: row.updated_at }),
  workerSessions: (row, store, context) => {
    let boundSession = null;
    if (row.legacy_session_id) {
      const session = context.bindings.get(row.legacy_session_id);
      if (session && !session.archived && !session.deletedAt && session.sessionKind === "worker"
          && session.workerSessionId === row.id && session.projectId === row.project_id
          && session.sessionPurpose !== "coordinationShadow") {
        boundSession = session;
      }
    }
    const executionStatus = boundSession?.executionStatus ?? row.execution_status;
    const hierarchy = context.hierarchySummaries?.get(row.id) ?? null;
    return {
      id: row.id, workerSessionId: row.id, mainAgentId: row.role_id,
      title: row.title,
      projectId: row.project_id,
      sessionPurpose: row.processing_source ? "temporaryProcessing" : "ordinary",
      processingSource: row.processing_source ?? null,
      parentWorkerSessionId: row.parent_logical_session_id ?? null,
      ownershipRevision: row.ownership_revision,
      hierarchy,
      logicalSessionId: row.logical_session_id,
      parentLogicalSessionId: row.parent_logical_session_id ?? null,
      lifecycleState: row.lifecycle_state,
      autoTitleEnabled: Boolean(row.auto_title_enabled),
      coordinationEnabled: Boolean(row.coordination_enabled),
      executionStatus,
      currentSessionId: boundSession && !boundSession.awaitingStartupBinding ? boundSession.id : null,
      // Presentation-only flags mirrored from the macOS outline (ConsoleScheduledWakeIcon / deleting spinner).
      hasPendingScheduledWake: context.pendingWakeWorkerSessionIds.has(row.id),
      deletionStatus: ["deleting", "delete_failed"].includes(row.deletion_status) ? row.deletion_status : null,
      // The desktop outline hides archived workers; the device needs the flag to apply the same filter.
      archived: Boolean(row.archived),
      createdAt: row.created_at,
      sortAt: boundSession?.sortAt ?? row.created_at,
      updatedAt: row.updated_at
    };
  },
  sessions: (row, _store, context) => ({ id: row.id, title: row.title, projectId: row.projectId ?? null,
    ...(row.deletionStatus && {deletionStatus:row.deletionStatus}),
    providerId: row.external?.provider ?? null,
    ...(typeof row.agentId === "string" && row.agentId.length > 0 ? { roleId: row.agentId } : {}),
    ...(typeof row.logicalSessionId === "string" && row.logicalSessionId.length <= 512
      && row.logicalSessionId.length > 0 ? { logicalSessionId: row.logicalSessionId } : {}),
    ...(row.sessionKind === "worker" && row.sessionPurpose !== "coordinationShadow"
      && typeof row.superAgentEnabled === "boolean" && Number.isSafeInteger(row.superAgentRevision)
      ? { superAgentEnabled: row.superAgentEnabled, superAgentRevision: row.superAgentRevision } : {}),
    ...(row.archived === true ? { archived: true } : {}),
    ...(row.shadowOwnerSessionId ? { shadowOwnerSessionId: row.shadowOwnerSessionId } : {}),
    sessionPurpose: row.sessionPurpose, processingSource: row.processingSource ?? null, workerSessionId: row.workerSessionId ?? null, sessionKind: row.sessionKind, executionStatus: row.executionStatus ?? row.status, executionTurn: row.executionTurn ?? null, verificationPause: context.readVerificationPause?.(row.logicalSessionId ?? row.external?.logicalSessionId ?? row.id) ?? context.readVerificationPause?.(row.id) ?? null,
    awaitingStartupBinding: row.awaitingStartupBinding === true,
    runningRequestShadowCount: row.runningRequestShadowCount,
    activeScheduledTaskCount: context.schedules.get(row.id)?.activeScheduledTaskCount ?? 0,
    hasRunningRequestShadow: row.hasRunningRequestShadow === true,
    ...(row.logicalSessionId ? { parentLogicalSessionId: row.parentLogicalSessionId ?? null,
      routingVersion: row.external?.routingVersion ?? null, lifecycleState: row.lifecycleState ?? null } : {}),
    ...(row.external?.sandbox && row.external?.approvalPolicy && {
      sandbox: row.external.sandbox, approvalPolicy: row.external.approvalPolicy
    }),
    activityStatus: typeof row.activityStatus === "string" ? row.activityStatus : null,
    // Same read-receipt inputs the desktop unread policy consumes; the device applies the identical rule.
    lastAgentMessageSequence: context.messageCursors.get(row.id)?.lastAgentMessageSequence ?? 0,
    lastReadMessageSequence: context.messageCursors.get(row.id)?.lastReadMessageSequence ?? 0,
    lastMessageAt: context.messageTimes.get(row.id) ?? null,
    sortAt: row.sortAt,
    pinned: row.pinned,
    updatedAt: row.updatedAt }),
};

/** Read-only v1 inventory. Explicit projection; never expose paths, credentials, or Provider payloads. */
export class ClientInventoryDatabase {
  constructor(store, options = {}) {
    if(isMainThread)throw new Error("Client inventory requires the database Worker.");
    this.store = store; this.readVerificationPause=options.readVerificationPause;
  }
  list(kind, parameters) {
    if (!Object.hasOwn(projectors, kind)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    const archiveFlag = parameters.get("archived");
    if (archiveFlag !== null && (kind !== "sessions" || !["true","false"].includes(archiveFlag) || parameters.getAll("archived").length !== 1)) throw deviceError("INVALID_QUERY", 400);
    const archived = archiveFlag === "true";
    if ([...parameters.keys()].some(key => !["limit", "cursor", "archived"].includes(key))
        || parameters.getAll("limit").length > 1 || parameters.getAll("cursor").length > 1) throw deviceError("INVALID_QUERY", 400);
    const rawLimit = parameters.get("limit") ?? "50";
    if (!/^[1-9][0-9]?$|^100$/.test(rawLimit)) throw deviceError("INVALID_LIMIT", 400);
    const limit = Number(rawLimit);
    let cursor = null;
    const encoded = parameters.get("cursor");
    if (encoded != null) {
      try {
        if (!/^[A-Za-z0-9_-]{1,2048}$/.test(encoded)) throw new Error();
        const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        cursor = value.position;
        const time = kind === "sessions" ? cursor?.sortAt : cursor?.updatedAt;
        if ((value.archived ?? false) !== archived || value.kind !== kind || value.version !== 1 || typeof cursor?.id !== "string" || cursor.id.length > 512
          || typeof time !== "string" || !time || time.length > 64
          || (kind === "sessions" && Object.hasOwn(cursor, "updatedAt"))
          || (kind === "workerSessions" && ![0, 1].includes(cursor.completionRank))) throw new Error();
      } catch { throw deviceError("INVALID_CURSOR", 400); }
    }
    const page = kind === "projects" ? this.store.listClientProjectPage({ limit, cursor })
      : kind === "workerSessions" ? this.store.listWorkerSessionPage({ limit, cursor, includeCompleted: true })
        : this.store.listSessionPage({ limit, cursor, archived, includeCoordinationShadows: true });
    return { schemaVersion: 1, items: this.projectRows(kind, page.items), hasMore: page.hasMore,
      nextCursor: page.nextCursor ? Buffer.from(JSON.stringify({ version: 1, kind, archived, position: page.nextCursor })).toString("base64url") : null };
  }

  // Incremental reads must use the same session scope as a full device snapshot.
  sessionsById(ids) {
    const result = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const sessionIds = ids.slice(i, i + 100);
      const { items } = this.store.listSessionPage({ sessionIds, limit: sessionIds.length, includeCoordinationShadows: true });
      for (const item of items) result.set(item.id, item);
    }
    return result;
  }

  projectRows(kind, rows) {
    if (rows.length > 100) {
      const result = [];
      for (let i = 0; i < rows.length; i += 100) result.push(...this.projectRows(kind, rows.slice(i, i + 100)));
      return result;
    }
    // One wake / read-cursor query per page instead of one per row.
    const context = { readVerificationPause:this.readVerificationPause,pendingWakeWorkerSessionIds: new Set(), messageCursors: new Map(), messageTimes: new Map() };
    if (kind === "workerSessions") {
      context.hierarchySummaries = this.store.hierarchySummaries?.(rows.map(row => row.id));
      context.bindings = this.sessionsById(rows.map(row => row.legacy_session_id).filter(Boolean));
    }
    if (kind === "sessions") context.schedules = this.store.sessionScheduleIndicators({ sessionIds: rows.map(row => row.id) });
    if (kind === "workerSessions" && rows.length > 0 && typeof this.store.listWorkerSessionIdsWithPendingScheduledWake === "function") {
      context.pendingWakeWorkerSessionIds = new Set(this.store.listWorkerSessionIdsWithPendingScheduledWake());
    }
    if (kind === "sessions" && rows.length > 0 && typeof this.store.listSessionMessageCursors === "function") {
      context.messageCursors = this.store.listSessionMessageCursors(rows.map(row => row.id));
    }
    if (kind === "sessions" && rows.length > 0 && typeof this.store.listLatestSessionMessageTimes === "function") {
      context.messageTimes = this.store.listLatestSessionMessageTimes(rows.map(row => row.id));
    }
    const items = rows.map(row => projectors[kind](row, this.store, context));
    if (kind === "sessions" && items.length) {
      const ids = items.map(item => item.id);
      const byID = readReplyHeads(this.store, ids, { includeRevision: true });
      for (const item of items) {
        const head = byID.get(item.id);
        item.syncRevision = head.revision;
        item.replyPreview = item.deletionStatus ? null : replyPreview(item.executionTurn, head);
      }
    }
    return items;
  }

  changes(after) {
    const revision = this.store.stateRevision();
    const empty = () => ({projects: [], workerSessions: [], sessions: []});
    const result = {revision, baseRevision: after, reset: false, upserts: empty(), deletes: empty()};
    if (after !== null && after === revision) return result;
    // One database worker read owns the entire baseline and its revision.
    // HTTP page cursors must never become durable stream checkpoints.
    const reset = () => {
      const { projects, workerSessions, sessions } = this.realtimeSnapshot();
      return { ...result, reset: true, upserts: { projects, workerSessions, sessions } };
    };
    if (after === null || after > revision || after < this.store.oldestStateChangeRevision() - 1) return reset();
    const changes = this.store.stateChangesAfter(after);
    const kinds = {project: "projects", workerSession: "workerSessions", session: "sessions"};
    const ids = {projects: new Set(), workerSessions: new Set(), sessions: new Set()};
    for (const row of changes) {
      if (row.entityType === "protocol") return reset();
      const kind = kinds[row.entityType];
      if (kind) ids[kind].add(row.entityId);
    }

    const changed = this.sessionsById([...ids.sessions]);
    for (const id of ids.sessions) {
      if (changed.has(id)) result.upserts.sessions.push(changed.get(id));
      else result.deletes.sessions.push(id);
    }
    result.upserts.sessions = this.projectRows("sessions", result.upserts.sessions);
    if (ids.sessions.size) {
      for (const row of this.store.selectAll(`SELECT l.logical_session_id AS id FROM logical_sessions l WHERE ${activeWorkerSessionSQL} AND l.legacy_session_id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...ids.sessions])])) ids.workerSessions.add(row.id);
    }
    for (const kind of ["workerSessions", "projects"]) {
      if (!ids[kind].size) continue;
      const query = kind === "projects"
        ? clientProjectSelect
        : `SELECT l.*,l.logical_session_id AS id FROM logical_sessions l WHERE ${visibleWorkerSessionSQL("l")}`;
      const rows = this.store.selectAll(`${query} AND ${kind === "projects" ? "p.id" : "l.logical_session_id"} IN (SELECT value FROM json_each(?))`, [JSON.stringify([...ids[kind]])]);
      result.upserts[kind] = this.projectRows(kind, rows);
      const visible = new Set(rows.map(row => row.id));
      result.deletes[kind] = [...ids[kind]].filter(id => !visible.has(id));
    }
    return result;
  }

  /** Complete device-safe resident state for the push stream. Pagination remains
   * an HTTP concern; the stream owns initial and recovery snapshots. */
  realtimeSnapshot() {
    const collect = (kind) => {
      const items = [];
      let cursor = null;
      do {
        const params = new URLSearchParams({ limit: "100" });
        if (cursor) params.set("cursor", cursor);
        const page = this.list(kind, params);
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return items;
    };
    return {
      schemaVersion: 2,
      revision: this.store.stateRevision(),
      projects: collect("projects"),
      workerSessions: collect("workerSessions"),
      sessions: collect("sessions")
    };
  }

}

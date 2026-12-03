import {isMainThread} from "node:worker_threads";
import {deviceError} from "../application/clientDeviceAuthority.mjs";
const projectors = {
  // `hasAvatar` is the only avatar signal; bytes travel through `projectAvatar()` and the path never leaves the host.
  projects: row => ({ id: row.id, name: row.name, status: row.status, hasAvatar: typeof row.avatar_path === "string" && row.avatar_path.length > 0,
    updatedAt: row.updated_at }),
  tasks: (row, store, context) => {
    let boundSession = null;
    if (row.current_session_id) {
      const session = store.getSession(row.current_session_id);
      if (session && session.archived !== true) {
        boundSession = session;
      }
    }
    const executionStatus = boundSession?.executionStatus ?? row.execution_status;
    return {
      id: row.id,
      title: row.title,
      projectId: row.project_id,
      sessionPurpose: row.processing_source ? "temporaryProcessing" : "ordinary",
      processingSource: row.processing_source ?? null,
      parentTaskId: row.parent_task_id ?? null,
      resourceVersion: row.resource_version,
      hierarchy: context.hierarchySummaries?.get(row.id) ?? null,
      lifecycleState: row.lifecycle_state,
      executionStatus,
      currentSessionId: boundSession ? row.current_session_id : null,
      // Presentation-only flags mirrored from the macOS outline (ConsoleScheduledWakeIcon / deleting spinner).
      hasPendingScheduledWake: context.pendingWakeTaskIds.has(row.id),
      deletionStatus: ["deleting", "delete_failed"].includes(row.deletion_status) ? row.deletion_status : null,
      // The desktop outline hides archived Tasks; the device needs the flag to apply the same filter.
      archived: Boolean(row.archived),
      updatedAt: row.updated_at
    };
  },
  sessions: (row, _store, context) => ({ id: row.id, title: row.title, projectId: row.projectId ?? null,
    ...(typeof row.external?.logicalSessionId === "string" && row.external.logicalSessionId.length <= 512
      && row.external.logicalSessionId.length > 0 ? { logicalSessionId: row.external.logicalSessionId } : {}),
    sessionPurpose: row.sessionPurpose, processingSource: row.processingSource ?? null, taskId: row.taskId ?? null, sessionKind: row.sessionKind, executionStatus: row.executionStatus ?? row.status, executionTurn: row.executionTurn ?? null, verificationPause: context.readVerificationPause?.(row.logicalSessionId ?? row.external?.logicalSessionId ?? row.id) ?? context.readVerificationPause?.(row.id) ?? null,
    activityStatus: typeof row.activityStatus === "string" ? row.activityStatus : null,
    // Same read-receipt inputs the desktop unread policy consumes; the device applies the identical rule.
    lastAgentMessageSequence: context.messageCursors.get(row.id)?.lastAgentMessageSequence ?? 0,
    lastReadMessageSequence: context.messageCursors.get(row.id)?.lastReadMessageSequence ?? 0,
    lastMessageAt: context.messageTimes.get(row.id) ?? null,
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
        if ((value.archived ?? false) !== archived || value.kind !== kind || value.version !== 1 || typeof cursor?.id !== "string" || cursor.id.length > 512
          || typeof cursor.updatedAt !== "string" || cursor.updatedAt.length > 64
          || (kind === "tasks" && ![0, 1].includes(cursor.completionRank))) throw new Error();
      } catch { throw deviceError("INVALID_CURSOR", 400); }
    }
    const page = kind === "projects" ? this.store.listClientProjectPage({ limit, cursor })
      : kind === "tasks" ? this.store.listTaskPage({ limit, cursor, includeCompleted: true })
        : this.store.listSessionPage({ limit, cursor, archived });
    // One wake / read-cursor query per page instead of one per row.
    const context = { readVerificationPause:this.readVerificationPause,pendingWakeTaskIds: new Set(), messageCursors: new Map(), messageTimes: new Map() };
    if (kind === "tasks") context.hierarchySummaries = this.store.hierarchySummaries?.(page.items.map(row => row.id));
    if (kind === "tasks" && page.items.length > 0 && typeof this.store.listTaskIdsWithPendingScheduledWake === "function") {
      context.pendingWakeTaskIds = new Set(this.store.listTaskIdsWithPendingScheduledWake());
    }
    if (kind === "sessions" && page.items.length > 0 && typeof this.store.listSessionMessageCursors === "function") {
      context.messageCursors = this.store.listSessionMessageCursors(page.items.map(row => row.id));
    }
    if (kind === "sessions" && page.items.length > 0 && typeof this.store.listLatestSessionMessageTimes === "function") {
      context.messageTimes = this.store.listLatestSessionMessageTimes(page.items.map(row => row.id));
    }
    return { schemaVersion: 1, items: page.items.map(row => projectors[kind](row, this.store, context)), hasMore: page.hasMore,
      nextCursor: page.nextCursor ? Buffer.from(JSON.stringify({ version: 1, kind, archived, position: page.nextCursor })).toString("base64url") : null };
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
      tasks: collect("tasks"),
      sessions: collect("sessions")
    };
  }

}

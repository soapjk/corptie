import { parseJson } from "./storedJson.mjs";

// A shadow is a separate actor even when its delegation has ended. Never
// promote it to an ordinary worker because a request is no longer running.
export function ordinarySessionSQL(alias) {
  return `NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=${alias}.logical_session_id)
    AND NOT EXISTS (SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=${alias}.logical_session_id)`;
}

export function workerSessionSQL(alias) {
  return `${alias}.session_kind='worker' AND ${ordinarySessionSQL(alias)}`;
}

// Runtime projections keep their public key. A shadow can name a worker only
// through one unambiguous same-project coordination record. Authorization to
// act for that worker is checked separately against the live delegation.
export const projectedWorkerSessionIdSQL = `CASE WHEN projection_logical.session_kind='worker' THEN
  CASE WHEN projection_summary.shadow_session_id IS NULL AND projection_request.shadow_session_id IS NULL
    THEN projection_logical.logical_session_id ELSE projection_main.logical_session_id END END`;

export const sessionOwnershipJoinsSQL = `LEFT JOIN logical_sessions projection_logical
      ON projection_logical.legacy_session_id = sessions.id
    LEFT JOIN coordination_shadow_sessions projection_summary
      ON projection_summary.shadow_session_id=projection_logical.logical_session_id
    LEFT JOIN coordination_requests projection_request
      ON projection_request.shadow_session_id=projection_logical.logical_session_id
    LEFT JOIN logical_sessions projection_main
      ON projection_main.logical_session_id=COALESCE(projection_summary.main_session_id,projection_request.main_session_id)
      AND projection_main.logical_session_id=COALESCE(projection_summary.parent_worker_session_id,projection_request.parent_worker_session_id)
      AND (projection_summary.shadow_session_id IS NULL OR projection_request.shadow_session_id IS NULL)
      AND projection_main.logical_session_id<>projection_logical.logical_session_id
      AND projection_main.project_id=projection_logical.project_id AND projection_main.session_kind='worker'
      AND projection_main.legacy_session_id IS NOT NULL AND projection_main.deleted_at IS NULL
      AND projection_main.deletion_status IS NOT 'deleted'
      AND ${ordinarySessionSQL("projection_main")}`;

export function projectedTurnRowSQL(sessionID) {
  return `COALESCE(
      (SELECT rowid FROM session_turns WHERE session_id = ${sessionID} AND execution_status = 'blocked' ORDER BY updated_at DESC, rowid DESC LIMIT 1),
      (SELECT rowid FROM session_turns WHERE session_id = ${sessionID} AND execution_status = 'running' ORDER BY updated_at DESC, rowid DESC LIMIT 1),
      (SELECT rowid FROM session_turns WHERE session_id = ${sessionID}
       ORDER BY COALESCE(ended_at, started_at, updated_at) DESC, rowid DESC LIMIT 1))`;
}

export function sessionProjectionSelectSQL() {
  return `SELECT sessions.*,
    projection_logical.processing_source AS processing_source,
    projection_logical.deletion_status AS deletion_status,
    ${projectedWorkerSessionIdSQL} AS projection_worker_session_id,
    projection_summary.main_session_id AS projection_summary_owner,
    projection_request.main_session_id AS projection_request_owner,
    (SELECT COUNT(*) FROM coordination_requests rq
      WHERE rq.main_session_id=projection_logical.logical_session_id AND rq.status='running') AS running_request_shadow_count,
    projection_logical.logical_session_id AS projection_logical_session_id,
    projection_logical.project_id AS projection_owner_project_id,
    projection_logical.archived AS projection_owner_archived,
    projection_logical.title AS projection_owner_title,
    projection_logical.lifecycle_state AS projection_owner_lifecycle,
    projection_logical.parent_logical_session_id AS projection_owner_parent_id,
    projection_logical.session_kind AS projection_owner_kind,
    projection_logical.coordination_enabled AS projection_owner_coordination,
    projection_logical.ownership_revision AS projection_owner_revision,
    projection_logical.role_id AS projection_owner_role_id,
    projection_logical.transition_state AS projection_transition_state,
    projection_logical.routing_version AS projection_routing_version,
    projection_logical.active_workspace_id AS projection_active_workspace_id,
    projection_logical.repository_id AS projection_repository_id,
    projection_binding.binding_id AS projection_binding_id,
    projection_binding.provider_id AS projection_provider_id,
    projection_binding.provider_session_id AS projection_provider_session_id,
    projection_binding.provider_thread_id AS projection_provider_thread_id,
    projection_binding.bound_cwd AS projection_bound_cwd,
    projection_binding.worktree_id AS projection_worktree_id,
    projection_binding.routing_version AS projection_binding_routing_version,
    (SELECT bindings.agent_id FROM agent_sessions bindings
     WHERE bindings.session_id = sessions.id AND bindings.unbound_at IS NULL
     LIMIT 1) AS projection_binding_agent_id,
    projection_turn.turn_id AS projection_turn_id,
    projection_turn.binding_id AS projection_turn_binding,
    projection_turn.started_at AS projection_turn_start,
    projection_turn.ended_at AS projection_turn_end,
    CASE WHEN projection_turn.execution_status='failed' AND projection_turn.turn_id GLOB 'coordination:*'
      AND json_valid(projection_turn.failure_json)
      THEN json_extract(projection_turn.failure_json,'$.code')='CHECKLIST_CONTINUATION_RETIRED'
    END AS projection_retired_continuation,
    COALESCE(projection_turn.execution_status,
      CASE WHEN sessions.status = 'complete' THEN 'completed' ELSE sessions.status END) AS projection_execution_status,
    (SELECT deliveries.status FROM message_deliveries deliveries
     WHERE deliveries.session_id = sessions.id
     ORDER BY deliveries.created_at DESC, deliveries.delivery_id DESC
     LIMIT 1) AS projection_delivery_status,
    projection_cursor.connection_status AS projection_provider_connection_status,
    projection_cursor.sync_health AS projection_sync_health
    FROM sessions
    LEFT JOIN session_turns projection_turn ON projection_turn.rowid = ${projectedTurnRowSQL("sessions.id")}
    ${sessionOwnershipJoinsSQL}
    LEFT JOIN provider_thread_bindings projection_binding
      ON projection_binding.provider_thread_id = projection_logical.active_thread_id
     AND projection_binding.logical_session_id = projection_logical.logical_session_id
     AND projection_binding.state = 'active'
    LEFT JOIN provider_binding_cursors projection_cursor ON projection_cursor.binding_id=projection_binding.binding_id`;
}

export function sessionPresentationTitle(row) {
  return row.projection_owner_title ?? row.title ?? row.id;
}

// Chats may have a projection before Provider bootstrap. A worker must
// always have a matching logical owner, including during startup.
export function liveProjectionSQL(owner = "projection_logical") {
  return `sessions.deleted_at IS NULL AND ${owner}.deleted_at IS NULL AND ${owner}.deletion_status IS NOT 'deleted'
    AND ((${owner}.logical_session_id IS NULL AND sessions.session_kind IS NOT 'worker')
      OR (${owner}.project_id IS sessions.project_id AND ${owner}.session_kind=sessions.session_kind))`;
}

export function effectiveSessionArchivedSQL(alias = "projection_logical") {
  return `COALESCE(${alias}.archived,sessions.archived)`;
}

export function normalizedExecutionStatus(value) {
  return value === "complete" ? "completed" : value;
}

export function normalizedProviderConnectionStatus(value) {
  const normalized = String(value ?? "").toLowerCase();
  if (normalized.includes("reconnect") || normalized.includes("connect")) {
    return normalized.includes("disconnect") ? "disconnected" : "connected";
  }
  return "disconnected";
}

export function parseActiveChoicePrompt(value) {
  const parsed = parseJson(value, null);
  if (!parsed || parsed.status !== "active" || !Array.isArray(parsed.options) || parsed.options.length < 2) {
    return null;
  }
  return parsed;
}

export function capabilitiesForStoredProvider(provider = "", status = "") {
  if (provider === "codex-app-server") {
    return {
      canSend: status !== "failed",
      canSwitchModel: true,
      canSwitchReasoning: true,
      canInterrupt: status === "running",
      canReconnect: false
    };
  }
  if (provider === "claude-sdk") {
    return {
      canSend: status !== "failed",
      canSwitchModel: true,
      canSwitchReasoning: false,
      canInterrupt: false,
      canReconnect: true
    };
  }
  return null;
}

export function normalizedStoredProviderCapabilities(provider = "", status = "", persisted = null) {
  const fallback = capabilitiesForStoredProvider(provider, status);
  if (provider === "claude-sdk") return {
    ...fallback,
    // A failed Turn is not a failed Session. Respect the current execution
    // projection, including an explicit denial for a broken Provider binding.
    ...(typeof persisted?.canSend === "boolean" ? { canSend: persisted.canSend } : {}),
    // Interrupt availability comes from the execution projection. The legacy
    // fallback must not hide an active Turn (or override an explicit denial).
    ...(typeof persisted?.canInterrupt === "boolean" ? { canInterrupt: persisted.canInterrupt } : {})
  };
  if (provider === "codex-app-server") {
    return {
      ...fallback,
      ...(persisted && typeof persisted === "object" ? persisted : {}),
      // Older Codex projections persisted this as false before reasoning
      // switching was implemented. Provider capability is authoritative; do
      // not let that compatibility snapshot permanently lock configuration.
      canSwitchReasoning: true
    };
  }
  return persisted ?? fallback;
}

export function modelFromArgs(args = []) {
  for (let index = 0; index < args.length; index += 1) {
    if ((args[index] === "-m" || args[index] === "--model") && args[index + 1]) {
      return args[index + 1];
    }
  }
  return null;
}

export function reasoningFromArgs(args = []) {
  for (let index = 0; index < args.length; index += 1) {
    if ((args[index] === "-c" || args[index] === "--config") && args[index + 1]) {
      const match = String(args[index + 1]).match(/^model_reasoning_effort\s*=\s*["']?([^"']+)["']?$/);
      if (match?.[1]) {
        return match[1];
      }
    }
  }
  return null;
}

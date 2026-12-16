import { parseJson } from "./storedJson.mjs";

// Partially upgraded routes can have default ownership fields while the
// attached Task still owns the worker. Migration assigns resource_id on cutover.
export function sessionOwnerLifecycleSQL(logical, session) {
  return `CASE WHEN ${logical}.resource_id IS NOT NULL OR ${session}.task_id IS NULL
    THEN ${logical}.lifecycle_state END`;
}

export function sessionProjectionSelectSQL() {
  return `SELECT sessions.*,
    projection_task.processing_source AS processing_source,
    projection_task.coordination_enabled AS super_agent_enabled,
    projection_task.current_session_id AS mode_owner_session_id,
    (SELECT sh.main_session_id FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=projection_logical.logical_session_id) AS projection_summary_owner,
    (SELECT rq.main_session_id FROM coordination_requests rq WHERE rq.shadow_session_id=projection_logical.logical_session_id) AS projection_request_owner,
    (SELECT COUNT(*) FROM coordination_requests rq
      WHERE rq.main_session_id=projection_logical.logical_session_id AND rq.status='running') AS running_request_shadow_count,
    projection_logical.logical_session_id AS projection_logical_session_id,
    projection_logical.project_id AS projection_owner_project_id,
    projection_logical.historical_task_id AS projection_historical_task_id,
    projection_logical.title AS projection_owner_title,
    ${sessionOwnerLifecycleSQL("projection_logical", "sessions")} AS projection_owner_lifecycle,
    projection_logical.parent_logical_session_id AS projection_owner_parent_id,
    projection_logical.session_kind AS projection_owner_kind,
    projection_logical.coordination_enabled AS projection_owner_coordination,
    projection_logical.ownership_revision AS projection_owner_revision,
    projection_task.resource_version AS projection_task_revision,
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
    (SELECT cursors.connection_status
     FROM logical_sessions logical
     JOIN provider_thread_bindings bindings
       ON bindings.provider_thread_id = logical.active_thread_id
     LEFT JOIN provider_binding_cursors cursors
       ON cursors.binding_id = bindings.binding_id
     WHERE logical.legacy_session_id = sessions.id
     LIMIT 1) AS projection_provider_connection_status,
    projection_task.lifecycle_state AS projection_task_status,
    projection_task.archived AS projection_task_archived,
    (SELECT cursors.sync_health
     FROM logical_sessions logical
     JOIN provider_thread_bindings bindings
       ON bindings.provider_thread_id = logical.active_thread_id
     LEFT JOIN provider_binding_cursors cursors
       ON cursors.binding_id = bindings.binding_id
     WHERE logical.legacy_session_id = sessions.id
     LIMIT 1) AS projection_sync_health
    FROM sessions
    LEFT JOIN tasks projection_task ON projection_task.id=sessions.task_id
    LEFT JOIN session_turns projection_turn ON projection_turn.rowid = COALESCE(
      (SELECT rowid FROM session_turns WHERE session_id = sessions.id AND execution_status = 'blocked' ORDER BY updated_at DESC, rowid DESC LIMIT 1),
      (SELECT rowid FROM session_turns WHERE session_id = sessions.id AND execution_status = 'running' ORDER BY updated_at DESC, rowid DESC LIMIT 1),
      (SELECT rowid FROM session_turns WHERE session_id = sessions.id
       ORDER BY COALESCE(ended_at, started_at, updated_at) DESC, rowid DESC LIMIT 1))
    LEFT JOIN logical_sessions projection_logical
      ON projection_logical.legacy_session_id = sessions.id AND projection_logical.deleted_at IS NULL
    LEFT JOIN provider_thread_bindings projection_binding
      ON projection_binding.provider_thread_id = projection_logical.active_thread_id
     AND projection_binding.logical_session_id = projection_logical.logical_session_id
     AND projection_binding.state = 'active'`;
}

export function sessionPresentationTitle(row) {
  if (row.projection_owner_lifecycle != null) return row.projection_owner_title ?? row.title ?? row.id;
  return row.title ?? row.id;
}

export function effectiveSessionArchivedSQL() {
  return `CASE
    WHEN sessions.archived = 1 THEN 1
    WHEN sessions.session_kind = 'worker' AND EXISTS (
      SELECT 1 FROM tasks archive_task
      WHERE archive_task.id = sessions.task_id
        AND (archive_task.lifecycle_state = 'done' OR archive_task.archived = 1)
    ) THEN 1
    ELSE 0
  END`;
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

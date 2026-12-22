// v48 -> v49. This file is the checksum boundary for the entire cutover.
// The runner owns BEGIN IMMEDIATE, FK restoration, history and user_version.
// All identity maps are connection-local and disappear before commit.
export const rebuildForeignKeys = true;

// [input, destination, ...columns addressing the old business owner].
// Operation/message IDs and automation IDs deliberately never enter this map.
const transfers = [
  ["artifact_audit_events", "artifact_audit_events", "task_id"],
  ["artifact_references", "artifact_references"],
  ["artifact_storage_directories", "artifact_storage_directories"],
  ["artifact_usage_events", "artifact_usage_events", "task_id"],
  ["artifact_worker_create_operations", "artifact_worker_create_operations", "task_id"],
  ["artifact_worker_publish_operations", "artifact_worker_publish_operations", "task_id"],
  ["artifacts", "artifacts"],
  ["child_artifact_cleanup_files", "child_artifact_cleanup_files", "task_id"],
  ["child_artifact_lifecycle", "child_artifact_lifecycle", "origin_task_id", "retired_task_id"],
  ["child_reclaim_batches", "child_reclaim_batches", "parent_id"],
  ["child_reclaim_setting_changes", "child_reclaim_setting_changes", "task_id"],
  ["child_reclamation_receipts", "child_reclamation_receipts", "task_id", "parent_task_id"],
  ["child_task_delivery_operations", "child_session_delivery_operations", "child_task_id", "parent_task_id"],
  ["collaboration_sessions", "collaboration_sessions", "requester_task_id"],
  ["coordination_progress_assignments", "coordination_progress_assignments", "task_id"],
  ["coordination_progress_batches", "coordination_progress_batches", "parent_task_id"],
  ["coordination_requests", "coordination_requests", "parent_task_id"],
  ["coordination_shadow_reclamation", "coordination_shadow_reclamation", "task_id"],
  ["coordination_shadow_sessions", "coordination_shadow_sessions", "parent_task_id"],
  ["execution_checklist_continuations", "execution_checklist_continuations", "task_id"],
  ["execution_checklist_operations", "execution_checklist_operations", "task_id"],
  ["execution_checklist_plans", "execution_checklist_plans", "task_id"],
  ["execution_checklists", "execution_checklists", "task_id"],
  ["execution_spaces", "execution_spaces", "task_id"],
  ["hub_intent_cache", "hub_intent_cache", "task_id"],
  ["memories", "memories", "task_id"],
  ["project_code_receipts", "project_code_receipts", "task_id"],
  ["project_session_startup_bindings", "project_session_startup_bindings", "task_id"],
  ["project_session_startup_operations", "project_session_startup_operations", "task_id"],
  ["project_task_association_audit", "project_session_association_audit"],
  ["quarantined_task_memories", "quarantined_session_memories"],
  ["repository_integration_items", "repository_integration_items", "task_id"],
  ["repository_integration_runs", "repository_integration_runs", "conflict_task_id"],
  ["scheduled_session_events", "scheduled_session_events"],
  ["scheduled_session_runs", "scheduled_session_runs"],
  ["scheduled_session_tasks", "session_automations"],
  ["session_association_repair_audit", "session_association_repair_audit", "previous_task_id", "repaired_task_id"],
  ["session_erasure_jobs", "session_erasure_jobs", "task_id"],
  ["session_fork_operations", "session_fork_operations"],
  ["sessions", "sessions"],
  ["task_cancellation_operations", "session_cancellation_operations", "task_id"],
  ["task_completion_authorizations", "session_completion_authorizations", "task_id"],
  ["task_completion_intents", "session_completion_intents", "task_id"],
  ["task_completion_operations", "session_completion_operations", "task_id"],
  ["task_coordination_dispatches", "session_coordination_dispatches", "parent_task_id", "target_task_id"],
  ["task_creation_origins", "session_creation_origins", "task_id", "creation_context_task_id"],
  ["task_deletion_operations", "session_deletion_operations", "task_id"],
  ["task_delivery_worktrees", "session_delivery_worktrees", "task_id"],
  ["task_dependencies", "session_dependencies", "task_id", "target_task_id"],
  ["task_file_references", "session_file_references", "task_id"],
  ["task_integration_acceptances", "session_integration_acceptances", "task_id"],
  ["task_integration_snapshots", "session_integration_snapshots", "task_id"],
  ["task_snapshots", "session_snapshots", "task_id"],
  ["task_status_repair_audit", "session_status_repair_audit", "task_id", "source_task_id"],
  ["task_summary_jobs", "session_summary_jobs", "task_id"],
  ["task_summary_versions", "session_summary_versions", "task_id"],
  ["task_title_migration_audit", "session_title_migration_audit", "task_id"],
  ["verification_budget_charges", "verification_budget_charges", "executor_task_id"],
  ["verification_budgets", "verification_budgets", "task_id"],
  ["workspace_creation_requests", "workspace_creation_requests", "task_id"],
  ["worktree_cleanup_claims", "worktree_cleanup_claims"],
  ["session_cleanup_items", "session_cleanup_items", "task_id"]
];

function reject(reason, key) {
  throw new Error(`SESSION_IDENTITY_${reason}: ${key}`);
}

function hasTable(db, name) {
  return !!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", [name]);
}

function one(reason, id, ...values) {
  const present = new Set(values.filter(value => value != null && value !== ""));
  if (present.size > 1) reject(reason, id);
  return present.values().next().value ?? null;
}

function claim(map, key, route, error) {
  if (key == null) return;
  if (map.has(key) && map.get(key) !== route) reject(error, key);
  map.set(key, route);
}

function resolveOwners(db) {
  const byId = new Map(), projections = new Map(), workers = new Map();
  const tasks = new Map(db.all(`SELECT id,project_id,current_session_id,parent_task_id,source_task_id,deletion_status
    FROM tasks`).map(row => [row.id, row]));
  const add = row => {
    if (!row.id) reject("MISSING_ID", row.legacy);
    claim(byId, row.id, row, "CONFLICT");
    claim(projections, row.legacy, row, "DUPLICATE_PROJECTION");
    return row;
  };
  for (const row of db.all(`SELECT logical_session_id AS id, legacy_session_id AS legacy, resource_id,
      historical_task_id AS owner, historical_parent_task_id AS historicalParent,
      parent_logical_session_id AS parent, project_id AS project, session_kind AS kind, deleted_at AS retired
    FROM logical_sessions`)) add(row);

  // Projections can predate routing, including failed startup reservations.
  // Do not choose an owner by recency, a thread, a title or a matching role.
  for (const s of db.all("SELECT id,task_id,session_kind,project_id,deleted_at FROM sessions")) {
    const route = projections.get(s.id) ?? add({ id: s.id, legacy: s.id });
    route.owner = one("OWNER_CONFLICT", s.id, route.owner, s.task_id);
    route.project = one("PROJECT_CONFLICT", s.id, route.project, s.project_id);
    route.kind = one("KIND_CONFLICT", s.id, ...[route.kind, s.session_kind].filter(kind => kind !== "legacy"))
      ?? (route.owner ? "worker" : "legacy");
    route.retired ??= s.deleted_at;
  }
  for (const [key, route] of projections) {
    if (byId.has(key) && byId.get(key) !== route) reject("AMBIGUOUS_ALIAS", key);
  }
  const bind = (route, owner) => {
    route.owner = one("OWNER_CONFLICT", route.id, route.owner, owner);
    route.kind = one("KIND_CONFLICT", route.id, route.kind === "legacy" ? null : route.kind, "worker");
    route.project = one("PROJECT_CONFLICT", route.id, route.project, tasks.get(owner)?.project_id);
  };
  if (hasTable(db, "legacy_session_resolution")) {
    for (const row of db.all(`SELECT logical_session_id,source_id FROM legacy_session_resolution WHERE source_kind='task'`)) {
      const route = byId.get(row.logical_session_id);
      if (route) bind(route, row.source_id);
    }
  }

  // Both request and summary shadows are delegates, never additional owners.
  const delegations = db.all(`SELECT main_session_id,shadow_session_id,parent_task_id FROM coordination_shadow_sessions
    UNION SELECT main_session_id,shadow_session_id,parent_task_id FROM coordination_requests`);
  for (const edge of delegations) {
    const main = byId.get(edge.main_session_id), shadow = byId.get(edge.shadow_session_id);
    if ((!main && projections.has(edge.main_session_id)) || (!shadow && projections.has(edge.shadow_session_id)))
      reject("DELEGATION_CONFLICT", edge.main_session_id);
    if (main) bind(main, edge.parent_task_id);
    if (!shadow) continue; // A retired delegation can outlive its projection.
    if (shadow === main || shadow.parent != null) reject("INVALID_SHADOW", shadow.id);
    bind(shadow, edge.parent_task_id);
    shadow.delegate = one("SHADOW_CONFLICT", shadow.id, shadow.delegate, main?.id ?? edge.main_session_id);
  }

  const attach = (owner, id, required) => {
    if (!id) return;
    const route = projections.get(id);
    if (!route) {
      if (required) reject("MISSING_PROJECTION", id);
      return;
    }
    if (route.delegate) reject("SHADOW_AS_OWNER", id);
    bind(route, owner);
  };
  for (const task of tasks.values()) {
    attach(task.id, task.current_session_id, !task.deletion_status);
  }
  for (const row of db.all("SELECT task_id,session_id FROM task_start_sessions")) attach(row.task_id, row.session_id, true);
  for (const row of db.all(`SELECT task_id,logical_session_id FROM project_session_startup_bindings
      WHERE status IN ('binding','ready') OR logical_session_id IN (SELECT logical_session_id FROM logical_sessions)
      UNION SELECT task_id,logical_session_id FROM project_session_startup_operations WHERE logical_session_id IS NOT NULL
      UNION SELECT task_id,logical_session_id FROM execution_spaces WHERE logical_session_id IS NOT NULL`)) {
    const route = byId.get(row.logical_session_id);
    if (!route || route.delegate) reject("STARTUP_SCOPE", row.logical_session_id);
    bind(route, row.task_id);
  }
  for (const route of byId.values()) {
    if (route.resource_id && ![route.id, route.legacy, route.owner].includes(route.resource_id)) {
      if (!tasks.has(route.resource_id)) reject("RESOURCE_CONFLICT", route.id);
      bind(route, route.resource_id);
    }
    if (route.owner) {
      bind(route, route.owner);
      if (!route.delegate) claim(workers, route.owner, route, "MULTIPLE_WORKERS");
    } else if (route.kind === "worker" && route.resource_id) {
      // Native v48 workers already owned their own records, without a tasks row.
      if (tasks.has(route.resource_id)) reject("RESOURCE_CONFLICT", route.id);
      claim(workers, route.resource_id, route, "MULTIPLE_WORKERS");
    }
  }

  // An allocation can own worktrees, grants, audit history or a failed delete
  // without ever having had a conversation. Give it a single reserved identity.
  for (const task of tasks.values()) {
    if (workers.has(task.id)) continue;
    const route = add({ id: "session:" + globalThis.crypto.randomUUID(), legacy: null,
      owner: task.id, kind: "worker", project: task.project_id });
    workers.set(task.id, route);
  }
  for (const edge of delegations) {
    const main = byId.get(edge.main_session_id);
    if (main && main !== workers.get(edge.parent_task_id)) reject("DELEGATION_CONFLICT", edge.main_session_id);
  }
  const workerId = id => {
    if (id == null) return null;
    if (!workers.has(id)) reject("MISSING_WORKER", id);
    return workers.get(id).id;
  };
  for (const route of byId.values()) {
    if (route.delegate) continue;
    const task = tasks.get(route.owner);
    route.parent = one("PARENT_CONFLICT", route.id, route.parent,
      workerId(task?.parent_task_id), workerId(route.historicalParent));
    route.source = workerId(task?.source_task_id);
  }

  const visited = new Set();
  for (const start of byId.values()) {
    if (start.delegate && !workers.has(start.owner)) reject("MISSING_DELEGATOR", start.id);
    const path = new Set();
    let row = start;
    while (row.parent && !visited.has(row.id)) {
      if (path.has(row.id)) reject("PARENT_CYCLE", row.id);
      path.add(row.id);
      const parent = byId.get(row.parent);
      if (!parent || row.kind !== "worker" || parent.kind !== "worker" || parent.delegate ||
          parent.project !== row.project) reject("PARENT_SCOPE", row.id);
      row = parent;
    }
    for (const id of path) visited.add(id);
  }

  db.run(`CREATE TEMP TABLE v49_routes (
      id TEXT PRIMARY KEY, legacy TEXT UNIQUE, owner TEXT, delegate TEXT, project TEXT,
      kind TEXT, parent TEXT, source TEXT, retired TEXT
    ) WITHOUT ROWID;
    CREATE TEMP TABLE v49_workers (
      old_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, public_id TEXT NOT NULL, project TEXT
    ) WITHOUT ROWID;`);
  for (const route of byId.values()) {
    db.run("INSERT INTO temp.v49_routes VALUES(?,?,?,?,?,?,?,?,?)",
      [route.id, route.legacy, route.owner, route.delegate, route.project, route.kind, route.parent, route.source, route.retired]);
  }
  for (const [old, row] of workers) {
    db.run("INSERT INTO temp.v49_workers VALUES(?,?,?,?)", [old, row.id, row.legacy ?? row.id, row.project]);
  }
  return workers;
}

function validateOwnership(db) {
  const delivery = db.get(`SELECT operation_id FROM child_task_delivery_operations
    WHERE (json_type(snapshot_json,'$.taskId') IS NOT NULL AND json_extract(snapshot_json,'$.taskId') IS NOT child_task_id)
       OR (json_type(snapshot_json,'$.parentTaskId') IS NOT NULL AND json_extract(snapshot_json,'$.parentTaskId') IS NOT parent_task_id)
       OR (json_type(snapshot_json,'$.projectId') IS NOT NULL AND json_extract(snapshot_json,'$.projectId') IS NOT project_id)
    LIMIT 1`);
  if (delivery) reject("DELIVERY_SCOPE", delivery.operation_id);
  for (const [table, key, task, session] of [
    ["artifacts", "artifact_id", "bound_task_id", "bound_session_id"],
    ["artifact_references", "reference_id", "task_id", "session_id"]
  ]) {
    // The creator and the recipient can differ after a transfer. Neither a
    // source event nor a revoked reference can grant a different owner access.
    const conflict = db.get(`SELECT r.${key} AS id FROM ${table} r
      LEFT JOIN temp.v49_workers w ON w.old_id=r.${task}
      LEFT JOIN temp.v49_routes a ON a.id=r.${session} OR a.legacy=r.${session}
      WHERE (a.id IS NOT NULL AND a.project IS NOT NULL AND r.project_id IS NOT NULL AND a.project<>r.project_id)
        OR (r.${task} IS NOT NULL AND (
          w.id IS NULL OR r.project_id IS NOT w.project OR
          (r.${session} IS NOT NULL AND a.id IS NOT w.id AND a.owner IS NOT w.old_id))) LIMIT 1`);
    if (conflict) reject("ARTIFACT_SCOPE", conflict.id);
  }
  // Erasing the owner can clear both bindings on a revoked artifact. Keep
  // its history private and revoked, without inferring an owner from a grant.
  const unbound = db.get(`SELECT artifact_id FROM artifacts
    WHERE (visibility='task_private' OR scope='task') AND status IS NOT 'revoked'
      AND bound_task_id IS NULL AND bound_session_id IS NULL LIMIT 1`);
  if (unbound) reject("UNBOUND_PRIVATE_ARTIFACT", unbound.artifact_id);
  for (const table of ["artifact_worker_create_operations","artifact_worker_publish_operations"]) {
    const mismatch = db.get(`SELECT p.artifact_id FROM ${table} p
      LEFT JOIN temp.v49_workers w ON w.old_id=p.task_id
      LEFT JOIN artifact_references ref ON ref.reference_id=p.reference_id
      LEFT JOIN artifacts a ON a.artifact_id=p.artifact_id
      WHERE p.project_id IS NOT w.project OR p.project_id IS NOT a.project_id
        OR ref.artifact_id IS NOT p.artifact_id OR ref.project_id IS NOT p.project_id LIMIT 1`);
    if (mismatch) reject("ARTIFACT_RECEIPT", mismatch.artifact_id);
  }

  const fork = db.get(`SELECT request_id FROM session_fork_operations f
    LEFT JOIN temp.v49_workers w ON w.old_id=f.target_task_id WHERE f.target_task_id IS NOT NULL
      AND (w.id IS NULL OR (f.target_session_id IS NOT NULL AND f.target_session_id NOT IN (w.public_id,w.id))) LIMIT 1`);
  if (fork) reject("FORK_TARGET", fork.request_id);
  for (const [table, projection] of [
    ["project_session_startup_operations", "legacy_session_id"],
    ["execution_spaces", "session_id"]
  ]) {
    const conflict = db.get(`SELECT w.id FROM ${table} op JOIN temp.v49_workers w ON w.old_id=op.task_id
      WHERE op.project_id IS NOT w.project OR (op.logical_session_id IS NOT NULL AND op.logical_session_id<>w.id)
        OR (op.${projection} IS NOT NULL AND op.${projection}<>w.public_id)
        OR (op.reserved_session_id IS NOT NULL AND op.reserved_session_id<>w.public_id
          AND EXISTS(SELECT 1 FROM sessions WHERE id=op.reserved_session_id)) LIMIT 1`);
    if (conflict) reject("STARTUP_SCOPE", conflict.id);
  }
  // Check the old owner while it still exists. The receipt bytes (including
  // the old field name) must remain identical to the original hash input.
  const mismatch = db.get(`WITH receipts(id,owner,logical,body) AS (
      SELECT o.startup_operation_id,o.task_id,o.logical_session_id,r.receipt_json
      FROM project_session_startup_operations o JOIN project_session_startup_receipts r USING(startup_operation_id)
      UNION ALL SELECT execution_space_id,task_id,logical_session_id,receipt_json FROM execution_spaces
        WHERE strategy='managedSandbox' AND status='ready'
    ) SELECT id FROM receipts WHERE json_type(body,'$.taskId') IS NOT NULL AND (
      json_extract(body,'$.taskId') IS NOT owner OR json_type(body,'$.workerSessionId') IS NOT NULL
      OR json_extract(body,'$.logicalSessionId') IS NOT logical
      OR json_extract(body,'$.startupOperationId') IS NOT id) LIMIT 1`);
  if (mismatch) reject("STARTUP_SCOPE", mismatch.id);
  const invalid = db.get(`SELECT id FROM memories WHERE
    (owner_type='task' AND (task_id IS NULL OR owner_id IS NOT task_id))
    OR (owner_type<>'task' AND task_id IS NOT NULL) LIMIT 1`);
  if (invalid) reject("MEMORY_OWNER", invalid.id);
  if (hasTable(db, "legacy_session_resolution")) {
    const mismatch = db.get(`SELECT r.source_id FROM legacy_session_resolution r JOIN temp.v49_routes l
      ON l.id=r.logical_session_id WHERE r.source_kind='session' AND r.source_id IS NOT l.legacy LIMIT 1`);
    if (mismatch) reject("PREVIOUS_RESOLUTION", mismatch.source_id);
  }
  if (hasTable(db, "session_ownership_migration")) {
    const prior = db.get(`SELECT m.source_id FROM session_ownership_migration m
      JOIN temp.v49_routes l ON l.legacy=m.source_id WHERE m.source_table='sessions'
        AND m.state='applied' AND m.target_logical_session_id IS NOT l.id LIMIT 1`);
    if (prior) reject("PREVIOUS_RESOLUTION", prior.source_id);
  }
}

function insertSessions(db) {
  // The existing logical row is authoritative. Early routes sometimes carried
  // only routing fields and default values from ALTER ADD COLUMN.
  db.run(`INSERT INTO logical_sessions(
    logical_session_id,legacy_session_id,project_id,title,session_kind,parent_logical_session_id,
    priority,lifecycle_state,role_id,ownership_revision,auto_title_enabled,coordination_enabled,
    active_thread_id,active_workspace_id,repository_id,routing_version,transition_state,
    pinned,archived,deleted_at,created_at,updated_at,
    execution_status,acceptance_assessment_json,current_snapshot_id,revision,user_summary_json,
    created_by_session_id,source_worker_session_id,collaboration_relation,idempotency_key,
    creation_reference_fingerprint,creation_intent_json,creation_intent_fingerprint,canceled_at,
    cancel_reason,deletion_status,deletion_error,deletion_worktree_removed_at,completion_operation_id,
    completion_source_type,cancellation_operation_id,hierarchy_revision,creation_state,creation_error_code,
    processing_source,processing_job_id,auto_reclaim_on_completion)
  SELECT r.id,r.legacy,r.project,
    COALESCE(NULLIF(l.title,''),NULLIF(s.title,''),i.requested_title,a.chosen_title,a.former_task_title,r.id),
    COALESCE(r.kind,'legacy'),r.parent,
    COALESCE(CASE WHEN l.session_kind IS NOT NULL THEN l.priority END,t.priority,l.priority,'medium'),
    COALESCE(l.lifecycle_state,t.lifecycle_state,'in_progress'),
    COALESCE(l.role_id,t.main_agent_id,s.agent_id),
    MAX(COALESCE(l.ownership_revision,1),COALESCE(t.resource_version,1)),
    COALESCE(CASE WHEN l.resource_id IS NOT NULL THEN l.auto_title_enabled END,t.auto_title_enabled,l.auto_title_enabled,1),
    COALESCE(CASE WHEN l.resource_id IS NOT NULL THEN l.coordination_enabled END,t.coordination_enabled,l.coordination_enabled,0),
    l.active_thread_id,l.active_workspace_id,l.repository_id,COALESCE(l.routing_version,1),l.transition_state,
    COALESCE(l.pinned,s.pinned,0),COALESCE(l.archived,s.archived,t.archived,0),
    COALESCE(r.retired,CASE WHEN t.deletion_status='deleted' THEN t.updated_at END),
    COALESCE(l.created_at,s.created_at,t.created_at),COALESCE(l.updated_at,s.updated_at,t.updated_at),
    COALESCE(t.execution_status,'idle'),COALESCE(t.acceptance_assessment_json,'{}'),t.current_snapshot_id,
    COALESCE(t.revision,1),t.user_summary_json,t.created_by_session_id,r.source,t.collaboration_relation,t.idempotency_key,
    t.creation_reference_fingerprint,t.creation_intent_json,t.creation_intent_fingerprint,t.canceled_at,
    t.cancel_reason,t.deletion_status,t.deletion_error,t.deletion_worktree_removed_at,t.completion_operation_id,
    t.completion_source_type,t.cancellation_operation_id,COALESCE(t.hierarchy_revision,1),COALESCE(t.creation_state,'ready'),
    t.creation_error_code,t.processing_source,t.processing_job_id,COALESCE(t.auto_reclaim_on_completion,0)
    FROM temp.v49_routes r
    LEFT JOIN v48_logical_sessions l ON l.logical_session_id=r.id
    LEFT JOIN v48_sessions s ON s.id=r.legacy
    LEFT JOIN tasks t ON t.id=r.owner AND r.delegate IS NULL
    LEFT JOIN task_start_title_inputs i ON i.task_id=t.id
    LEFT JOIN task_title_migration_audit a ON a.task_id=t.id`);
  if (db.get(`SELECT 1 FROM temp.v49_routes r LEFT JOIN logical_sessions l ON l.logical_session_id=r.id
      WHERE l.logical_session_id IS NULL OR l.legacy_session_id IS NOT r.legacy LIMIT 1`)) reject("LOST_SESSION", "logical_sessions");
}

function requireMapped(db, table, key, filter = "1") {
  const missing = db.get(`SELECT r.${key} AS id FROM ${table} r WHERE r.${key} IS NOT NULL AND (${filter})
    AND NOT EXISTS(SELECT 1 FROM temp.v49_workers w WHERE w.old_id=r.${key}) LIMIT 1`);
  if (missing) reject("UNRESOLVED_REFERENCE", `${table}.${key} (${missing.id})`);
}

const mapped = key => `(SELECT id FROM temp.v49_workers WHERE old_id=r.${key})`;
const publicId = key => `(SELECT public_id FROM temp.v49_workers WHERE old_id=r.${key})`;
const grant = (key, session) => `CASE WHEN r.${session} IS NOT NULL THEN COALESCE(
    (SELECT legacy FROM temp.v49_routes WHERE id=r.${session}),r.${session})
  ELSE ${publicId(key)} END`;

// Explicit exceptions to the relational transfers. Existing session keys and
// receipts are immutable unless their column is listed here.
const projections = {
  sessions: {
    title: "l.title", archived: "l.archived", pinned: "l.pinned",
    project_id: "l.project_id", session_kind: "l.session_kind", deleted_at: "l.deleted_at"
  },
  session_fork_operations: { target_session_id: `COALESCE(r.target_session_id,${publicId("target_task_id")})` },
  scheduled_session_runs: { automation_id: "r.task_id", agent_operation_id: "r.agent_task_id" },
  scheduled_session_events: { automation_id: "r.task_id" },
  scheduled_session_tasks: { automation_id: "r.task_id" },
  task_title_migration_audit: { former_worker_title: "r.former_task_title" },
  artifacts: {
    bound_session_id: grant("bound_task_id", "bound_session_id"),
    scope: "CASE WHEN r.scope='task' OR r.visibility='task_private' THEN 'session' ELSE r.scope END",
    visibility: "CASE WHEN r.visibility='task_private' OR r.scope='task' THEN 'session_private' ELSE r.visibility END"
  },
  artifact_references: { session_id: grant("task_id", "session_id") },
  artifact_storage_directories: {
    entity_kind: "CASE WHEN r.entity_kind='task' THEN 'session' ELSE r.entity_kind END",
    entity_id: `CASE WHEN r.entity_kind='task' THEN ${publicId("entity_id")} ELSE r.entity_id END`
  },
  memories: {
    owner_type: "CASE WHEN r.owner_type='task' THEN 'workerSession' ELSE r.owner_type END",
    owner_id: `CASE WHEN r.owner_type='task' THEN ${mapped("owner_id")} ELSE r.owner_id END`
  },
  quarantined_task_memories: { owner_id: `COALESCE(${mapped("owner_id")},r.owner_id)` }
};

function copyTable(db, from, to, ...keys) {
  const input = from === to ? "v48_" + from : from;
  const columns = db.all(`PRAGMA table_info(${to})`).map(row => row.name);
  const expressions = { ...projections[from] };
  for (const key of keys) {
    requireMapped(db, input, key);
    expressions[key.replace(/task_id$/, "worker_session_id")] = mapped(key);
  }
  if (from === "artifact_storage_directories") requireMapped(db, input, "entity_id", "r.entity_kind='task'");
  // Use column names, since v44 stores can have different column order. A
  // missing column must stop the upgrade instead of silently taking a default.
  const dropped = ["sessions", "session_fork_operations", "artifacts", "artifact_references"].includes(from) ? 1 : 0;
  if (db.get(`SELECT COUNT(*) AS n FROM pragma_table_info(?)`, [input]).n !== columns.length + dropped)
    reject("UNEXPECTED_COLUMNS", input);
  const fields = columns.map(name => expressions[name] ?? `r.${name}`);
  if (from !== "session_cleanup_items") {
    columns.unshift("rowid");
    fields.unshift("r.rowid");
  }
  const join = from === "sessions" ? "JOIN logical_sessions l ON l.legacy_session_id=r.id" : "";
  // A v48 private file could reserve both a task directory and a nested
  // session directory. Keep the session reservation. Version paths are immutable.
  const filter = from === "artifact_storage_directories" ? `WHERE r.entity_kind <> 'task' OR (
    NOT EXISTS (SELECT 1 FROM ${input} s WHERE s.entity_kind='session' AND s.entity_id=${publicId("entity_id")})
    AND NOT EXISTS (SELECT 1 FROM ${input} s WHERE s.entity_kind='session' AND s.directory_key=r.directory_key)
  )` : "";
  db.run(`INSERT INTO ${to}(${columns.join(",")}) SELECT ${fields.join(",")} FROM ${input} r ${join} ${filter}`);
  if (db.get("SELECT changes() AS n").n !== db.get(`SELECT COUNT(*) AS n FROM ${input} r ${filter}`).n)
    reject("ROW_COUNT", input);
  db.run(`DROP TABLE ${input}`);
}

// The two history tables can be orders of magnitude larger than the inventory.
// Update missing claims in place. In particular, FTS and quick-message cursors
// both refer to the original session_items.rowid. No timeline event is emitted.
function claimTimeline(db, progress) {
  const trigger = db.get("SELECT sql FROM sqlite_schema WHERE name='session_timeline_update' AND type='trigger'");
  if (trigger) db.run("DROP TRIGGER session_timeline_update");
  for (const table of ["session_items", "session_events"]) {
    let cursor = db.get(`SELECT MIN(rowid) AS id FROM ${table}`).id;
    while (cursor != null) {
      const end = cursor + 8191;
      // session_events has never required a surviving sessions row. Leave
      // detached history untouched, including any existing ownership evidence.
      const page = db.get(`SELECT
          MIN(CASE WHEN h.logical_session_id<>l.logical_session_id THEN h.rowid END) AS conflict,
          MAX(h.logical_session_id IS NULL) AS pending
        FROM ${table} h JOIN logical_sessions l ON l.legacy_session_id=h.session_id
        WHERE h.rowid BETWEEN ? AND ?`, [cursor,end]);
      if (page.conflict != null) reject("TIMELINE_CONFLICT", table + "/" + page.conflict);
      if (page.pending) db.run(`UPDATE ${table} AS h SET logical_session_id=l.logical_session_id
          FROM logical_sessions l WHERE h.rowid BETWEEN ? AND ? AND h.logical_session_id IS NULL
          AND l.legacy_session_id=h.session_id`, [cursor,end]);
      cursor = db.get(`SELECT MIN(rowid) AS id FROM ${table} WHERE rowid>?`, [end]).id;
      progress?.(table);
    }
  }
  if (trigger) db.run(trigger.sql);
}

// Some installations kept the retired collaboration schema after switching
// to session_collaboration_*. Never discard historical data or reinterpret an
// old authorization as consent for a new session.
function retireEmptyLegacyTables(db) {
  const obsolete = [
    "task_summary_authorizations", "collaboration_channels", "collaboration_deliveries",
    "collaboration_artifacts", "collaboration_events", "collaboration_messages",
    "collaboration_session_participants", "collaboration_participants",
    "collaboration_request_confirmations", "collaboration_requests", "collaboration_contexts"
  ].filter(table => hasTable(db, table));
  for (const table of obsolete) {
    if (db.get(`SELECT 1 FROM ${table} LIMIT 1`)) reject("LEGACY_DATA", table);
  }
  if (db.get(`SELECT 1 FROM pragma_foreign_key_list('agent_operations')
      WHERE [from]='delivery_id' AND [table]='collaboration_deliveries'`)) {
    if (db.get("SELECT 1 FROM agent_operations WHERE delivery_id IS NOT NULL LIMIT 1"))
      reject("LEGACY_DATA", "agent_operations.delivery_id");
    // The old queue has a different column order and an FK to the retired
    // delivery table. Copy by name, preserving rowids and inbound references.
    // Restore triggers only after copying so no queued work is replayed.
    const objects = db.all(`SELECT sql FROM sqlite_schema WHERE tbl_name='agent_operations'
      AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid`);
    db.run(`ALTER TABLE agent_operations RENAME TO v48_agent_operations;
      CREATE TABLE agent_operations (
        operation_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('user','collaboration')), priority INTEGER NOT NULL,
        text TEXT NOT NULL, source_json TEXT NOT NULL DEFAULT '{}',
        local_visibility TEXT NOT NULL DEFAULT 'normal' CHECK (local_visibility IN ('normal','status_only')),
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
        delivery_id TEXT, channel_delivery_id TEXT, target_turn_id TEXT, last_error TEXT,
        created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
        execution_evidence_json TEXT,
        FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE,
        FOREIGN KEY (channel_delivery_id) REFERENCES session_collaboration_deliveries(delivery_id) ON DELETE CASCADE,
        UNIQUE (delivery_id), UNIQUE (channel_delivery_id)
      )`);
    copyTable(db, "agent_operations", "agent_operations");
    for (const { sql } of objects) db.run(sql);
  }
  for (const table of obsolete) db.run(`DROP TABLE ${table}`);
}

function migrateOptionalTables(db) {
  for (const table of ["observation_turn_executions", "observation_turn_summaries", "benchmark_experiments", "isolation_runs"]) {
    if (!db.get("SELECT 1 FROM pragma_table_info(?) WHERE name='task_id'", [table])) continue;
    requireMapped(db, table, "task_id");
    db.run(`UPDATE ${table} AS r SET task_id=${mapped("task_id")} WHERE task_id IS NOT NULL`);
    db.run(`ALTER TABLE ${table} RENAME COLUMN task_id TO worker_session_id`);
    if (table === "observation_turn_summaries") {
      db.run(`DROP INDEX IF EXISTS idx_observation_summary_task;
        CREATE INDEX IF NOT EXISTS idx_observation_summary_worker ON observation_turn_summaries(worker_session_id,ended_at)`);
    }
  }
}

// Only recurse through known application envelopes. Signed receipts, Provider
// payloads, file contents, transcripts, user text and idempotency keys are opaque.
const containers = new Set(("actor arguments assignment assignments authorization binding child childDelivery children context " +
  "creation delivery details dispatch input items operation origin parent payload plan progress request reservation " +
  "resourceContext result scope session source steps target targets wait waits").split(" "));

function deliveryPin(pin, workers) {
  if (!pin || !Object.hasOwn(pin, "boundTaskId")) return pin;
  const { boundTaskId, ...result } = pin;
  if (boundTaskId != null) {
    const owner = workers.get(boundTaskId);
    if (!owner) reject("DELIVERY_ARTIFACT_OWNER", pin.artifactId);
    if (result.boundSessionId == null || result.boundSessionId === owner.id)
      result.boundSessionId = owner.legacy ?? owner.id;
  }
  return result;
}

function convertBody(value, workers, table, agentOperation = false) {
  if (Array.isArray(value)) return value.map(item => convertBody(item, workers, table));
  if (!value || typeof value !== "object") return value;
  const converted = Object.create(null);
  for (const [name, field] of Object.entries(value)) {
    let key = name, item = field;
    if (agentOperation && name === "taskId") key = "operationId";
    else if (name === "work" && table === "coordination_effect_queue"
      && ["AgentWorkStarted","AgentWorkCompleted","AgentWorkFailed"].includes(value.type))
      item = convertBody(field, workers, table, true);
    else if (name === "taskId" && value.type === "scheduled_session_task") key = "automationId";
    else if (/^(?:task|[a-z]\w*Task)Ids?$/.test(name) && !["agentTaskId","scheduledTaskId"].includes(name)) {
      key = name.replace(/^taskId/, "workerSessionId").replace(/TaskId/, "WorkerSessionId");
      const translate = id => {
        if (id == null) return null;
        const route = workers.get(id);
        if (!route) reject("JSON_REFERENCE", table + "." + name);
        return route.id;
      };
      item = Array.isArray(field) ? field.map(translate) : translate(field);
    } else if (name === "agentTaskId") key = "agentOperationId";
    else if (name === "scheduledTaskId") key = "automationId";
    else if (name === "type" && field === "TaskChanged") item = "WorkerSessionChanged";
    else if (name === "artifacts" && Array.isArray(field) && (table === "child_session_delivery_operations" ||
      table === "session_completion_intents" || table === "session_completion_operations"))
      item = field.map(pin => deliveryPin(pin, workers));
    else if (containers.has(name)) item = convertBody(item, workers, table);
    if (Object.hasOwn(converted,key) && JSON.stringify(converted[key]) !== JSON.stringify(item))
      reject("JSON_CONFLICT", table + "." + key);
    converted[key] = item;
  }
  return converted;
}

// Only these host-generated approval keys embed the old child ID. Never
// split on ':' (both IDs and the caller's opaque request key can contain it).
// Dispatch and completion operation IDs remain the immutable approval keys.
function migrateDeliveryApprovals(db) {
  const rows = db.all(`SELECT d.operation_id,d.approval_operation_id AS approval,
      w.old_id,w.id,d.parent_worker_session_id AS parent,
      json_extract(d.actor_json,'$.type') AS actor,json_extract(d.progress_json,'$.purpose') AS purpose
    FROM child_session_delivery_operations d JOIN temp.v49_workers w ON w.id=d.child_worker_session_id
    WHERE w.id<>w.old_id AND (d.approval_operation_id GLOB 'child-deliver:*'
        OR d.approval_operation_id GLOB 'native-reclamation:*' OR json_extract(d.actor_json,'$.type')='shadow_session')
      AND NOT EXISTS(SELECT 1 FROM session_completion_operations c WHERE c.operation_id=d.approval_operation_id)
      AND NOT EXISTS(SELECT 1 FROM session_coordination_dispatches s WHERE s.dispatch_id=d.approval_operation_id)`);
  for (const { operation_id, approval, old_id, id, parent, actor, purpose } of rows) {
    let next;
    if (purpose === "deliver_only" && approval.startsWith("child-deliver:")) {
      const scope = actor === "child_session" ? id : parent;
      const prefix = `child-deliver:${scope}:${old_id}:`;
      if (!approval.startsWith(prefix) || !["child_session","parent_session"].includes(actor))
        reject("DELIVERY_SCOPE", operation_id);
      next = `child-deliver:${scope}:${id}:` + approval.slice(prefix.length);
    } else if (actor === "shadow_session" && approval.endsWith(":" + old_id)) {
      next = approval.slice(0, -old_id.length) + id;
    } else {
      const prefix = "native-reclamation:" + old_id;
      if (approval === prefix || approval.startsWith(prefix + ":after:"))
        next = "native-reclamation:" + id + approval.slice(prefix.length);
    }
    if (next) db.run("UPDATE child_session_delivery_operations SET approval_operation_id=? WHERE operation_id=?",
      [next, operation_id]);
  }
}

function migrateLiveState(db, workers) {
  migrateDeliveryApprovals(db);
  requireMapped(db, "coordination_waits", "subject", "r.condition='child_reclaimed'");
  requireMapped(db, "session_context_references", "target_id", "r.target_type='task'");
  requireMapped(db, "memory_preference_terms", "owner_id", "r.owner_type='task'");
  // The retired offline publisher stored a second copy of the exact request
  // digest. Keep it and the original version, including for revoked grants.
  const receipt = db.get(`SELECT r.session_id FROM artifact_ownership_operations r
    LEFT JOIN temp.v49_workers w ON w.old_id=json_extract(r.receipt_json,'$.legacy_task_id')
    WHERE r.session_id GLOB 'artifact-publish:*' AND json_type(r.receipt_json,'$.legacy_task_id') IS NOT NULL
      AND (w.id IS NULL OR w.id IS NOT json_extract(r.receipt_json,'$.logical_session_id')
        OR w.project IS NOT json_extract(r.receipt_json,'$.project_id')
        OR (json_type(r.receipt_json,'$.worker_session_id') IS NOT NULL
          AND w.id IS NOT json_extract(r.receipt_json,'$.worker_session_id'))) LIMIT 1`);
  if (receipt) reject("ARTIFACT_RECEIPT", receipt.session_id);
  db.run(`UPDATE artifact_ownership_operations SET receipt_json=json_remove(json_set(receipt_json,
      '$.worker_session_id',json_extract(receipt_json,'$.logical_session_id')),'$.legacy_task_id')
    WHERE session_id GLOB 'artifact-publish:*' AND json_type(receipt_json,'$.legacy_task_id') IS NOT NULL`);
  db.run(`UPDATE coordination_waits AS r SET subject=${mapped("subject")} WHERE condition='child_reclaimed';
    UPDATE session_context_references AS r SET target_type='workerSession',
      target_id=${mapped("target_id")},target_key=${mapped("target_id")} WHERE target_type='task';
    UPDATE memory_preference_terms AS r SET owner_type='workerSession',owner_id=${mapped("owner_id")}
      WHERE owner_type='task';
    UPDATE state_change_log AS r SET
      entity_type=CASE WHEN ${mapped("entity_id")} IS NULL THEN 'protocol' ELSE 'workerSession' END,
      entity_id=COALESCE(${mapped("entity_id")},'') WHERE entity_type='task'`);
  for (const [table, columns, filter = "1"] of [
    ["logical_sessions", ["creation_intent_json"]],
    ["session_deletion_operations", ["input_json","result_json"]],
    ["session_fork_operations", ["input_json","result_json"]],
    ["session_erasure_jobs", ["targets_json"]],
    ["session_coordination_dispatches", ["request_json","runtime_json"]],
    ["coordination_requests", ["dispatch_json","source_json","context_json"]],
    ["coordination_shadow_sessions", ["scope_json"]],
    ["coordination_shadow_reclamation", ["recovery_json"]],
    ["coordination_progress_assignments", ["state_json"]],
    ["coordination_progress_batches", ["snapshot_json","milestones_json"]],
    ["child_session_delivery_operations", ["snapshot_json","progress_json","actor_json"]],
    ["session_completion_intents", ["metadata_json"], "json_type(metadata_json,'$.childDelivery')='object'"],
    ["session_completion_operations", ["details_json"], "json_type(details_json,'$.childDelivery')='object'"],
    ["child_reclaim_batches", ["receipt_json"]],
    ["execution_checklist_plans", ["body_json"]],
    ["execution_checklist_operations", ["request_json","receipt_json"]],
    ["execution_checklist_runtime", ["body_json"]],
    ["execution_checklist_waits", ["body_json"]],
    ["verification_budgets", ["pause_targets_json"]],
    ["project_session_startup_operations", ["worktree_base_context_json","allocation_json"]],
    ["workspace_creation_requests", ["request_json","result_json"]],
    ["worktree_integration_jobs", ["details_json"]],
    ["agent_operations", ["source_json"], "status IN ('queued','running')"],
    ["message_deliveries", ["source_json"], "status IN ('queued','running')"],
    ["coordination_effect_queue", ["payload_json"]],
    ["host_effect_outbox", ["payload_json"], "status<>'published'"]
  ]) {
    for (const column of columns) {
      let after = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const rows = db.all(`SELECT rowid AS id,${column} AS body FROM ${table}
          WHERE rowid>? AND (${filter}) AND (${column} LIKE '%taskId%' OR ${column} LIKE '%TaskChanged%')
          ORDER BY rowid LIMIT 64`, [after]);
        if (!rows.length) break;
        for (const { id, body } of rows) {
          const value = JSON.parse(body);
          const next = JSON.stringify(convertBody(value, workers, table));
          if (next !== JSON.stringify(value)) db.run(`UPDATE ${table} SET ${column}=? WHERE rowid=?`, [next,id]);
          after = id;
        }
      }
    }
  }
}

export function apply(db, progress) {
  if (!db.inTransaction || db.get("PRAGMA foreign_keys").foreign_keys)
    reject("UNSAFE_TRANSACTION", "v49");
  const workers = resolveOwners(db);
  validateOwnership(db);
  progress?.("logical_sessions");

  // RENAME COLUMN updates queue indexes, foreign keys and triggers in place.
  // No mailbox sequence, operation key or pending message is reallocated.
  db.run(`PRAGMA legacy_alter_table=OFF;
    ALTER TABLE agent_operations RENAME COLUMN task_id TO operation_id;
    ALTER TABLE agent_operation_claims RENAME COLUMN task_id TO operation_id;
    ALTER TABLE pending_user_messages RENAME COLUMN task_id TO operation_id;`);
  migrateOptionalTables(db);
  // During table replacement inbound foreign keys must continue to name the
  // destination. Renaming them to the temporary source would strand children.
  db.run("PRAGMA legacy_alter_table=ON");
  retireEmptyLegacyTables(db);
  db.run(`DROP VIEW task_presentation;
    DROP TRIGGER IF EXISTS artifact_pin_released;
    DROP TRIGGER IF EXISTS session_items_owner_required;
    DROP TRIGGER IF EXISTS session_events_owner_required;
    DROP TABLE IF EXISTS legacy_session_resolution;
    DROP TABLE IF EXISTS session_ownership_migration;
    DROP TABLE IF EXISTS session_ownership_state;
    DROP TABLE IF EXISTS schema_migration_history;
    ALTER TABLE logical_sessions RENAME TO v48_logical_sessions`);
  for (const [input, destination] of transfers) {
    if (input === destination) db.run(`ALTER TABLE ${input} RENAME TO v48_${input}`);
  }
  db.run(tables);
  insertSessions(db);
  for (const transfer of transfers) {
    copyTable(db, ...transfer);
    progress?.(transfer[1]);
  }
  db.run(`DROP TABLE task_start_sessions;
    DROP TABLE task_start_title_inputs;
    DROP TABLE tasks;
    DROP TABLE v48_logical_sessions;`);
  migrateLiveState(db, workers);
  claimTimeline(db, progress);
  db.run("DROP TABLE temp.v49_workers; DROP TABLE temp.v49_routes");
  installObjects(db);
}

export function install(db) {
  db.run(tables);
  installObjects(db);
}

export function verify(db) {
  const stale = db.get(`SELECT name FROM sqlite_schema WHERE name IN
      ('tasks','task_presentation','legacy_session_resolution','session_ownership_migration','session_ownership_state',
       'schema_migration_history','scheduled_session_tasks','child_task_delivery_operations','project_task_association_audit','quarantined_task_memories')
      OR name GLOB 'task_*' OR name GLOB 'v48_*' LIMIT 1`);
  if (stale) reject("OBSOLETE_OBJECT", stale.name);
  const column = db.get(`SELECT s.name AS tbl,c.name FROM sqlite_schema s JOIN pragma_table_info(s.name) c
    WHERE s.type='table' AND (c.name='task_id' OR c.name GLOB '*_task_id'
      OR (s.name='logical_sessions' AND c.name='resource_id')) LIMIT 1`);
  if (column) reject("OBSOLETE_COLUMN", column.tbl + "." + column.name);
  const obsoleteParent = db.get(`SELECT s.name,f.[table] AS parent FROM sqlite_schema s,pragma_foreign_key_list(s.name) f
    WHERE s.type='table' AND (f.[table] IN ('tasks','scheduled_session_tasks','child_task_delivery_operations',
      'project_task_association_audit','quarantined_task_memories','legacy_session_resolution')
      OR f.[table] GLOB 'task_*' OR f.[table] GLOB 'v48_*') LIMIT 1`);
  if (obsoleteParent) reject("OBSOLETE_REFERENCE", obsoleteParent.name + " -> " + obsoleteParent.parent);
  const dangling = db.get(`SELECT name FROM sqlite_schema WHERE type IN ('trigger','view','index')
    AND (sql GLOB '*task_*' OR sql GLOB '* tasks *' OR sql GLOB '*v48_*') LIMIT 1`);
  if (dangling) reject("OBSOLETE_REFERENCE", dangling.name);
  const violation = db.get("PRAGMA foreign_key_check");
  if (violation) reject("FOREIGN_KEY", violation.table + " -> " + violation.parent);
  if (db.get(`SELECT 1 FROM execution_checklists c LEFT JOIN execution_checklist_plans p
    ON p.plan_id=c.current_plan_id AND p.worker_session_id=c.worker_session_id
      AND p.owner_session_id=c.session_id WHERE p.plan_id IS NULL LIMIT 1`))
    reject("CHECKLIST_OWNER", "execution_checklists");
  return true;
}

function installObjects(db) {
  db.run(objects);
  for (const event of ["INSERT","UPDATE"]) {
    const insert = event === "INSERT";
    const columns = insert ? "INSERT" : "UPDATE OF session_kind,project_id,agent_id";
    const changed = insert ? "" : "AND (OLD.session_kind IS NOT NEW.session_kind OR OLD.project_id IS NOT NEW.project_id OR OLD.agent_id IS NOT NEW.agent_id)";
    db.run(`CREATE TRIGGER sessions_worker_association_${event.toLowerCase()}_guard BEFORE ${columns} ON sessions
      WHEN NEW.session_kind='worker' ${changed} AND NOT EXISTS(
        SELECT 1 FROM logical_sessions l JOIN projects p ON p.id=l.project_id
        WHERE (l.legacy_session_id=NEW.id OR (l.legacy_session_id IS NULL AND l.logical_session_id=NEW.id))
          AND l.session_kind='worker' AND l.project_id=NEW.project_id AND l.role_id IS NEW.agent_id
          AND l.deleted_at IS NULL AND l.deletion_status IS NULL AND p.status='active')
      BEGIN SELECT RAISE(ABORT,'WORKER_SESSION_ASSOCIATION_REQUIRED'); END;`);
  }
  for (const event of ["INSERT","UPDATE","DELETE"]) {
    const row = event === "DELETE" ? "OLD" : "NEW", update = event === "UPDATE";
    const id = row + ".logical_session_id";
    const worker = `${row}.session_kind='worker' AND NOT EXISTS(
      SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=${id})
      AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=${id})`;
    const suffix = event.toLowerCase();
    const workerEvent = update ? `UPDATE OF legacy_session_id,project_id,title,session_kind,parent_logical_session_id,
      priority,lifecycle_state,role_id,ownership_revision,auto_title_enabled,coordination_enabled,pinned,archived,
      deleted_at,execution_status,acceptance_assessment_json,current_snapshot_id,revision,user_summary_json,
      canceled_at,cancel_reason,deletion_status,deletion_error,deletion_worktree_removed_at,completion_operation_id,
      completion_source_type,cancellation_operation_id,hierarchy_revision,creation_state,creation_error_code,
      processing_source,processing_job_id,auto_reclaim_on_completion` : event;
    db.run(`CREATE TRIGGER state_sync_workers_${suffix} AFTER ${workerEvent} ON logical_sessions
      WHEN ${worker} BEGIN
        ${invalidate(id, event === "DELETE" ? "delete" : "upsert")}
        DELETE FROM state_change_log WHERE revision<(SELECT revision-10000 FROM state_sync_clock WHERE singleton=1);
      END`);
    db.run(`CREATE TRIGGER state_sync_session_automations_${suffix} AFTER ${event} ON session_automations
      ${update ? `WHEN OLD.logical_session_id IS NOT NEW.logical_session_id OR OLD.environment IS NOT NEW.environment
        OR OLD.status IS NOT NEW.status OR OLD.next_run_at IS NOT NEW.next_run_at OR OLD.expires_at IS NOT NEW.expires_at` : ""}
      BEGIN
        UPDATE sessions SET archive_dependency_version=archive_dependency_version+1
          WHERE id=(SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=${id});
        ${invalidate(`(SELECT logical_session_id FROM logical_sessions l WHERE logical_session_id=${id}
          AND session_kind='worker' AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=l.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=l.logical_session_id))`)}
      END`);
    for (const [table, key, fields, extra = "", includeParent = false] of [
      ["logical_sessions","parent_logical_session_id",["creation_state","creation_error_code","deletion_status","lifecycle_state"]],
      ["session_coordination_dispatches","parent_worker_session_id",["target_worker_session_id","status","error_code","error_message"],
        `AND json_extract(${row}.request_json,'$.action')='create' AND (${row}.target_worker_session_id IS NULL${update ? " OR OLD.target_worker_session_id IS NULL" : ""})`],
      ["child_session_delivery_operations","child_worker_session_id",["phase","state","error_code","error_message"],"",true],
      ["coordination_progress_assignments","worker_session_id",["worker_session_id","state_json"],"",true],
      ["coordination_shadow_reclamation","worker_session_id",["phase","last_error"],"",true]
    ]) {
      const ref = row + "." + key;
      const changed = fields.map(column => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
      db.run(`CREATE TRIGGER outline_${table}_${event} AFTER ${event} ON ${table}
        WHEN ${ref} IS NOT NULL ${update ? "AND (" + changed + ")" : ""} ${extra}
        BEGIN
          ${invalidate(ref)}
          ${includeParent ? invalidate(`(SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id=${ref}
            AND (lifecycle_state='done' OR deletion_status='deleted'))`) : ""}
          DELETE FROM state_change_log WHERE revision<(SELECT revision-10000 FROM state_sync_clock WHERE singleton=1);
        END`);
    }
  }
}

function invalidate(id, operation = "upsert") {
  return `UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1 AND ${id} IS NOT NULL;
    INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT revision,'workerSession',${id},'${operation}',strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM state_sync_clock WHERE singleton=1 AND ${id} IS NOT NULL;`;
}

// Canonical definitions for replaced tables only. Keep the rest of the store
// in place, including large item/event, search, artifact version and log tables.
const tables = `
CREATE TABLE logical_sessions (
  logical_session_id TEXT PRIMARY KEY NOT NULL,
  legacy_session_id TEXT UNIQUE,
  project_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  session_kind TEXT NOT NULL DEFAULT 'legacy',
  parent_logical_session_id TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  lifecycle_state TEXT NOT NULL DEFAULT 'in_progress',
  role_id TEXT,
  ownership_revision INTEGER NOT NULL DEFAULT 1,
  auto_title_enabled INTEGER NOT NULL DEFAULT 1,
  coordination_enabled INTEGER NOT NULL DEFAULT 0,
  active_thread_id TEXT,
  active_workspace_id TEXT,
  repository_id TEXT,
  routing_version INTEGER NOT NULL DEFAULT 1,
  transition_state TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  execution_status TEXT NOT NULL DEFAULT 'idle',
  acceptance_assessment_json TEXT NOT NULL DEFAULT '{}',
  current_snapshot_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  user_summary_json TEXT,
  created_by_session_id TEXT,
  source_worker_session_id TEXT,
  collaboration_relation TEXT,
  idempotency_key TEXT,
  creation_reference_fingerprint TEXT,
  creation_intent_json TEXT,
  creation_intent_fingerprint TEXT,
  canceled_at TEXT,
  cancel_reason TEXT,
  deletion_status TEXT,
  deletion_error TEXT,
  deletion_worktree_removed_at TEXT,
  completion_operation_id TEXT,
  completion_source_type TEXT,
  cancellation_operation_id TEXT,
  hierarchy_revision INTEGER NOT NULL DEFAULT 1,
  creation_state TEXT NOT NULL DEFAULT 'ready',
  creation_error_code TEXT,
  processing_source TEXT CHECK(processing_source IN ('child_reclamation','worktree_management')),
  processing_job_id TEXT,
  auto_reclaim_on_completion INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (repository_id) REFERENCES git_repositories(repository_id) ON DELETE SET NULL,
  FOREIGN KEY (active_workspace_id) REFERENCES git_worktrees(worktree_id) ON DELETE SET NULL
);
CREATE TABLE session_cleanup_items(
  actor_id TEXT NOT NULL, request_id TEXT NOT NULL, project_id TEXT NOT NULL,
  worker_session_id TEXT NOT NULL, logical_id TEXT NOT NULL, stamp TEXT NOT NULL,
  reason TEXT, operation_id TEXT, completed_at TEXT,
  PRIMARY KEY(actor_id,request_id,worker_session_id)
) WITHOUT ROWID;
CREATE TABLE "artifact_audit_events" (
        audit_id TEXT PRIMARY KEY,
        artifact_id TEXT,
        project_id TEXT,
        action TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        session_id TEXT,
        worker_session_id TEXT,
        from_version INTEGER,
        to_version INTEGER,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE SET NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
CREATE TABLE "artifact_references" (
        reference_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        project_id TEXT,
        session_id TEXT,
        relation TEXT NOT NULL CHECK (relation IN (
          'implementation_spec', 'security_requirement', 'test_plan', 'research_evidence',
          'handoff', 'acceptance_evidence'
        )),
        required INTEGER NOT NULL DEFAULT 0,
        version_policy TEXT NOT NULL CHECK (version_policy IN ('fixed', 'latest_approved')),
        pinned_version INTEGER NOT NULL,
        pending_version INTEGER,
        authorized_by_actor_id TEXT NOT NULL,
        authorized_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by_actor_id TEXT,
        revocation_reason TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id, pinned_version)
          REFERENCES artifact_versions(artifact_id, version) ON DELETE RESTRICT
      );
CREATE TABLE artifact_storage_directories (
        entity_kind TEXT NOT NULL CHECK (entity_kind IN ('project', 'session', 'artifact')),
        entity_id TEXT NOT NULL,
        directory_key TEXT NOT NULL,
        directory_name TEXT NOT NULL,
        PRIMARY KEY(entity_kind, entity_id),
        UNIQUE(entity_kind, directory_key)
      );
CREATE TABLE artifact_usage_events (
        usage_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        worker_session_id TEXT,
        operation TEXT NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        byte_length INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (artifact_id, version)
          REFERENCES artifact_versions(artifact_id, version) ON DELETE RESTRICT
      );
CREATE TABLE artifact_worker_create_operations (
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, idempotency_key),
        UNIQUE (artifact_id),
        UNIQUE (reference_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        FOREIGN KEY (reference_id) REFERENCES artifact_references(reference_id) ON DELETE CASCADE
      );
CREATE TABLE artifact_worker_publish_operations (
        actor_scope_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        operation_status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_scope_id, idempotency_key),
        UNIQUE (artifact_id, version),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id, version) REFERENCES artifact_versions(artifact_id, version) ON DELETE RESTRICT,
        FOREIGN KEY (reference_id) REFERENCES artifact_references(reference_id) ON DELETE RESTRICT
      );
CREATE TABLE "artifacts" (
        artifact_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        visibility TEXT NOT NULL CHECK (visibility IN (
          'project_private', 'session_private', 'repository_tracked'
        )),
        scope TEXT NOT NULL DEFAULT 'project',
        kind TEXT NOT NULL DEFAULT 'other',
        category_path TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        bound_session_id TEXT,
        repository_locator TEXT,
        current_version INTEGER NOT NULL DEFAULT 0,
        approved_version INTEGER,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'revoked')),
        source_session_id TEXT,
        source_event_id TEXT,
        created_by_actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resource_version INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        CHECK (scope IN ('project','session'))
      );
CREATE TABLE child_artifact_cleanup_files (
        storage_key TEXT PRIMARY KEY, worker_session_id TEXT NOT NULL, bytes INTEGER NOT NULL, last_error TEXT
      );
CREATE TABLE child_artifact_lifecycle (
        artifact_id TEXT PRIMARY KEY REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        origin_worker_session_id TEXT NOT NULL, source_class TEXT NOT NULL DEFAULT 'worker', retired_worker_session_id TEXT, relocated INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE child_reclaim_batches(
      parent_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id), request_key TEXT NOT NULL, receipt_json TEXT NOT NULL,
      PRIMARY KEY(parent_id,request_key));
CREATE TABLE child_reclaim_setting_changes(
      worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id), request_key TEXT NOT NULL, session_id TEXT NOT NULL,
      enabled INTEGER NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY(worker_session_id, request_key));
CREATE TABLE child_reclamation_receipts (
    worker_session_id TEXT PRIMARY KEY, parent_worker_session_id TEXT NOT NULL, dispatch_id TEXT UNIQUE, native_user_id TEXT,
    session_id TEXT, operation_id TEXT, phase TEXT NOT NULL DEFAULT 'delivery',
    error_message TEXT, completed_at TEXT
  );
CREATE TABLE child_session_delivery_operations (
    operation_id TEXT PRIMARY KEY, child_worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id),
    parent_worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id), project_id TEXT NOT NULL,
    approval_operation_id TEXT NOT NULL UNIQUE, snapshot_json TEXT NOT NULL,
    actor_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', phase TEXT NOT NULL DEFAULT 'code',
    revision INTEGER NOT NULL DEFAULT 1, progress_json TEXT NOT NULL DEFAULT '{}',
    error_code TEXT, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
CREATE TABLE collaboration_sessions (
        id TEXT PRIMARY KEY,
        requester_session_id TEXT,
        requester_project_id TEXT,
        requester_worker_session_id TEXT,
        mode TEXT NOT NULL,
        request_json TEXT NOT NULL DEFAULT '{}',
        candidate_entry_type TEXT,
        candidate_entry_id TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
CREATE TABLE coordination_progress_assignments (
    batch_id TEXT NOT NULL REFERENCES coordination_progress_batches(batch_id) ON DELETE CASCADE, assignment_id TEXT NOT NULL,
    dispatch_id TEXT, worker_session_id TEXT, summary TEXT NOT NULL DEFAULT '', report_message_id TEXT,
    created_at TEXT NOT NULL, state_json TEXT, PRIMARY KEY(batch_id,assignment_id));
CREATE TABLE coordination_progress_batches (
    batch_id TEXT PRIMARY KEY, parent_worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE, source_session_id TEXT NOT NULL,
    source_turn_id TEXT NOT NULL, created_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    focus TEXT NOT NULL DEFAULT '', decision TEXT NOT NULL DEFAULT '', snapshot_json TEXT, milestones_json TEXT NOT NULL DEFAULT '[]',
    UNIQUE(source_session_id,source_turn_id));
CREATE TABLE coordination_requests (
    request_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL, parent_worker_session_id TEXT NOT NULL,
    message_id TEXT NOT NULL, delivery_id TEXT, operation_id TEXT, shadow_session_id TEXT UNIQUE,
    attempt INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'accepted', phase TEXT NOT NULL DEFAULT 'reading',
    message_json TEXT, source_json TEXT, config_json TEXT, context_json TEXT, context_cursor TEXT,
    related_request_id TEXT, relation TEXT, dependency_id TEXT, response_item_id TEXT,
    dispatch_json TEXT, error_code TEXT, error_message TEXT, cleanup_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(main_session_id,message_id));
CREATE TABLE coordination_shadow_reclamation (
    worker_session_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL,
    shadow_session_id TEXT NOT NULL, report_id TEXT NOT NULL,
    phase TEXT NOT NULL, recovery_json TEXT NOT NULL,
    last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
CREATE TABLE coordination_shadow_sessions (
    main_session_id TEXT PRIMARY KEY, parent_worker_session_id TEXT NOT NULL,
    shadow_session_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending',
    scope_json TEXT NOT NULL, requirement_revision INTEGER NOT NULL DEFAULT 0,
    processed_revision INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
CREATE TABLE execution_checklist_continuations (
    worker_session_id TEXT NOT NULL REFERENCES execution_checklists(worker_session_id) ON DELETE CASCADE,
    binding_id TEXT NOT NULL, turn_id TEXT NOT NULL, operation_id TEXT,
    PRIMARY KEY(worker_session_id, binding_id, turn_id)
  );
CREATE TABLE execution_checklist_operations (
    worker_session_id TEXT NOT NULL REFERENCES execution_checklists(worker_session_id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL, request_json TEXT NOT NULL, receipt_json TEXT NOT NULL,
    PRIMARY KEY(worker_session_id, operation_id)
  );
CREATE TABLE execution_checklist_plans (
    plan_id TEXT PRIMARY KEY, worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
    owner_session_id TEXT NOT NULL,instruction_id TEXT NOT NULL,body_json TEXT NOT NULL,updated_at TEXT NOT NULL
  );
CREATE TABLE execution_checklists (
    worker_session_id TEXT PRIMARY KEY REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, current_plan_id TEXT NOT NULL, updated_at TEXT NOT NULL
  );
CREATE TABLE execution_spaces (
        execution_space_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        session_id TEXT,
        logical_session_id TEXT,
        workspace_id TEXT NOT NULL,
        strategy TEXT NOT NULL CHECK (strategy IN ('gitWorktree','managedSandbox','readOnlyDirect','externalConnector')),
        status TEXT NOT NULL CHECK (status IN (
          'pending','preparing','binding','ready','running','awaitingReview','publishing','published',
          'releasing','released','prepareFailed','executionFailed','publishConflict','publishFailed','cleanupFailed'
        )),
        root_path TEXT,
        source_workspace_path TEXT,
        base_workspace_revision TEXT,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        receipt_json TEXT,
        error_code TEXT,
        error_message TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        prepared_at TEXT,
        ready_at TEXT,
        released_at TEXT, reserved_session_id TEXT,
        UNIQUE (worker_session_id, idempotency_key),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL,
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE SET NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE RESTRICT
      );
CREATE TABLE hub_intent_cache (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        worker_session_id TEXT,
        project_id TEXT,
        agent_id TEXT,
        intent_hash TEXT NOT NULL,
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        worker_session_id TEXT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        structured_json TEXT NOT NULL DEFAULT '{}',
        tags_json TEXT NOT NULL DEFAULT '[]',
        primary_topic TEXT,
        secondary_topics_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        applies_to_json TEXT NOT NULL DEFAULT '[]',
        delivery_mode TEXT NOT NULL DEFAULT 'on_demand',
        base_confidence REAL NOT NULL DEFAULT 0.5,
        confidence REAL NOT NULL DEFAULT 0.5,
        recency_score REAL NOT NULL DEFAULT 0,
        usage_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT,
        source_type TEXT NOT NULL DEFAULT 'user',
        source_session_id TEXT,
        source_event_sequence INTEGER,
        source_event_seqs_json TEXT,
        promotion_status TEXT NOT NULL DEFAULT 'active',
        promoted_skill_id TEXT,
        access_policy TEXT NOT NULL DEFAULT '{}',
        trust_level TEXT NOT NULL DEFAULT 'untrusted',
        expires_at TEXT,
        replaces_memory_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, snapshot_revision INTEGER, auto_applied INTEGER NOT NULL DEFAULT 0, applied_at TEXT, revoked_at TEXT,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
      );
CREATE TABLE project_code_receipts (
      receipt_id TEXT PRIMARY KEY,
      receipt_type TEXT NOT NULL CHECK (receipt_type IN ('RepositorySourceSnapshotReceipt', 'SearchReceipt', 'ToolsetValidationReceipt')),
      logical_session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      worker_session_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      worktree_id TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      receipt_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
    );
CREATE TABLE project_session_startup_bindings (
        provider_binding_id TEXT PRIMARY KEY,
        startup_operation_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        logical_session_id TEXT NOT NULL,
        repository_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        canonical_worktree_path TEXT NOT NULL,
        head_kind TEXT NOT NULL CHECK (head_kind IN ('branch', 'detached')),
        branch TEXT,
        detached_commit_oid TEXT,
        base_ref TEXT,
        source_commit_oid TEXT NOT NULL,
        source_tree_oid TEXT NOT NULL,
        repository_inventory_version TEXT NOT NULL,
        workspace_resource_version INTEGER NOT NULL,
        binding_generation INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('binding', 'ready', 'retired', 'failed')),
        provider_id TEXT NOT NULL,
        provider_resource_id TEXT,
        provider_cwd_proof TEXT,
        tool_contract_hash TEXT,
        instruction_sources_hash TEXT,
        activation_proof_json TEXT,
        provider_context_hash TEXT NOT NULL,
        resource_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        ready_at TEXT,
        retired_at TEXT,
        failure_code TEXT,
        UNIQUE (logical_session_id, binding_generation),
        CHECK ((head_kind='branch' AND branch IS NOT NULL AND detached_commit_oid IS NULL)
          OR (head_kind='detached' AND branch IS NULL AND detached_commit_oid IS NOT NULL)),
        FOREIGN KEY (startup_operation_id) REFERENCES project_session_startup_operations(startup_operation_id) ON DELETE RESTRICT,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
        FOREIGN KEY (repository_id) REFERENCES git_repositories(repository_id) ON DELETE RESTRICT,
        FOREIGN KEY (worktree_id) REFERENCES git_worktrees(worktree_id) ON DELETE RESTRICT
      );
CREATE TABLE project_session_startup_operations (
        startup_operation_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        assignee_agent_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        repository_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'application',
        requested_title TEXT,
        requested_model TEXT,
        requested_reasoning_level TEXT,
        requested_service_tier TEXT,
        initial_prompt TEXT,
        replacing_session_id TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'allocated', 'worktree_prepared', 'session_bound', 'provider_bound', 'ready',
          'compensating', 'failed_compensated', 'failed_manual_cleanup'
        )),
        logical_session_id TEXT,
        legacy_session_id TEXT,
        worktree_id TEXT,
        provider_binding_id TEXT,
        binding_generation INTEGER,
        allocation_json TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        resource_version INTEGER NOT NULL DEFAULT 1,
        error_code TEXT,
        error_stage TEXT,
        error_message_redacted TEXT,
        error_retryable INTEGER,
        correlation_id TEXT NOT NULL,
        compensation_state TEXT,
        compensation_result_json TEXT,
        initial_turn_state TEXT NOT NULL DEFAULT 'pending' CHECK (initial_turn_state IN ('pending','accepted','failed')),
        dispatch_initial_turn INTEGER NOT NULL DEFAULT 1 CHECK (dispatch_initial_turn IN (0,1)),
        initial_turn_error_code TEXT,
        allocated_at TEXT NOT NULL,
        worktree_prepared_at TEXT,
        session_bound_at TEXT,
        provider_bound_at TEXT,
        ready_at TEXT,
        failed_at TEXT,
        updated_at TEXT NOT NULL, worktree_base_context_json TEXT, reserved_session_id TEXT,
        UNIQUE (worker_session_id, idempotency_key),
        CHECK ((state='ready' AND ready_at IS NOT NULL) OR (state<>'ready' AND ready_at IS NULL)),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
        FOREIGN KEY (assignee_agent_id) REFERENCES agents(agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (repository_id) REFERENCES git_repositories(repository_id) ON DELETE RESTRICT,
        FOREIGN KEY (worktree_id) REFERENCES git_worktrees(worktree_id) ON DELETE RESTRICT,
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (legacy_session_id) REFERENCES sessions(id) ON DELETE RESTRICT
      );
CREATE TABLE project_session_association_audit (
        audit_id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        received_value TEXT,
        status TEXT NOT NULL CHECK (status IN ('migrated', 'unresolved')),
        reason TEXT NOT NULL,
        migrated_value TEXT,
        first_audited_at TEXT NOT NULL,
        last_audited_at TEXT NOT NULL
      );
CREATE TABLE quarantined_session_memories (
        memory_id TEXT PRIMARY KEY,
        owner_id TEXT,
        source_session_id TEXT,
        reason TEXT NOT NULL,
        record_json TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
      );
CREATE TABLE repository_integration_items (
        run_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        branch_name TEXT,
        source_head_oid TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        status TEXT NOT NULL,
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        merged_main_head TEXT,
        error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, worktree_id),
        FOREIGN KEY (run_id) REFERENCES repository_integration_runs(id) ON DELETE CASCADE
      );
CREATE TABLE repository_integration_runs (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        main_head_before TEXT NOT NULL,
        main_head_after TEXT,
        integration_worktree_id TEXT,
        integration_worktree_path TEXT,
        integration_branch TEXT,
        conflict_worker_session_id TEXT,
        conflict_session_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
CREATE TABLE scheduled_session_events (
        event_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        run_id TEXT,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        actor_type TEXT,
        actor_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        environment TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (automation_id) REFERENCES session_automations(automation_id) ON DELETE CASCADE,
        FOREIGN KEY (run_id) REFERENCES scheduled_session_runs(run_id) ON DELETE SET NULL,
        UNIQUE (automation_id, sequence)
      );
CREATE TABLE scheduled_session_runs (
        run_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        run_key TEXT NOT NULL UNIQUE,
        scheduled_for TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('missed', 'claimed', 'retry_wait', 'queued', 'running', 'completed', 'failed', 'cancelled', 'skipped')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        agent_operation_id TEXT,
        target_turn_id TEXT,
        binding_id TEXT,
        provider_session_id TEXT,
        routing_version INTEGER,
        exit_status_json TEXT,
        condition_result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        claimed_at TEXT,
        queued_at TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, stages_json TEXT NOT NULL DEFAULT '[]', action_results_json TEXT NOT NULL DEFAULT '[]', deadline_at TEXT,
        FOREIGN KEY (automation_id) REFERENCES session_automations(automation_id) ON DELETE CASCADE
      );
CREATE TABLE "session_automations" (
        automation_id TEXT PRIMARY KEY, logical_session_id TEXT NOT NULL, message_json TEXT NOT NULL,
        schedule_type TEXT NOT NULL CHECK (schedule_type IN ('once', 'interval', 'condition', 'process')),
        run_at TEXT, next_run_at TEXT, interval_seconds INTEGER, timezone TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'completed', 'expired', 'error')),
        missed_policy TEXT NOT NULL DEFAULT 'coalesce_once' CHECK (missed_policy IN ('coalesce_once', 'skip')),
        condition_spec_json TEXT, condition_state_json TEXT, process_spec_json TEXT, process_state_json TEXT,
        project_id TEXT, environment TEXT NOT NULL,
        pending_scheduled_for TEXT, lease_owner TEXT, lease_expires_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 5, last_run_id TEXT, last_run_status TEXT,
        last_error_code TEXT, last_error_message TEXT, last_run_at TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        paused_at TEXT, cancelled_at TEXT, completed_at TEXT, name TEXT, trigger_spec_json TEXT,
        condition_specs_json TEXT NOT NULL DEFAULT '[]', actions_json TEXT NOT NULL DEFAULT '[]',
        policy_spec_json TEXT NOT NULL DEFAULT '{}', risk_json TEXT NOT NULL DEFAULT '{}',
        max_concurrent_runs INTEGER NOT NULL DEFAULT 1, timeout_seconds INTEGER NOT NULL DEFAULT 3600,
        backpressure_limit INTEGER NOT NULL DEFAULT 100, expires_at TEXT, source_type TEXT CHECK(source_type IN ('user','session')), source_id TEXT CHECK ((source_type IS NULL AND source_id IS NULL) OR (source_type IS NOT NULL AND source_id IS NOT NULL AND length(source_id)>0)),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
      );
CREATE TABLE session_association_repair_audit (
        audit_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        anomaly_code TEXT NOT NULL,
        previous_project_id TEXT,
        previous_worker_session_id TEXT,
        repaired_project_id TEXT NOT NULL,
        repaired_worker_session_id TEXT NOT NULL,
        source_operation_id TEXT NOT NULL,
        repaired_by TEXT NOT NULL,
        reason TEXT NOT NULL,
        repaired_at TEXT NOT NULL
      );
CREATE TABLE session_erasure_jobs(session_id TEXT PRIMARY KEY,logical_id TEXT UNIQUE,worker_session_id TEXT,targets_json TEXT NOT NULL);
CREATE TABLE session_fork_operations (
        request_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_binding_id TEXT NOT NULL,
        source_item_id TEXT NOT NULL,
        target_session_id TEXT UNIQUE,
        state TEXT NOT NULL,
        input_json TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL
      );
CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        agent TEXT NOT NULL,
        provider TEXT NOT NULL,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        cwd TEXT,
        status TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        accent TEXT NOT NULL DEFAULT 'cyan',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        sort_order REAL,
        active_choice_json TEXT,
        raw_json TEXT NOT NULL DEFAULT '{}'
      , project_id TEXT, session_kind TEXT NOT NULL DEFAULT 'legacy', agent_id TEXT, archive_dependency_version INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, title_revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE session_cancellation_operations (
        operation_id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        actor_session_id TEXT,
        authority_type TEXT NOT NULL,
        authority_id TEXT,
        reason TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        resource_version_before INTEGER NOT NULL,
        resource_version_after INTEGER NOT NULL,
        canceled_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
      );
CREATE TABLE session_completion_authorizations (
        operation_id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        nonce TEXT NOT NULL UNIQUE,
        validated_at TEXT NOT NULL,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
      );
CREATE TABLE session_completion_intents (
        receipt_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        worker_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK (source_type IN (
          'direct_macos_ui_action', 'direct_session_user_instruction', 'direct_user_ui_action'
        )),
        logical_session_id TEXT,
        user_message_event_id TEXT,
        user_message_sequence INTEGER,
        turn_id TEXT,
        interaction_id TEXT,
        ui_surface TEXT,
        request_id TEXT NOT NULL,
        nonce TEXT NOT NULL UNIQUE,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_operation_id TEXT UNIQUE,
        consumed_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
      );
CREATE TABLE session_completion_operations (
        operation_id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN ('succeeded', 'rejected')),
        source_type TEXT NOT NULL,
        logical_session_id TEXT,
        user_message_event_id TEXT,
        user_message_sequence INTEGER,
        turn_id TEXT,
        ui_receipt_id TEXT,
        ui_interaction_id TEXT,
        call_surface TEXT NOT NULL,
        request_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        nonce TEXT,
        error_code TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
      );
CREATE TABLE session_coordination_dispatches (
    dispatch_id TEXT PRIMARY KEY, source_session_id TEXT NOT NULL, parent_worker_session_id TEXT NOT NULL,
    source_role_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_json TEXT NOT NULL,
    runtime_json TEXT NOT NULL, mode_at_admission INTEGER NOT NULL,
    target_worker_session_id TEXT, mailbox_message_id TEXT, operation_id TEXT,
    status TEXT NOT NULL DEFAULT 'accepted', error_code TEXT, error_message TEXT,
    report_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, executor_session_id TEXT, report_generation INTEGER NOT NULL DEFAULT 0, progress_batch_id TEXT, source_turn_id TEXT,
    UNIQUE(source_session_id,idempotency_key)
  );
CREATE TABLE session_creation_origins (
        worker_session_id TEXT PRIMARY KEY,
        origin_type TEXT NOT NULL
          CHECK (origin_type IN ('direct_user', 'session', 'system', 'legacy_unattributed')),
        creator_session_id TEXT,
        creation_context_worker_session_id TEXT,
        creation_context_message_id TEXT,
        operation_id TEXT,
        created_at TEXT NOT NULL,
        CHECK ((origin_type = 'session' AND creator_session_id IS NOT NULL)
          OR (origin_type <> 'session' AND creator_session_id IS NULL)),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
      );
CREATE TABLE session_deletion_operations (
        operation_id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed')),
        stage TEXT NOT NULL,
        input_json TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        retryable INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (worker_session_id, idempotency_key),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
      );
CREATE TABLE session_delivery_worktrees (
      worker_session_id TEXT PRIMARY KEY REFERENCES logical_sessions(logical_session_id), repository_id TEXT NOT NULL,
      worktree_id TEXT NOT NULL UNIQUE, startup_operation_id TEXT NOT NULL,
      binding_revision INTEGER NOT NULL DEFAULT 1, base_worktree_id TEXT,
      base_commit_oid TEXT, base_tree_oid TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
CREATE TABLE session_dependencies (
        worker_session_id TEXT NOT NULL,
        target_worker_session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        PRIMARY KEY (worker_session_id, target_worker_session_id),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (target_worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
      );
CREATE TABLE session_file_references (
        reference_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        worker_session_id TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        display_name TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN (
          'implementation_spec', 'security_requirement', 'test_plan', 'research_evidence',
          'handoff', 'acceptance_evidence'
        )),
        required INTEGER NOT NULL DEFAULT 0,
        byte_length INTEGER NOT NULL,
        modified_at TEXT NOT NULL,
        authorized_by_actor_id TEXT NOT NULL,
        authorized_by_session_id TEXT NOT NULL,
        authorized_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        UNIQUE (worker_session_id, canonical_path)
      );
CREATE TABLE session_integration_acceptances (
      receipt_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES session_integration_snapshots(snapshot_id),
      worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id), assessment_hash TEXT NOT NULL,
      evidence_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
CREATE TABLE session_integration_snapshots (
      snapshot_id TEXT PRIMARY KEY, worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id),
      worktree_id TEXT NOT NULL, parent_head_oid TEXT NOT NULL,
      hierarchy_revision INTEGER NOT NULL, binding_revision INTEGER NOT NULL,
      scope_hash TEXT NOT NULL, payload_json TEXT NOT NULL, content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE "session_snapshots" (
        id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1),
        title TEXT NOT NULL,
        acceptance_assessment_json TEXT NOT NULL DEFAULT '{}',
        completion_evidence_json TEXT NOT NULL DEFAULT '[]',
        execution_summary TEXT NOT NULL DEFAULT '',
        source_message_id TEXT,
        created_by_session_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(worker_session_id, version),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
      );
CREATE TABLE session_status_repair_audit (
        repair_id TEXT PRIMARY KEY,
        worker_session_id TEXT NOT NULL,
        source_worker_session_id TEXT NOT NULL,
        anomaly_code TEXT NOT NULL,
        previous_status TEXT NOT NULL,
        restored_status TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        repaired_at TEXT NOT NULL,
        resource_version_before INTEGER NOT NULL,
        resource_version_after INTEGER NOT NULL,
        UNIQUE (worker_session_id, source_worker_session_id, anomaly_code),
        FOREIGN KEY (worker_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
      );
CREATE TABLE session_summary_jobs (
    worker_session_id TEXT PRIMARY KEY REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'dirty',
    basis_hash TEXT,
    basis_json TEXT,
    operation_id TEXT,
    error_code TEXT,
    requested_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
CREATE TABLE session_summary_versions (
    worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    basis_hash TEXT NOT NULL,
    input_hash TEXT,
    content_hash TEXT NOT NULL,
    content_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(worker_session_id, generation)
  );
CREATE TABLE session_title_migration_audit(
    worker_session_id TEXT PRIMARY KEY, session_id TEXT, former_worker_title TEXT NOT NULL,
    former_session_title TEXT, chosen_title TEXT, reason TEXT NOT NULL);
CREATE TABLE verification_budget_charges (
    instruction_id TEXT NOT NULL REFERENCES verification_budgets(instruction_id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, operation_id TEXT, executor_session_id TEXT, executor_worker_session_id TEXT,
    PRIMARY KEY(instruction_id,execution_id)
  );
CREATE TABLE verification_budgets (
    instruction_id TEXT PRIMARY KEY, worker_session_id TEXT NOT NULL REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, limit_count INTEGER NOT NULL CHECK(limit_count > 0),
    stopped INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  , enabled INTEGER NOT NULL DEFAULT 0, policy_source TEXT NOT NULL DEFAULT 'legacy_auto', revision INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, pause_generation INTEGER NOT NULL DEFAULT 0, pause_targets_json TEXT NOT NULL DEFAULT '[]', resume_ids_json TEXT NOT NULL DEFAULT '[]', resume_requested INTEGER NOT NULL DEFAULT 0);
CREATE TABLE workspace_creation_requests (
        operation_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        source_role_id TEXT,
        source_session_id TEXT NOT NULL,
        logical_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        worker_session_id TEXT,
        repository_id TEXT NOT NULL,
        target_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
        failure_stage TEXT,
        request_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (logical_session_id, idempotency_key)
      );
CREATE TABLE worktree_cleanup_claims(
    repository_id TEXT NOT NULL,worktree_id TEXT NOT NULL,operation_id TEXT NOT NULL UNIQUE REFERENCES child_session_delivery_operations(operation_id) ON DELETE CASCADE,
    PRIMARY KEY(repository_id,worktree_id));
`;

const objects = `
CREATE INDEX idx_session_cleanup_pending ON session_cleanup_items(actor_id,request_id)
  WHERE operation_id IS NULL AND reason IS NULL;
CREATE UNIQUE INDEX idx_session_cleanup_operation ON session_cleanup_items(operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX idx_session_cleanup_completed ON session_cleanup_items(completed_at)
  WHERE completed_at IS NOT NULL;
CREATE TRIGGER session_cleanup_receipt_state AFTER UPDATE OF state ON session_deletion_operations
  WHEN NEW.state<>OLD.state AND (NEW.state IN ('succeeded','failed') OR OLD.state='failed')
    AND json_extract(NEW.input_json,'$.quickCleanup')=1
  BEGIN
    UPDATE session_cleanup_items SET completed_at=CASE WHEN NEW.state IN ('succeeded','failed')
      THEN NEW.updated_at ELSE NULL END WHERE operation_id=NEW.operation_id;
  END;
CREATE UNIQUE INDEX idx_logical_project_discussion ON logical_sessions(project_id)
  WHERE session_kind='projectChat' AND deleted_at IS NULL;
CREATE TRIGGER session_parent_active_insert BEFORE INSERT ON logical_sessions
  WHEN NEW.parent_logical_session_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=NEW.parent_logical_session_id
      AND p.project_id=NEW.project_id AND p.session_kind='worker'
      AND p.archived=0 AND p.deleted_at IS NULL AND p.deletion_status IS NULL
      AND p.lifecycle_state IN ('todo','in_progress')
      AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=p.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=p.logical_session_id))
  BEGIN SELECT RAISE(ABORT,'SESSION_PARENT_UNAVAILABLE'); END;
CREATE TRIGGER worker_project_insert BEFORE INSERT ON logical_sessions
  WHEN NEW.session_kind='worker' AND NOT EXISTS(SELECT 1 FROM projects WHERE id=NEW.project_id AND status='active')
  BEGIN SELECT RAISE(ABORT,'SESSION_PROJECT_REQUIRED'); END;
CREATE TRIGGER session_attach_projection AFTER INSERT ON sessions
  WHEN NEW.session_kind='worker'
  BEGIN
    UPDATE logical_sessions SET legacy_session_id=NEW.id
      WHERE logical_session_id=NEW.id AND session_kind='worker' AND legacy_session_id IS NULL;
  END;
-- Existing public aliases were copied before these triggers were installed.
-- Newly allocated workers use the one reserved identity on both sides.
CREATE TRIGGER worker_projection_insert BEFORE INSERT ON logical_sessions
  WHEN NEW.session_kind='worker' AND NEW.legacy_session_id IS NOT NULL
    AND NEW.legacy_session_id IS NOT NEW.logical_session_id
  BEGIN SELECT RAISE(ABORT,'WORKER_SESSION_PROJECTION_IMMUTABLE'); END;
CREATE TRIGGER worker_projection_key BEFORE UPDATE OF id ON sessions
  WHEN OLD.session_kind='worker' AND NEW.id IS NOT OLD.id
  BEGIN SELECT RAISE(ABORT,'WORKER_SESSION_PROJECTION_IMMUTABLE'); END;
CREATE TRIGGER worker_projection_identity BEFORE UPDATE OF legacy_session_id ON logical_sessions
  WHEN OLD.session_kind='worker' AND OLD.legacy_session_id IS NOT NEW.legacy_session_id
    AND NOT (
      (OLD.legacy_session_id IS NULL AND NEW.legacy_session_id IS OLD.logical_session_id
        AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL
        AND OLD.deletion_status IS NULL AND NEW.deletion_status IS NULL)
      OR (NEW.legacy_session_id IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.active_thread_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=OLD.legacy_session_id AND s.deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM provider_thread_bindings b
          WHERE b.logical_session_id=OLD.logical_session_id AND b.state='active'))
    )
  BEGIN SELECT RAISE(ABORT,'WORKER_SESSION_PROJECTION_IMMUTABLE'); END;
CREATE TRIGGER session_owner_association BEFORE UPDATE OF session_kind,project_id ON sessions
  WHEN (OLD.session_kind IS NOT NEW.session_kind OR OLD.project_id IS NOT NEW.project_id)
    AND EXISTS(SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=NEW.id AND l.deleted_at IS NULL
      AND (l.session_kind IS NOT NEW.session_kind OR l.project_id IS NOT NEW.project_id))
  BEGIN SELECT RAISE(ABORT,'SESSION_OWNER_CHANGED'); END;
CREATE TRIGGER worker_hierarchy_retire_guard BEFORE UPDATE OF deletion_status ON logical_sessions
  WHEN NEW.deletion_status='deleted' AND OLD.session_kind='worker' AND (
    (OLD.parent_logical_session_id IS NOT NULL AND (
      COALESCE(OLD.deletion_status,'')<>'deleting'
      OR EXISTS(SELECT 1 FROM sessions s WHERE s.id=OLD.legacy_session_id AND s.deleted_at IS NULL)
      OR EXISTS(SELECT 1 FROM session_delivery_worktrees d WHERE d.worker_session_id=OLD.logical_session_id)))
    OR EXISTS(SELECT 1 FROM logical_sessions c WHERE c.parent_logical_session_id=OLD.logical_session_id
      AND c.deletion_status IS NOT 'deleted' AND c.deleted_at IS NULL
      AND (c.creation_state<>'failed' OR c.legacy_session_id IS NOT NULL
        OR EXISTS(SELECT 1 FROM session_delivery_worktrees d WHERE d.worker_session_id=c.logical_session_id))))
  BEGIN SELECT RAISE(ABORT,'WORKER_SESSION_HIERARCHY_DEPENDENCY'); END;
CREATE TRIGGER session_private_artifact_owner BEFORE DELETE ON logical_sessions
  WHEN EXISTS(SELECT 1 FROM artifacts WHERE bound_session_id IN (OLD.legacy_session_id,OLD.logical_session_id))
  BEGIN SELECT RAISE(ABORT,'SESSION_ARTIFACT_DEPENDENCY'); END;
CREATE INDEX artifact_live_reference ON artifact_references(artifact_id) WHERE revoked_at IS NULL;
CREATE INDEX child_artifact_cleanup_worker ON child_artifact_cleanup_files(worker_session_id);
CREATE INDEX child_artifact_retired ON child_artifact_lifecycle(retired_worker_session_id,artifact_id);
CREATE INDEX child_artifact_session ON artifacts(bound_session_id,artifact_id);
CREATE INDEX child_delivery_active ON child_session_delivery_operations(child_worker_session_id,state);
CREATE INDEX child_delivery_latest ON child_session_delivery_operations(child_worker_session_id,created_at DESC);
CREATE INDEX child_delivery_parent ON child_session_delivery_operations(parent_worker_session_id,created_at);
CREATE INDEX child_delivery_recoverable ON child_session_delivery_operations(state)
    WHERE state IN ('queued','running','waiting');
CREATE UNIQUE INDEX child_delivery_single_active ON child_session_delivery_operations(child_worker_session_id)
    WHERE state IN ('queued','running','waiting');
CREATE INDEX coordination_request_main ON coordination_requests(main_session_id,created_at);
CREATE INDEX coordination_request_pending ON coordination_requests(status,created_at);
CREATE INDEX coordination_request_running_owner ON coordination_requests(main_session_id) WHERE status='running';
CREATE INDEX coordination_shadow_parent ON coordination_shadow_sessions(parent_worker_session_id);
CREATE INDEX execution_plans_instruction ON execution_checklist_plans(worker_session_id,instruction_id,updated_at);
CREATE INDEX execution_plans_owner ON execution_checklist_plans(owner_session_id,updated_at);
CREATE INDEX idx_artifact_audit_page
  ON artifact_audit_events(artifact_id, created_at DESC, audit_id DESC);
CREATE INDEX idx_artifact_audit_project
      ON artifact_audit_events(project_id, created_at DESC);
CREATE INDEX idx_artifact_references_project_session
      ON artifact_references(project_id, session_id, revoked_at);
CREATE INDEX idx_artifact_references_session_page
      ON artifact_references(session_id,revoked_at,artifact_id);
CREATE INDEX idx_artifact_references_session
      ON artifact_references(session_id, revoked_at, required, relation);
CREATE INDEX idx_artifact_worker_create_scope
      ON artifact_worker_create_operations(project_id, worker_session_id, created_at DESC);
CREATE INDEX idx_artifact_worker_publish_scope
      ON artifact_worker_publish_operations(project_id, worker_session_id, artifact_id, created_at DESC);
CREATE INDEX idx_artifacts_global_page ON artifacts(updated_at DESC, artifact_id);
CREATE INDEX idx_artifacts_project
      ON artifacts(project_id, status, updated_at DESC);
CREATE INDEX idx_artifacts_project_page
      ON artifacts(project_id, updated_at DESC, artifact_id);
CREATE INDEX idx_artifacts_project_taxonomy
      ON artifacts(project_id, scope, kind, category_path, status, updated_at DESC);
CREATE INDEX idx_artifacts_source_page ON artifacts(source_session_id, updated_at DESC, artifact_id);
CREATE INDEX idx_entity_association_audit_status
      ON project_session_association_audit(status, entity_type, entity_id);
CREATE INDEX idx_execution_checklists_session ON execution_checklists(session_id);
CREATE UNIQUE INDEX idx_execution_spaces_active_worker
      ON execution_spaces(worker_session_id)
      WHERE status NOT IN ('released','prepareFailed','executionFailed','cleanupFailed');
CREATE INDEX idx_execution_spaces_session
      ON execution_spaces(session_id, updated_at DESC);
CREATE INDEX idx_hub_intent_cache_hash
        ON hub_intent_cache(agent_id, intent_hash);
CREATE INDEX idx_logical_session_parent ON logical_sessions(parent_logical_session_id);
CREATE INDEX idx_memories_kind ON memories(kind);
CREATE INDEX idx_memories_owner ON memories(owner_type, owner_id);
CREATE INDEX idx_memories_owner_updated_page
        ON memories(owner_type, owner_id, updated_at DESC, id DESC);
CREATE UNIQUE INDEX idx_memories_source_event
    ON memories(owner_type, owner_id, source_session_id, source_event_sequence)
    WHERE source_session_id IS NOT NULL AND source_event_sequence IS NOT NULL;
CREATE INDEX idx_memories_updated_page ON memories(updated_at DESC, id DESC);
CREATE INDEX idx_project_code_receipts_session
    ON project_code_receipts(logical_session_id, created_at DESC);
CREATE INDEX idx_project_code_receipts_snapshot
    ON project_code_receipts(repository_id, worktree_id, source_fingerprint, receipt_type);
CREATE UNIQUE INDEX idx_project_session_startup_active_worker
      ON project_session_startup_operations(worker_session_id)
      WHERE state IN ('allocated', 'worktree_prepared', 'session_bound', 'provider_bound', 'compensating');
CREATE UNIQUE INDEX idx_project_session_startup_current_generation
      ON project_session_startup_bindings(logical_session_id)
      WHERE status IN ('binding', 'ready');
CREATE UNIQUE INDEX idx_project_session_startup_ready_worker
      ON project_session_startup_operations(worker_session_id)
      WHERE state='ready';
CREATE INDEX idx_project_session_startup_recovery
      ON project_session_startup_operations(state, lease_expires_at, updated_at);
CREATE INDEX idx_ready_execution_space
      ON execution_spaces(logical_session_id, updated_at DESC) WHERE status='ready';
CREATE INDEX idx_ready_session_startup
      ON project_session_startup_operations(logical_session_id, updated_at DESC) WHERE state='ready';
CREATE INDEX idx_repository_integration_items_status
      ON repository_integration_items(run_id, status, ordinal);
CREATE INDEX idx_repository_integration_runs_recent
      ON repository_integration_runs(created_at DESC, id DESC);
CREATE INDEX idx_repository_integration_runs_scope
      ON repository_integration_runs(repository_id, project_id, created_at DESC);
CREATE INDEX idx_scheduled_session_events_automation
      ON scheduled_session_events(automation_id, sequence ASC);
CREATE INDEX idx_scheduled_session_runs_status_deadline
    ON scheduled_session_runs(status, deadline_at);
CREATE INDEX idx_scheduled_session_runs_automation
      ON scheduled_session_runs(automation_id, created_at DESC);
CREATE INDEX idx_session_automations_due
      ON session_automations(environment, status, next_run_at, lease_expires_at);
CREATE INDEX idx_session_automations_environment_created
    ON session_automations(environment, created_at DESC, automation_id ASC);
CREATE INDEX idx_session_automations_environment_session_created
    ON session_automations(environment, logical_session_id, created_at DESC, automation_id ASC);
CREATE INDEX idx_session_automations_expiration
      ON session_automations(environment, status, expires_at);
CREATE INDEX idx_session_automations_session
      ON session_automations(logical_session_id, created_at DESC);
CREATE INDEX idx_session_association_repair_audit_session
      ON session_association_repair_audit(session_id, repaired_at DESC);
CREATE INDEX idx_session_erasure_worker ON session_erasure_jobs(worker_session_id);
CREATE INDEX idx_session_hierarchy_page
      ON logical_sessions(project_id,parent_logical_session_id,logical_session_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_session_project_page
      ON logical_sessions(project_id,logical_session_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_sessions_archived_order ON sessions(archived, pinned DESC, sort_order ASC);
CREATE UNIQUE INDEX idx_sessions_project_chat
        ON sessions(project_id)
        WHERE session_kind = 'projectChat'
          AND project_id IS NOT NULL
          AND deleted_at IS NULL;
CREATE INDEX idx_sessions_updated_at ON sessions(updated_at DESC);
CREATE UNIQUE INDEX idx_session_cancellation_idempotency
      ON session_cancellation_operations(source_type, idempotency_key);
CREATE INDEX idx_session_cancellation_worker
      ON session_cancellation_operations(worker_session_id, created_at DESC);
CREATE UNIQUE INDEX idx_session_completion_idempotency
      ON session_completion_operations(source_type, idempotency_key);
CREATE UNIQUE INDEX idx_session_completion_intent_request ON session_completion_intents(source_type,request_id);
CREATE INDEX idx_session_completion_worker
      ON session_completion_operations(worker_session_id, created_at DESC);
CREATE UNIQUE INDEX idx_session_deletion_active_worker
      ON session_deletion_operations(worker_session_id)
      WHERE state IN ('queued','running');
CREATE INDEX idx_session_deletion_recovery
      ON session_deletion_operations(state, updated_at);
CREATE INDEX idx_session_file_references_worker
      ON session_file_references(worker_session_id, required, relation, authorized_at);
CREATE INDEX idx_session_integration_acceptances_worker ON session_integration_acceptances(worker_session_id);
CREATE UNIQUE INDEX idx_session_snapshots_hash
      ON session_snapshots(worker_session_id, content_hash);
CREATE INDEX idx_session_status_repair_worker
      ON session_status_repair_audit(worker_session_id, repaired_at DESC);
CREATE INDEX idx_workers_browse_page
      ON logical_sessions(
        CASE WHEN lifecycle_state = 'done' THEN 1 ELSE 0 END,
        updated_at DESC,
        logical_session_id DESC
      )
      WHERE session_kind='worker' AND COALESCE(deletion_status, '') <> 'deleted';
CREATE INDEX idx_workers_hierarchy ON logical_sessions(project_id, parent_logical_session_id, archived, lifecycle_state, updated_at, logical_session_id);
CREATE INDEX idx_workers_lifecycle_state ON logical_sessions(lifecycle_state);
CREATE INDEX idx_workers_project_browse_page
      ON logical_sessions(
        project_id,
        CASE WHEN lifecycle_state = 'done' THEN 1 ELSE 0 END,
        updated_at DESC,
        logical_session_id DESC
      )
      WHERE session_kind='worker' AND COALESCE(deletion_status, '') <> 'deleted';
CREATE UNIQUE INDEX idx_workers_session_idempotency
      ON logical_sessions(created_by_session_id, idempotency_key)
      WHERE created_by_session_id IS NOT NULL AND idempotency_key IS NOT NULL;
CREATE INDEX idx_workspace_creation_requests_context
      ON workspace_creation_requests(project_id, source_session_id, created_at DESC);
CREATE INDEX progress_dispatch ON coordination_progress_assignments(dispatch_id);
CREATE INDEX progress_dispatch_batch ON session_coordination_dispatches(progress_batch_id);
CREATE INDEX progress_parent ON coordination_progress_batches(parent_worker_session_id,created_at);
CREATE INDEX progress_session_activity ON coordination_progress_assignments(
    worker_session_id,MAX(created_at,COALESCE(json_extract(state_json,'$.verificationAt'),'')) DESC,created_at DESC)
    WHERE state_json IS NOT NULL;
CREATE INDEX progress_session_latest ON coordination_progress_assignments(worker_session_id,created_at DESC) WHERE state_json IS NOT NULL;
CREATE INDEX reclamation_parent_dispatch ON child_reclamation_receipts(parent_worker_session_id,dispatch_id,completed_at);
CREATE INDEX session_sync_project_sessions ON sessions(project_id, id) WHERE deleted_at IS NULL;
CREATE INDEX session_coordination_creation_source ON session_coordination_dispatches(parent_worker_session_id,target_worker_session_id,created_at,dispatch_id)
    WHERE json_extract(request_json,'$.action')='create';
CREATE INDEX session_coordination_operation ON session_coordination_dispatches(operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX session_coordination_parent ON session_coordination_dispatches(parent_worker_session_id,created_at);
CREATE INDEX session_coordination_pending ON session_coordination_dispatches(status,report_message_id);
CREATE INDEX session_summary_jobs_pending
    ON session_summary_jobs(status, requested_at, worker_session_id);
CREATE INDEX verification_budget_paused ON verification_budgets(session_id,instruction_id) WHERE enabled=1 AND pause_reason='budget';
CREATE INDEX verification_budget_worker ON verification_budgets(worker_session_id,created_at);
CREATE INDEX verification_charge_operation ON verification_budget_charges(operation_id,created_at);
CREATE TRIGGER artifact_document_revoked AFTER UPDATE OF status ON artifacts
      WHEN NEW.status='revoked' AND OLD.status!='revoked' BEGIN

  INSERT OR IGNORE INTO child_artifact_sweep(artifact_id)
    SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_worker_session_id IS NOT NULL AND artifact_id IN (
      WITH RECURSIVE downstream(id) AS (SELECT OLD.artifact_id UNION
        SELECT p.artifact_id FROM artifact_consumer_pins p JOIN downstream d ON p.source_id=d.id WHERE p.kind='document')
      SELECT id FROM downstream);
      END;
CREATE TRIGGER artifact_pin_released AFTER DELETE ON artifact_consumer_pins BEGIN

  INSERT OR IGNORE INTO child_artifact_sweep(artifact_id)
    SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_worker_session_id IS NOT NULL AND artifact_id IN (
      WITH RECURSIVE downstream(id) AS (SELECT OLD.artifact_id UNION
        SELECT p.artifact_id FROM artifact_consumer_pins p JOIN downstream d ON p.source_id=d.id WHERE p.kind='document')
      SELECT id FROM downstream);
      END;
CREATE TRIGGER artifact_reference_released AFTER UPDATE OF revoked_at ON artifact_references
      WHEN NEW.revoked_at IS NOT NULL BEGIN

  INSERT OR IGNORE INTO child_artifact_sweep(artifact_id)
    SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_worker_session_id IS NOT NULL AND artifact_id IN (
      WITH RECURSIVE downstream(id) AS (SELECT OLD.artifact_id UNION
        SELECT p.artifact_id FROM artifact_consumer_pins p JOIN downstream d ON p.source_id=d.id WHERE p.kind='document')
      SELECT id FROM downstream);
      END;
CREATE TRIGGER cleanup_claim_release AFTER UPDATE OF state ON child_session_delivery_operations
    WHEN NEW.state IN ('completed','superseded','blocked') BEGIN
      DELETE FROM worktree_cleanup_claims WHERE operation_id=NEW.operation_id;
    END;
CREATE TRIGGER coordination_child_reclaimed AFTER UPDATE OF completed_at ON child_reclamation_receipts
    WHEN OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL BEGIN
      DELETE FROM coordination_waits WHERE condition='child_reclaimed' AND subject=NEW.worker_session_id;
    END;
CREATE TRIGGER coordination_wait_delivery_revision AFTER UPDATE OF state ON child_session_delivery_operations
    WHEN NEW.state <> OLD.state AND NEW.state <> 'waiting' BEGIN
      UPDATE event_outbox SET status='published',published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        payload_json=json_set(payload_json,'$.phase','completed')
        WHERE outbox_id IN(SELECT effect_id FROM coordination_waits WHERE owner=OLD.operation_id);
      DELETE FROM coordination_waits WHERE owner=OLD.operation_id;
    END;
CREATE TRIGGER logical_session_identity_immutable
      BEFORE UPDATE OF logical_session_id ON logical_sessions WHEN OLD.logical_session_id IS NOT NEW.logical_session_id
      BEGIN SELECT RAISE(ABORT,'SESSION_ID_IMMUTABLE'); END;
CREATE TRIGGER logical_session_metadata_projection
    AFTER UPDATE OF title,archived,pinned ON logical_sessions
    WHEN NEW.lifecycle_state IS NOT NULL AND NEW.title IS NOT NULL
    BEGIN UPDATE sessions SET title=CASE WHEN OLD.title IS NOT NEW.title THEN NEW.title ELSE title END,
        archived=CASE WHEN OLD.archived IS NOT NEW.archived THEN NEW.archived ELSE archived END,
        pinned=CASE WHEN OLD.pinned IS NOT NEW.pinned THEN NEW.pinned ELSE pinned END, updated_at=NEW.updated_at
      WHERE id=NEW.legacy_session_id AND ((OLD.title IS NOT NEW.title AND title IS NOT NEW.title)
        OR (OLD.archived IS NOT NEW.archived AND archived IS NOT NEW.archived)
        OR (OLD.pinned IS NOT NEW.pinned AND pinned IS NOT NEW.pinned));
    END;
CREATE TRIGGER logical_session_parent_delete
      BEFORE DELETE ON logical_sessions WHEN EXISTS(SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=OLD.logical_session_id AND child.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;
CREATE TRIGGER logical_session_parent_insert_v2
      BEFORE INSERT ON logical_sessions BEGIN
      SELECT CASE WHEN NEW.parent_logical_session_id=NEW.logical_session_id
        THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NEW.session_kind IS NOT 'worker'
        THEN RAISE(ABORT,'SESSION_PARENT_KIND_INVALID') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=NEW.parent_logical_session_id
        AND p.project_id=NEW.project_id AND p.deleted_at IS NULL AND p.session_kind='worker'
      ) THEN RAISE(ABORT,'SESSION_PARENT_PROJECT_MISMATCH') END;
      SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.parent_logical_session_id UNION
          SELECT p.parent_logical_session_id FROM logical_sessions p JOIN ancestors a ON p.logical_session_id=a.id
        ) SELECT 1 FROM ancestors WHERE id=NEW.logical_session_id
      ) THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=NEW.logical_session_id AND child.deleted_at IS NULL
          AND (child.project_id IS NOT NEW.project_id OR NEW.session_kind IS NOT 'worker')
      ) THEN RAISE(ABORT,'SESSION_CHILD_PROJECT_MISMATCH') END;
      SELECT CASE WHEN NEW.session_kind='projectChat' AND NEW.project_id IS NULL
        THEN RAISE(ABORT,'PROJECT_CHAT_PROJECT_REQUIRED') END;
    END;
CREATE TRIGGER logical_session_parent_retire
      BEFORE UPDATE OF deleted_at ON logical_sessions
      WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS(SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=OLD.logical_session_id AND child.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;
CREATE TRIGGER logical_session_parent_update_v2
      BEFORE UPDATE OF project_id,parent_logical_session_id,session_kind ON logical_sessions
      WHEN OLD.project_id IS NOT NEW.project_id OR OLD.parent_logical_session_id IS NOT NEW.parent_logical_session_id
        OR OLD.session_kind IS NOT NEW.session_kind BEGIN
      SELECT CASE WHEN NEW.parent_logical_session_id=NEW.logical_session_id
        THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NEW.session_kind IS NOT 'worker'
        THEN RAISE(ABORT,'SESSION_PARENT_KIND_INVALID') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=NEW.parent_logical_session_id
        AND p.project_id=NEW.project_id AND p.deleted_at IS NULL AND p.session_kind='worker'
        AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id IN (p.logical_session_id,NEW.logical_session_id))
        AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id IN (p.logical_session_id,NEW.logical_session_id))
      ) THEN RAISE(ABORT,'SESSION_PARENT_PROJECT_MISMATCH') END;
      SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.parent_logical_session_id UNION
          SELECT p.parent_logical_session_id FROM logical_sessions p JOIN ancestors a ON p.logical_session_id=a.id
        ) SELECT 1 FROM ancestors WHERE id=NEW.logical_session_id
      ) THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=NEW.logical_session_id AND child.deleted_at IS NULL
          AND (child.project_id IS NOT NEW.project_id OR NEW.session_kind IS NOT 'worker')
      ) THEN RAISE(ABORT,'SESSION_CHILD_PROJECT_MISMATCH') END;
      SELECT CASE WHEN NEW.session_kind='projectChat' AND NEW.project_id IS NULL
        THEN RAISE(ABORT,'PROJECT_CHAT_PROJECT_REQUIRED') END;
    END;
CREATE TRIGGER memories_session_insert_guard
    BEFORE INSERT ON memories
    WHEN (NEW.owner_type = 'workerSession' AND (NEW.worker_session_id IS NULL OR NEW.worker_session_id IS NOT NEW.owner_id))
      OR (NEW.owner_type <> 'workerSession' AND NEW.worker_session_id IS NOT NULL)
    BEGIN
      SELECT RAISE(ABORT, 'invalid work item memory association');
    END;
CREATE TRIGGER memories_session_update_guard
    BEFORE UPDATE OF owner_type, owner_id, worker_session_id ON memories
    WHEN (NEW.owner_type = 'workerSession' AND (NEW.worker_session_id IS NULL OR NEW.worker_session_id IS NOT NEW.owner_id))
      OR (NEW.owner_type <> 'workerSession' AND NEW.worker_session_id IS NOT NULL)
    BEGIN
      SELECT RAISE(ABORT, 'invalid work item memory association');
    END;
CREATE TRIGGER memory_snapshot_edit AFTER UPDATE OF content,kind,owner_type,owner_id,primary_topic ON memories
    WHEN NEW.content IS NOT OLD.content OR NEW.kind IS NOT OLD.kind OR NEW.owner_type IS NOT OLD.owner_type OR NEW.owner_id IS NOT OLD.owner_id OR NEW.primary_topic IS NOT OLD.primary_topic BEGIN
    INSERT INTO memory_versions(memory_id,revision,delta_json,observed_at)
    VALUES(NEW.id,(SELECT coalesce(max(revision),0)+1 FROM memory_versions WHERE memory_id=NEW.id AND revision>0),
      (SELECT json_group_object(key,value) FROM (SELECT 'content' AS key, NEW.content AS value WHERE NEW.content IS NOT OLD.content UNION ALL SELECT 'kind' AS key, NEW.kind AS value WHERE NEW.kind IS NOT OLD.kind UNION ALL SELECT 'ownerType' AS key, NEW.owner_type AS value WHERE NEW.owner_type IS NOT OLD.owner_type UNION ALL SELECT 'ownerId' AS key, NEW.owner_id AS value WHERE NEW.owner_id IS NOT OLD.owner_id UNION ALL SELECT 'primaryTopic' AS key, NEW.primary_topic AS value WHERE NEW.primary_topic IS NOT OLD.primary_topic)),NEW.updated_at);
    UPDATE memories SET snapshot_revision=(SELECT max(revision) FROM memory_versions WHERE memory_id=NEW.id) WHERE id=NEW.id; END;
CREATE TRIGGER memory_snapshot_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memory_versions(memory_id,revision,delta_json,observed_at)
    VALUES(NEW.id,(SELECT coalesce(max(revision),0)+1 FROM memory_versions WHERE memory_id=NEW.id AND revision>0),
      (SELECT json_group_object(key,value) FROM (SELECT 'content' AS key, NEW.content AS value UNION ALL SELECT 'kind' AS key, NEW.kind AS value UNION ALL SELECT 'ownerType' AS key, NEW.owner_type AS value UNION ALL SELECT 'ownerId' AS key, NEW.owner_id AS value UNION ALL SELECT 'primaryTopic' AS key, NEW.primary_topic AS value)),NEW.updated_at);
    UPDATE memories SET snapshot_revision=(SELECT max(revision) FROM memory_versions WHERE memory_id=NEW.id) WHERE id=NEW.id; END;
CREATE TRIGGER prevent_erased_logical_sessions BEFORE INSERT ON logical_sessions
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.logical_session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_sessions BEFORE INSERT ON sessions
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER project_session_startup_binding_path_immutable
      BEFORE UPDATE OF canonical_worktree_path ON project_session_startup_bindings
      WHEN NEW.canonical_worktree_path IS NOT OLD.canonical_worktree_path
      BEGIN
        SELECT RAISE(ABORT, 'START_BINDING_PATH_IMMUTABLE');
      END;
CREATE TRIGGER project_session_startup_binding_ready_guard
      BEFORE UPDATE OF status ON project_session_startup_bindings
      WHEN NEW.status='ready' AND (
        NEW.provider_resource_id IS NULL OR TRIM(NEW.provider_resource_id)=''
        OR NEW.provider_cwd_proof IS NULL OR TRIM(NEW.provider_cwd_proof)=''
        OR NEW.instruction_sources_hash IS NULL OR TRIM(NEW.instruction_sources_hash)=''
        OR NEW.activation_proof_json IS NULL OR TRIM(NEW.activation_proof_json)=''
      )
      BEGIN SELECT RAISE(ABORT, 'START_PROVIDER_ACTIVATION_PROOF_REQUIRED'); END;
CREATE TRIGGER project_session_startup_operation_ready_guard
      BEFORE UPDATE OF state ON project_session_startup_operations
      WHEN NEW.state='ready' AND NOT EXISTS (
        SELECT 1 FROM project_session_startup_receipts receipt
        WHERE receipt.startup_operation_id=NEW.startup_operation_id
          AND receipt.provider_binding_id=NEW.provider_binding_id
          AND receipt.binding_generation=NEW.binding_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'START_RECEIPT_REQUIRED');
      END;
CREATE TRIGGER quick_message_session_delete_v1 AFTER DELETE ON sessions BEGIN
      DELETE FROM quick_message_revisions_v1 WHERE session_id=old.id;
    END;
CREATE TRIGGER quick_message_session_scope_v1 AFTER UPDATE OF session_kind,deleted_at ON sessions
      WHEN old.session_kind IS NOT new.session_kind OR old.deleted_at IS NOT new.deleted_at BEGIN
      INSERT INTO quick_message_revisions_v1 VALUES(new.id,1)
        ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;
      UPDATE quick_message_build_v1 SET common_revision=common_revision+1
        WHERE EXISTS(SELECT 1 FROM quick_message_stats_v1 WHERE session_id=new.id AND trim(text) IN ('继续','开始开发','给我一个完整方案','检查并运行测试','继续开发','开始实现','总结一下','修复这个问题','提交更改','Continue','Run tests'));
    END;
CREATE TRIGGER reject_work_chat_insert BEFORE INSERT ON sessions
        WHEN trim(NEW.session_kind)='workChat'
        BEGIN SELECT RAISE(ABORT, 'SESSION_KIND_INVALID: workChat'); END;
CREATE TRIGGER reject_work_chat_update BEFORE UPDATE OF session_kind ON sessions
        WHEN trim(NEW.session_kind)='workChat'
        BEGIN SELECT RAISE(ABORT, 'SESSION_KIND_INVALID: workChat'); END;
CREATE TRIGGER resource_idle_logical_sessions_DELETE
        AFTER DELETE ON logical_sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.logical_session_id,OLD.legacy_session_id); END;
CREATE TRIGGER resource_idle_logical_sessions_INSERT
        AFTER INSERT ON logical_sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (NEW.logical_session_id,NEW.legacy_session_id); END;
CREATE TRIGGER resource_idle_logical_sessions_UPDATE
        AFTER UPDATE OF legacy_session_id,active_workspace_id ON logical_sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.logical_session_id,OLD.legacy_session_id,NEW.logical_session_id,NEW.legacy_session_id); END;
CREATE TRIGGER resource_idle_sessions_DELETE
        AFTER DELETE ON sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.id); END;
CREATE TRIGGER resource_idle_sessions_INSERT
        AFTER INSERT ON sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (NEW.id); END;
CREATE TRIGGER resource_idle_sessions_UPDATE
        AFTER UPDATE OF status,raw_json,deleted_at ON sessions BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.id,NEW.id); END;
CREATE TRIGGER session_owner_presentation
      AFTER UPDATE OF title,archived,pinned ON sessions
      WHEN OLD.title IS NOT NEW.title OR OLD.archived IS NOT NEW.archived OR OLD.pinned IS NOT NEW.pinned
      BEGIN UPDATE logical_sessions SET title=NEW.title,archived=NEW.archived,pinned=NEW.pinned,updated_at=NEW.updated_at
        WHERE legacy_session_id=NEW.id AND deleted_at IS NULL AND lifecycle_state IS NOT NULL
          AND (title IS NOT NEW.title OR archived IS NOT NEW.archived OR pinned IS NOT NEW.pinned); END;
CREATE TRIGGER session_retire_guard
      BEFORE UPDATE OF deleted_at ON sessions WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM logical_sessions p JOIN logical_sessions c
        ON c.parent_logical_session_id=p.logical_session_id
        WHERE p.legacy_session_id=OLD.id AND c.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;
CREATE TRIGGER session_sync_summary_delete AFTER DELETE ON sessions
      WHEN (1) AND OLD.project_id IS NOT NULL BEGIN
      INSERT INTO session_sync_summary_changes(project_id,revision,session_id)
      SELECT OLD.project_id,COALESCE(MAX(revision),0)+1,OLD.id FROM session_sync_summary_changes WHERE project_id=OLD.project_id;
      DELETE FROM session_sync_summary_changes WHERE project_id=OLD.project_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_summary_changes WHERE project_id=OLD.project_id);
    END;
CREATE TRIGGER session_sync_summary_move AFTER UPDATE OF project_id ON sessions
      WHEN (OLD.project_id IS NOT NEW.project_id) AND OLD.project_id IS NOT NULL BEGIN
      INSERT INTO session_sync_summary_changes(project_id,revision,session_id)
      SELECT OLD.project_id,COALESCE(MAX(revision),0)+1,OLD.id FROM session_sync_summary_changes WHERE project_id=OLD.project_id;
      DELETE FROM session_sync_summary_changes WHERE project_id=OLD.project_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_summary_changes WHERE project_id=OLD.project_id);
    END;
CREATE TRIGGER session_title_revision AFTER UPDATE OF title ON sessions WHEN NEW.title IS NOT OLD.title
    BEGIN UPDATE sessions SET title_revision=title_revision+1 WHERE id=NEW.id; END;
CREATE TRIGGER sessions_project_chat_association_insert_guard
      BEFORE INSERT ON sessions
      WHEN NEW.session_kind = 'projectChat'
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = ''
          THEN RAISE(ABORT, 'PROJECT_CHAT_ASSOCIATION_INVALID')
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          THEN RAISE(ABORT, 'PROJECT_CHAT_PROJECT_NOT_FOUND')
        END;
      END;
CREATE TRIGGER sessions_project_chat_association_update_guard
      BEFORE UPDATE OF session_kind, project_id ON sessions
      WHEN NEW.session_kind = 'projectChat'
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = ''
          THEN RAISE(ABORT, 'PROJECT_CHAT_ASSOCIATION_INVALID')
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          THEN RAISE(ABORT, 'PROJECT_CHAT_PROJECT_NOT_FOUND')
        END;
      END;
CREATE TRIGGER startup_cleanup_wait_changed AFTER UPDATE OF state ON project_session_startup_operations
    WHEN OLD.state <> NEW.state BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
CREATE TRIGGER startup_cleanup_wait_removed AFTER DELETE ON project_session_startup_operations
    BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
CREATE TRIGGER state_sync_artifact_references_delete
        AFTER DELETE ON artifact_references

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', OLD.artifact_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifact_references_insert
        AFTER INSERT ON artifact_references

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifact_references_update
        AFTER UPDATE ON artifact_references

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifacts_delete
        AFTER DELETE ON artifacts

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', OLD.artifact_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifacts_insert
        AFTER INSERT ON artifacts

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifacts_update
        AFTER UPDATE ON artifacts

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_logical_session_created
      AFTER INSERT ON logical_sessions WHEN NEW.project_id IS NOT NULL
      BEGIN UPDATE sessions SET archive_dependency_version=archive_dependency_version+1 WHERE id=NEW.legacy_session_id; END;
CREATE TRIGGER state_sync_logical_session_owner
      AFTER UPDATE OF parent_logical_session_id,lifecycle_state,ownership_revision,archived ON logical_sessions
      WHEN OLD.parent_logical_session_id IS NOT NEW.parent_logical_session_id
        OR OLD.lifecycle_state IS NOT NEW.lifecycle_state OR OLD.ownership_revision IS NOT NEW.ownership_revision
        OR OLD.archived IS NOT NEW.archived
      BEGIN UPDATE sessions SET archive_dependency_version=archive_dependency_version+1 WHERE id=NEW.legacy_session_id; END;
CREATE TRIGGER state_sync_repository_integration_runs_delete
        AFTER DELETE ON repository_integration_runs

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'integrationRun', OLD.id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_repository_integration_runs_insert
        AFTER INSERT ON repository_integration_runs

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'integrationRun', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_repository_integration_runs_update
        AFTER UPDATE ON repository_integration_runs

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'integrationRun', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_request_shadow_count AFTER UPDATE OF status ON coordination_requests
    WHEN (OLD.status='running') <> (NEW.status='running')
    BEGIN
      UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
      INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT c.revision,'session',l.legacy_session_id,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM state_sync_clock c JOIN logical_sessions l ON l.logical_session_id=NEW.main_session_id
        WHERE c.singleton=1 AND l.legacy_session_id IS NOT NULL;
    END;
CREATE TRIGGER state_sync_sessions_delete
        AFTER DELETE ON sessions

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'session', OLD.id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_sessions_insert
        AFTER INSERT ON sessions

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'session', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_sessions_update
        AFTER UPDATE ON sessions
        WHEN OLD.id IS NOT NEW.id OR OLD.title IS NOT NEW.title OR OLD.agent IS NOT NEW.agent OR OLD.provider IS NOT NEW.provider OR OLD.command IS NOT NEW.command OR OLD.args_json IS NOT NEW.args_json OR OLD.cwd IS NOT NEW.cwd OR OLD.status IS NOT NEW.status OR OLD.progress IS NOT NEW.progress OR OLD.summary IS NOT NEW.summary OR OLD.accent IS NOT NEW.accent OR OLD.created_at IS NOT NEW.created_at OR OLD.updated_at IS NOT NEW.updated_at OR OLD.archived IS NOT NEW.archived OR OLD.pinned IS NOT NEW.pinned OR OLD.sort_order IS NOT NEW.sort_order OR OLD.active_choice_json IS NOT NEW.active_choice_json OR OLD.raw_json IS NOT NEW.raw_json OR OLD.project_id IS NOT NEW.project_id OR OLD.session_kind IS NOT NEW.session_kind OR OLD.agent_id IS NOT NEW.agent_id OR OLD.archive_dependency_version IS NOT NEW.archive_dependency_version OR OLD.deleted_at IS NOT NEW.deleted_at
        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'session', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_verification_pause
    AFTER UPDATE OF enabled,pause_reason ON verification_budgets
    WHEN OLD.enabled IS NOT NEW.enabled OR OLD.pause_reason IS NOT NEW.pause_reason
    BEGIN
      UPDATE sessions SET archive_dependency_version=archive_dependency_version+1
        WHERE deleted_at IS NULL AND (
          id=NEW.session_id OR id IN (SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=NEW.session_id)
          OR id IN (SELECT json_extract(value,'$.sessionId') FROM json_each(NEW.pause_targets_json))
          OR id IN (SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id IN
            (SELECT executor_session_id FROM verification_budget_charges WHERE instruction_id=NEW.instruction_id)));
    END;
CREATE TRIGGER session_cancellation_audit_immutable_delete
      BEFORE DELETE ON session_cancellation_operations
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_CANCELLATION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_cancellation_audit_immutable_update
      BEFORE UPDATE ON session_cancellation_operations
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_CANCELLATION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_completion_audit_immutable_delete
      BEFORE DELETE ON session_completion_operations
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_COMPLETION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_completion_audit_immutable_update
      BEFORE UPDATE ON session_completion_operations
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_COMPLETION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_completion_guard
      BEFORE UPDATE OF lifecycle_state ON logical_sessions
      WHEN NEW.session_kind='worker' AND NEW.lifecycle_state = 'done'
       AND OLD.lifecycle_state <> 'done'
       AND NOT EXISTS (
         SELECT 1 FROM session_completion_authorizations authorization
         WHERE authorization.operation_id = NEW.completion_operation_id
           AND authorization.worker_session_id = NEW.logical_session_id
           AND authorization.project_id = NEW.project_id
       )
      BEGIN
        SELECT RAISE(ABORT, 'WORKER_SESSION_COMPLETION_INTENT_REQUIRED');
      END;
CREATE TRIGGER session_creation_origins_immutable_delete
      BEFORE DELETE ON session_creation_origins
      WHEN EXISTS (SELECT 1 FROM logical_sessions WHERE logical_session_id = OLD.worker_session_id)
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_CREATION_ORIGIN_IMMUTABLE'); END;
CREATE TRIGGER session_creation_origins_immutable_update
      BEFORE UPDATE ON session_creation_origins
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_CREATION_ORIGIN_IMMUTABLE'); END;
CREATE TRIGGER session_creation_publish_parent AFTER UPDATE OF creation_state ON logical_sessions
    WHEN NEW.parent_logical_session_id IS NOT NULL AND NEW.creation_state <> OLD.creation_state
    BEGIN UPDATE logical_sessions SET hierarchy_revision=hierarchy_revision+1 WHERE logical_session_id=NEW.parent_logical_session_id; END;
CREATE TRIGGER session_integration_acceptances_immutable_delete
        BEFORE DELETE ON session_integration_acceptances BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_INTEGRATION_IMMUTABLE'); END;
CREATE TRIGGER session_integration_acceptances_immutable_update
        BEFORE UPDATE ON session_integration_acceptances BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_INTEGRATION_IMMUTABLE'); END;
CREATE TRIGGER session_integration_snapshots_immutable_delete
        BEFORE DELETE ON session_integration_snapshots BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_INTEGRATION_IMMUTABLE'); END;
CREATE TRIGGER session_integration_snapshots_immutable_update
        BEFORE UPDATE ON session_integration_snapshots BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_INTEGRATION_IMMUTABLE'); END;
CREATE TRIGGER session_lifecycle_state_insert_guard
      BEFORE INSERT ON logical_sessions WHEN NEW.session_kind='worker' AND NEW.lifecycle_state NOT IN ('todo', 'in_progress', 'done')
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_LIFECYCLE_STATE_INVALID'); END;
CREATE TRIGGER session_lifecycle_state_update_guard
      BEFORE UPDATE OF lifecycle_state ON logical_sessions WHEN NEW.session_kind='worker' AND NEW.lifecycle_state NOT IN ('todo', 'in_progress', 'done')
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_LIFECYCLE_STATE_INVALID'); END;
CREATE TRIGGER session_snapshots_immutable_delete
      BEFORE DELETE ON session_snapshots BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER session_snapshots_immutable_update
      BEFORE UPDATE ON session_snapshots BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER session_status_repair_audit_immutable_delete
      BEFORE DELETE ON session_status_repair_audit
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_STATUS_REPAIR_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_status_repair_audit_immutable_update
      BEFORE UPDATE ON session_status_repair_audit
      BEGIN SELECT RAISE(ABORT, 'WORKER_SESSION_STATUS_REPAIR_AUDIT_IMMUTABLE'); END;
`;

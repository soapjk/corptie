import { retireAssistantRoleType } from "./retireAssistantRoleType.mjs";
import { initializeQuickMessageIndex } from "../quickMessageIndex.mjs";
import { indexLegacyMailboxItems } from "./indexLegacyMailboxItems.mjs";
import { migrateSharedFeishuAssignments } from "./feishuSchemaSql.mjs";
import { disableNavigationMessages /*, installNavigationMessages */ } from "./navigationMessages.mjs";
import { migrateRowBatches } from "./rowBatches.mjs";
import { installPreferenceIndex } from "../preferenceIndex.mjs";
import { migrateSessionOwnedTaskTitles } from "./sessionOwnedTaskTitles.mjs";
import { installLatestMemoryHits } from "./latestMemoryHits.mjs";
import { partitionEventOutbox } from "./partitionEventOutbox.mjs";
import { currentIntegrationJob } from "../../domain/worktreeIntegrationOccupancy.mjs";
import { installSessionErasure } from "../sessionErasure.mjs";
import { migrateProjectIdentity } from "./projectIdentityMigration.mjs";
import { repairStartupReceiptHashes } from "./startupReceiptRepair.mjs";
import { migrateAutomationSources, migrateOptionalAutomationExpiration } from "./automationMigrations.mjs";
import { repairDeliveredUserInputCards } from "./deliveredUserInputCards.mjs";
import { artifactRetentionTriggers } from "./artifactSchemaSql.mjs";
import { migrateAgentClaimReceipts } from "../agentClaimOperation.mjs";
import { migrateDispatchReadIndexes, migrateDispatchReceipts } from "./dispatchReadIndexes.mjs";
import { migrateExecutionChecklist } from "./executionChecklistMigrations.mjs";
import { migrateVerificationBudget, migrateSessionVerificationBudgets } from "./verificationBudgetMigrations.mjs";
import { migrateSessionMailbox } from "./sessionMailboxMigrations.mjs";
import { installLegacyNoiseArchive } from "./sessionHistoryMigrations.mjs";
import { migrateChannelMailbox } from "./channelMailboxMigrations.mjs";
import { migrateTaskProjectionColumns, migrateTaskCreationOrigins, migrateTaskLifecycleGuards } from "./taskEvolutionMigrations.mjs";
import { migrateArtifactTaxonomy } from "./artifactTaxonomyMigrations.mjs";
import { migrateStartupOperations } from "./startupOperationMigrations.mjs";
import { migrateTaskHierarchy } from "./taskHierarchyMigrations.mjs";
import { migrateChildTaskDelivery } from "./childTaskDeliveryMigrations.mjs";
import { migrateChildOutlineActivity, migrateTaskCoordination, repairCompletedDispatchTurns } from "./taskCoordinationMigrations.mjs";
import { migrateTaskCreationState } from "./taskCreationStateMigrations.mjs";
import { migrateSessionEventStorage } from "./sessionEventEvolutionMigrations.mjs";
import { ensureMemoryFoundationTables, migrateMemoryMessageSources, quarantineLegacyExtractionNoise,
  quarantinePreModelExtractionCandidates, migrateLegacyMemoryTopics } from "./memoryFoundationMigrations.mjs";
import { installDispatchMemoryAudit } from "../dispatchMemoryAudit.mjs";
import { migrateMemoryRecallVersions } from "./memoryRecallVersionMigrations.mjs";
import { ensureCollaborationDirectoryTables, migrateServiceRoleReference } from "./collaborationDirectoryMigrations.mjs";
import { ensureHubFoundationTables } from "./hubFoundationMigrations.mjs";
import { installWorkerOwnerGuard, migrateSessionAssociationGuards } from "./sessionAssociationMigrations.mjs";
import { installSessionHierarchyGuards } from "./sessionOwnershipSchema.mjs";
import { sessionRuntimeSchemaSql, projectDomainSchemaSql } from "./index.mjs";
import { migrateTaskDomainV1, migrateTaskGoalRemovalV1, migrateTaskDefinitionRemovalV1 } from "../taskSchemaMigration.mjs";
import { migrateSshWorkspaces } from "../sshWorkspaceRepository.mjs";

import { migrateDispatchResponses, migrateMailboxTimeline } from "./mailboxTimelineMigrations.mjs";
import { migrateMessageQueue } from "./messageQueue.mjs";
import { migrateStoreWriteReceipts } from "./writeReceiptMigrations.mjs";

// Coarse, stable phase names for migration progress reporting. The migration
// runs in a worker with no ability to carry a callback through workerData, so
// progress is emitted as postMessage events keyed by these phases. The App shows
// them during the (rare) schema upgrade so a slow upgrade is never mistaken for
// a frozen startup.
export const MIGRATION_PHASES = Object.freeze([
  "schema", "project", "memory", "routing", "items", "pipeline", "repair", "finalize"
]);

// Ordered schema/data upgrade composition. Store retains connection and transaction ownership.
// Steps are explicit migration capabilities, not the Store object.
export function migrateStoreDatabase({ db, selectAll, selectOne, ensureColumn, runDataMigrationOnce, dropColumnIfExists, runInTransaction, steps, onProgress }) {
    // One monotonic counter for the whole pass. Phase alone cannot prove a slow
    // upgrade is still working: a single phase can legitimately run for minutes,
    // and the installer used to kill the process because it had no way to tell
    // progress from a hang.
    let progressSeq = 0;
    const report = index => onProgress?.({
      phase: MIGRATION_PHASES[index], completed: index + 1, total: MIGRATION_PHASES.length,
      progressSeq: ++progressSeq
    });
    db.run("PRAGMA foreign_keys = ON");
    const legacyColumns = selectAll("PRAGMA table_info(works)");
    const existingProjectColumns = legacyColumns.length ? legacyColumns : selectAll("PRAGMA table_info(projects)");
    if (existingProjectColumns.length > 0
      && (
        !existingProjectColumns.some((column) => column.name === "workspace_id")
        || existingProjectColumns.some((column) => column.name === "contributor_agent_ids_json")
        || selectAll("PRAGMA table_info(tasks)").some((column) => column.name === "main_workspace_id")
      )) {
      const error = new Error(
        "PROJECT_DOMAIN_RESET_REQUIRED: this database predates the normalized Project schema and must be reset explicitly."
      );
      error.code = "PROJECT_DOMAIN_RESET_REQUIRED";
      throw error;
    }
    dropCallbackTriggers(db);
    migrateProjectIdentity(db, { onStage: detail => onProgress?.({
      phase: MIGRATION_PHASES[0], completed: 0, total: MIGRATION_PHASES.length,
      progressSeq: ++progressSeq, step: detail.stage, table: detail.table ?? null
    }) });
    migrateTaskDomainV1(db);
    steps.migrateSceneDomain();
    steps.migrateSessionLogsForeignKey();
    const hadSessionReadReceipts = Boolean(selectOne(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_read_receipts'"
    ));
    db.run(sessionRuntimeSchemaSql);
    migrateServiceRoleReference(db, selectAll);
    migrateStoreWriteReceipts(db);
    report(0); // schema

    // --- 实体层：Project / Task / 依赖 DAG（净新增，见 15 Phase 1） ---
    db.run(projectDomainSchemaSql);
    migrateExecutionChecklist(db);
    migrateVerificationBudget(db);
    migrateSessionVerificationBudgets(db);
    ensureColumn("worktree_integration_jobs", "fingerprint_version", "INTEGER");
    ensureColumn("worktree_integration_jobs", "idempotency_key", "TEXT");
    ensureColumn("worktree_integration_jobs", "start_request_fingerprint", "TEXT");
    ensureColumn("worktree_integration_jobs", "start_request_fingerprint_version", "INTEGER");
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_integration_jobs_idempotency
      ON worktree_integration_jobs(repository_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL`);
    report(1); // work

    ensureMemoryFoundationTables({ db, selectOne });
    ensureColumn("memories", "primary_topic", "TEXT");
    ensureColumn("memories", "secondary_topics_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("memories", "keywords_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("memories", "applies_to_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("memories", "delivery_mode", "TEXT NOT NULL DEFAULT 'on_demand'");
    ensureColumn("memory_recall_audit", "injection_status", "TEXT");
    migrateLegacyMemoryTopics({ db, selectAll, runDataMigrationOnce });
    quarantineLegacyExtractionNoise({ db, selectAll, runDataMigrationOnce });
    quarantinePreModelExtractionCandidates({ db, selectAll, runDataMigrationOnce });
    ensureColumn("memories", "snapshot_revision", "INTEGER");
    migrateMemoryRecallVersions({
      db, selectAll, selectOne, runInTransaction,
      // The rewrite touches every stored recall body, so report each batch:
      // a slow upgrade must look like progress, not like a hang.
      onProgress: () => onProgress?.({
        phase: MIGRATION_PHASES[2], completed: 2, total: MIGRATION_PHASES.length,
        progressSeq: ++progressSeq, step: "memory-recall-entries"
      })
    });

    ensureCollaborationDirectoryTables({ db: db });
    report(2); // memory

    migrateSshWorkspaces(db);
    steps.migrateWorkspaceCreationRequestAuditReferences();
    steps.migrateScheduledSessionConditionTasks();
    steps.migrateAutomationSchedulerV1();
    steps.migrateAutomationExpirationV1();
    steps.migrateAutomationCompletedStatusV1();
    runInTransaction(() => migrateOptionalAutomationExpiration(db));
    steps.migrateScheduledSessionTaskReadIndexes();
    steps.migrateAutomationTitlesV1();
    runDataMigrationOnce("automation-session-user-source-v1", () => {
      migrateAutomationSources(db);
    });

    ensureHubFoundationTables({ db: db });

    ensureColumn("sessions", "project_id", "TEXT");
    ensureColumn("sessions", "task_id", "TEXT");
    ensureColumn("sessions", "session_kind", "TEXT NOT NULL DEFAULT 'legacy'");
    // Also upgrade databases that already have the Project tables.
    db.run("UPDATE sessions SET session_kind='projectChat' WHERE trim(session_kind)='workChat'");
    for (const [event, suffix] of [["INSERT", "insert"], ["UPDATE OF session_kind", "update"]]) {
      db.run(`CREATE TRIGGER IF NOT EXISTS reject_work_chat_${suffix} BEFORE ${event} ON sessions
        WHEN trim(NEW.session_kind)='workChat'
        BEGIN SELECT RAISE(ABORT, 'SESSION_KIND_INVALID: workChat'); END`);
    }
    ensureColumn("sessions", "agent_id", "TEXT");
    db.run("DROP INDEX IF EXISTS idx_agent_sessions_current_agent");
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_active_pair
      ON agent_sessions(agent_id, session_id) WHERE unbound_at IS NULL`);
    ensureColumn("agents", "system_prompt", "TEXT NOT NULL DEFAULT ''");
    ensureColumn("agents", "work_dir", "TEXT");
    ensureColumn("agents", "avatar_path", "TEXT");
    migrateTaskGoalRemovalV1(db);
    migrateTaskDefinitionRemovalV1(db);
    ensureColumn(
      "agent_operations",
      "channel_delivery_id",
      "TEXT REFERENCES session_collaboration_deliveries(delivery_id) ON DELETE CASCADE"
    );
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_operations_channel_delivery
      ON agent_operations(channel_delivery_id) WHERE channel_delivery_id IS NOT NULL`);
    migrateChannelMailbox({ db, ensureColumn });
    migrateSessionMailbox({ db, runDataMigrationOnce });
    migrateTaskProjectionColumns({
      ensureColumn: (...args) => ensureColumn(...args),
      db: db,
      migrateTaskSummary: () => steps.migrateTaskSummary()
    });
    runDataMigrationOnce("artifact-path-versions-v2", () => {
      for (const name of ["idx_artifact_versions_storage","idx_artifact_versions_pinned_read","idx_artifact_read_receipts_boundary"]) {
        db.run(`DROP INDEX IF EXISTS ${name}`);
      }
      for (const [table, columns] of Object.entries({
        artifact_versions: ["content_hash"], artifact_references: ["pinned_hash","pending_hash"],
        artifact_worker_publish_operations: ["content_hash"], artifact_usage_events: ["content_hash"],
        artifact_content_operations: ["content_hash"], artifact_read_receipts: ["content_hash"],
        artifact_storage_audit_events: ["content_hash"], artifact_consumer_pins: ["content_hash"], artifact_search_body_requests: ["content_hash"]
      })) {
        const existing = selectAll(`PRAGMA table_info(${table})`);
        for (const column of columns) if (existing.some(row => row.name === column)) {
          db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        }
      }
      db.run("CREATE INDEX idx_artifact_read_receipts_boundary ON artifact_read_receipts(logical_session_id,artifact_id,version,byte_offset,byte_length)");
    });
    migrateArtifactTaxonomy({
      ensureColumn: (...args) => ensureColumn(...args),
      runDataMigrationOnce: (...args) => runDataMigrationOnce(...args),
      db: db
    });
    migrateTaskCreationOrigins({
      runDataMigrationOnce: (...args) => runDataMigrationOnce(...args),
      db: db
    });
    migrateStartupOperations({
      ensureColumn: (...args) => ensureColumn(...args),
      selectAll: (...args) => selectAll(...args),
      db: db,
      runDataMigrationOnce: (...args) => runDataMigrationOnce(...args),
      dropColumnIfExists: (...args) => dropColumnIfExists(...args)
    });
    migrateTaskHierarchy({ db, ensureColumn });
    migrateTaskCreationState({ db, ensureColumn, runDataMigrationOnce });
    migrateTaskLifecycleGuards({
      db: db
    });
    ensureColumn("hub_intent_cache", "agent_id", "TEXT");
    ensureColumn("sessions", "archived", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("sessions", "archive_dependency_version", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("sessions", "pinned", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("sessions", "sort_order", "REAL");
    ensureColumn("sessions", "active_choice_json", "TEXT");
    // Session is the durable actor identity and its event stream is retained
    // for audit. Deletion therefore tombstones the actor instead of removing
    // the parent row out from under historical session_events.
    ensureColumn("sessions", "deleted_at", "TEXT");
    // Session identity belongs to its Agent. Remove the retired per-session
    // avatar columns without touching agents.avatar_path.
    dropColumnIfExists("sessions", "avatar_path");
    dropColumnIfExists("logical_sessions", "avatar_path");
    // Logical Session routing is also an audit identity. Startup and recovery
    // receipts may retain RESTRICT references after the live Session is gone,
    // so deletion tombstones the route instead of removing that identity.
    ensureColumn("logical_sessions", "deleted_at", "TEXT");
    runDataMigrationOnce("single-session-title-v1", () => steps.migrateCanonicalSessionNames());
    ensureColumn("provider_thread_bindings", "routing_version", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("provider_thread_bindings", "binding_id", "TEXT");
    ensureColumn("provider_thread_bindings", "provider_id", "TEXT");
    ensureColumn("provider_thread_bindings", "provider_session_id", "TEXT");
    ensureColumn("provider_thread_bindings", "parent_binding_id", "TEXT");
    ensureColumn("provider_thread_bindings", "provider_metadata_json", "TEXT NOT NULL DEFAULT '{}'");
    steps.migrateSessionRecoverySchema();
    steps.migrateSessionProviderBindings();
    report(3); // routing
    steps.migrateWorkspaceTransitionsForDirectoryTargets();
    ensureColumn("workspace_transitions", "resume_goal_after_transition", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("workspace_transitions", "continuation_prompt", "TEXT");
    ensureColumn("workspace_transitions", "continuation_state", "TEXT NOT NULL DEFAULT 'none'");
    ensureColumn("workspace_transitions", "continuation_turn_id", "TEXT");
    ensureColumn("workspace_transitions", "handoff_turn_id", "TEXT");
    ensureColumn("workspace_transitions", "tool_confirmation_json", "TEXT");
    const hasOwnershipState = selectOne("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_ownership_state'");
    const ownershipActive = hasOwnershipState && selectOne("SELECT 1 FROM session_ownership_state WHERE id=1 AND phase='active'");
    if (!ownershipActive) migrateSessionAssociationGuards({
      db: db,
      runDataMigrationOnce: (...args) => runDataMigrationOnce(...args)
    });
    ensureColumn("workspace_transitions", "continuation_error", "TEXT");
    ensureColumn("workspace_transitions", "transition_kind", "TEXT NOT NULL DEFAULT 'workspace'");
    ensureColumn("workspace_transitions", "target_provider_id", "TEXT");
    ensureColumn("session_items", "options_json", "TEXT");
    ensureColumn("session_items", "raw_metadata_json", "TEXT");
    ensureColumn("session_items", "binding_id", "TEXT");
    ensureColumn("session_items", "presentation_role", "TEXT");
    ensureColumn("session_items", "presentation_text", "TEXT");
    steps.backfillSessionItemPresentation();

    steps.backfillSessionItemBindings();
    steps.migrateSessionItemIdentity();
    // Cleanup of rows written by adapter code that has been deleted; runs after
    // the identity migration so it cleans the table clients actually read.
    installLegacyNoiseArchive(db);
    // Identity migration can replace session_items and drop its old triggers.
    db.run(`CREATE TRIGGER IF NOT EXISTS deleted_user_message_no_reprojection
      BEFORE INSERT ON session_items
      WHEN EXISTS (SELECT 1 FROM deleted_user_messages d
        WHERE d.session_id=NEW.session_id AND d.message_id=NEW.id)
      BEGIN SELECT RAISE(IGNORE); END`);
    steps.pruneHistoricalAutomationTimelineItems();
    report(4); // items
    ensureColumn("feishu_bindings", "chat_id", "TEXT");
    ensureColumn("feishu_bots", "app_id", "TEXT");
    ensureColumn("feishu_bots", "brand", "TEXT NOT NULL DEFAULT 'feishu'");
    ensureColumn("feishu_bots", "managed_profile", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("feishu_bots", "remote_name", "TEXT");
    ensureColumn("feishu_bots", "remote_avatar_url", "TEXT");
    ensureColumn("feishu_bots", "remote_open_id", "TEXT");
    ensureColumn("feishu_bots", "remote_activate_status", "INTEGER");
    ensureColumn("feishu_session_assignments", "delivery_initialized", "INTEGER NOT NULL DEFAULT 0");
    migrateSharedFeishuAssignments(db);
    migrateSessionEventStorage({
      ensureColumn: (...args) => ensureColumn(...args),
      migrateSessionEventAgentMessageFlag: (...args) => steps.migrateSessionEventAgentMessageFlag(...args),
      db: db,
      migrateCanonicalCompletionAgentMessageFlag: (...args) => steps.migrateCanonicalCompletionAgentMessageFlag(...args),
      runDataMigrationOnce: (...args) => runDataMigrationOnce(...args),
      hadSessionReadReceipts
    });
    // --- 三层记忆（13）：乐观应用/撤销语义字段 ---
    ensureColumn("memories", "auto_applied", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("memories", "applied_at", "TEXT");
    ensureColumn("memories", "revoked_at", "TEXT");
    ensureColumn("memories", "task_id", "TEXT REFERENCES tasks(id) ON DELETE CASCADE");
    ensureColumn("memories", "source_event_sequence", "INTEGER");
    ensureColumn("memories", "trust_level", "TEXT NOT NULL DEFAULT 'untrusted'");
    ensureColumn("memories", "expires_at", "TEXT");
    ensureColumn("memories", "replaces_memory_id", "TEXT");
    steps.migrateTaskMemoryAssociations();
    steps.initializeSortOrder();
    steps.migrateAgentAvailability();
    steps.migrateSessionOwnedArtifacts();
    steps.ensureProjectCodeReceiptTables();
    steps.ensureSkillTables();
    steps.ensureStateSyncTables();
    steps.ensureProviderEventPipelineTables();
    ensureColumn("memory_recall_audit", "entry_set_id", "TEXT");
    installDispatchMemoryAudit(db);
    db.run(`CREATE TRIGGER IF NOT EXISTS memory_dispatch_accepted AFTER UPDATE OF provider_acknowledged_at ON message_deliveries
      WHEN NEW.provider_acknowledged_at IS NOT NULL AND OLD.provider_acknowledged_at IS NULL BEGIN
      UPDATE memory_dispatch_audits SET status='provider_accepted',pending=1
        WHERE delivery_id=NEW.delivery_id AND attempt=NEW.attempt_count AND status IN ('context_included','dispatch_failed'); END;
      CREATE TRIGGER IF NOT EXISTS memory_dispatch_failed AFTER UPDATE OF status ON message_deliveries
      WHEN OLD.status='dispatching' AND NEW.status IN ('queued','failed','cancelled') AND NEW.provider_acknowledged_at IS NULL BEGIN
      UPDATE memory_dispatch_audits SET status='dispatch_failed',pending=1
        WHERE delivery_id=NEW.delivery_id AND attempt=OLD.attempt_count AND status='context_included'; END`);
    report(5); // pipeline

    migrateRowBatches(db, "unreceived-message-delete-capability-v1", "message_deliveries", (start, end) => {
      db.run(`UPDATE session_items SET raw_metadata_json=json_set(
        CASE WHEN json_valid(raw_metadata_json) THEN raw_metadata_json ELSE '{}' END,
        '$.deletionAvailable', json('true'))
        WHERE type='userMessage' AND (session_id,id) IN (SELECT d.session_id,d.message_id FROM message_deliveries d
            WHERE d.rowid>? AND d.rowid<=?
              AND d.status IN ('failed','cancelled') AND d.attempt_count=0
              AND d.last_attempt_at IS NULL AND d.provider_turn_id IS NULL
              AND d.provider_acknowledged_at IS NULL)
          AND EXISTS (SELECT 1 FROM agent_operations a
            WHERE a.session_id=session_items.session_id
              AND (a.task_id=session_items.id OR json_extract(a.source_json,'$.messageId')=session_items.id))
          AND NOT EXISTS (SELECT 1 FROM agent_operations a
            WHERE a.session_id=session_items.session_id
              AND (a.task_id=session_items.id OR json_extract(a.source_json,'$.messageId')=session_items.id)
              AND (a.kind!='user' OR a.status NOT IN ('failed','cancelled')
                OR a.started_at IS NOT NULL OR a.target_turn_id IS NOT NULL))`, [start,end]);
    });
    runDataMigrationOnce("interaction-awaiting-confirmation-v1", () => {
      db.run(`UPDATE session_items SET status='awaiting_confirmation',
        raw_metadata_json=CASE WHEN NOT json_valid(raw_metadata_json) THEN raw_metadata_json
          WHEN json_extract(raw_metadata_json,'$.userInputDispatch.outcome')='unknown'
          THEN json_set(raw_metadata_json,'$.userInputDispatch.outcome','awaiting_confirmation')
          ELSE raw_metadata_json END
        WHERE type IN ('choice','approval','userInput') AND status='unknown'`);
    });
    runDataMigrationOnce("delivered-user-input-cards-v1", () => repairDeliveredUserInputCards({ db, selectAll }));
    steps.repairRegressedTerminalSessionTurns();
    // B3: delivery state is binary. Legacy `delivery_unknown` meant "no
    // receipt, outcome unresolved" and never settled, so a settled Session
    // stayed "busy" forever and blocked Worktree sync. Fold it into `failed`
    // with an explicit reason; `failed` is terminal and never auto-replayed
    // (requeue only touches proven-unsent queued/dispatching rows).
    runDataMigrationOnce("binary-delivery-state-v1", () => {
      db.run(`UPDATE message_deliveries SET status='failed',
          last_error=CASE WHEN last_error IS NULL OR last_error=''
            THEN 'PROVIDER_RECEIPT_MISSING' ELSE last_error END,
          updated_at=updated_at
        WHERE status='delivery_unknown'`);
    });
    dropColumnIfExists("agents", "provider");
    db.run("CREATE INDEX IF NOT EXISTS idx_sessions_archived_order ON sessions(archived, pinned DESC, sort_order ASC)");
    // Agent identity owns shared configuration and memory, not an execution slot.
    // Sessions are the concurrency boundary: each Session remains serial while
    // different Sessions bound to the same Agent may run independently.
    db.run("DROP INDEX IF EXISTS idx_agent_operations_one_running");
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_operations_one_running_per_session
      ON agent_operations(session_id) WHERE status = 'running'`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_agent_operations_session_next
      ON agent_operations(session_id, status, priority DESC, created_at ASC)`);

    report(6); // repair
    runDataMigrationOnce("startup-receipt-signature-v1", () => repairStartupReceiptHashes({ db }));
    if (!selectOne("SELECT 1 FROM data_migrations WHERE migration_id=?", ["retire-task-collaboration-delivery-v1"])) {
      db.run(`UPDATE agent_operations SET status='cancelled', completed_at=CURRENT_TIMESTAMP,
        updated_at=CURRENT_TIMESTAMP, last_error='DELIVERY_TYPE_RETIRED'
        WHERE kind='collaboration' AND status='queued' AND channel_delivery_id IS NULL
          AND json_extract(source_json,'$.type')='collaboration'`);
      migrateRowBatches(db, "retire-task-collaboration-items-v1", "sessions", (start,end) => {
        db.run(`UPDATE session_items SET status='cancelled', turn_status='completed',
        raw_metadata_json=json_set(COALESCE(raw_metadata_json,'{}'),'$.collaborationConfirmationStatus','cancelled')
        WHERE (session_id,id) IN (SELECT s.id,i.id FROM sessions s CROSS JOIN session_items i ON i.session_id=s.id
          WHERE s.rowid>? AND s.rowid<=? AND i.id GLOB 'collaboration-confirmation:*')
          AND type='collaborationConfirmation'
          AND status='pending' AND (raw_metadata_json IS NULL OR json_valid(raw_metadata_json))
          AND COALESCE(json_extract(raw_metadata_json,'$.collaborationAuthorizationKind'),'') <> 'session_channel'`, [start,end]);
      });
      runDataMigrationOnce("retire-task-collaboration-delivery-v1", () => db.run(`UPDATE event_outbox SET status='failed', last_error='DELIVERY_TYPE_RETIRED',
        payload_json=json_set(payload_json,'$.phase',CASE json_extract(payload_json,'$.phase')
          WHEN 'executing' THEN 'unknown' ELSE 'rejected' END)
        WHERE topic='coordination-effects:v1' AND event_type='collaboration.delivery' AND status='pending'`));
    }
    // Rebuilding the intent CHECK constraint requires all trigger-referenced
    // Session columns to exist (including on a fresh database).
    partitionEventOutbox({db,runInTransaction,onPage:() => report(6)});
    migrateChildTaskDelivery({ db, selectOne, runDataMigrationOnce });
    migrateTaskCoordination({ db, ensureColumn });
    migrateMailboxTimeline({ db, selectAll, selectOne, runDataMigrationOnce });
    runDataMigrationOnce("retire-git-command-effects-v1", () => {
      db.run("DELETE FROM event_outbox WHERE topic='project-workspace-effects' AND event_type='git-command'");
    });
    runDataMigrationOnce("retire-worktree-git-observations-v1", () => {
      db.run(`UPDATE git_worktrees SET head_oid=NULL, branch_ref=NULL, branch_name=NULL,
        detached=0, locked=0, lock_reason=NULL, prunable=0, prune_reason=NULL, raw_json='{}'`);
    });
    runDataMigrationOnce("retire-git-outcome-marker-v1", () => {
      db.run(`UPDATE worktree_integration_jobs SET details_json=json_remove(details_json,'$.operationOutcome')
        WHERE json_valid(details_json) AND json_type(details_json,'$.operationOutcome') IS NOT NULL`);
    });
    ensureColumn("tasks", "processing_source", "TEXT CHECK(processing_source IN ('child_reclamation','worktree_management'))");
    ensureColumn("tasks", "processing_job_id", "TEXT");
    runDataMigrationOnce("integration-processing-purpose-v1", () => {
      db.run(`UPDATE tasks SET processing_source='worktree_management', processing_job_id=r.id
        FROM repository_integration_runs r WHERE tasks.id=r.conflict_task_id`);
      for (const binding of ["conflictResolution", "conflictAutomation"]) {
        db.run(`UPDATE tasks SET processing_source=CASE WHEN j.idempotency_key GLOB 'child-delivery:*:merge:*'
          THEN 'child_reclamation' ELSE 'worktree_management' END, processing_job_id=j.id
          FROM worktree_integration_jobs j WHERE json_valid(j.details_json)
          AND tasks.id=json_extract(j.details_json,'$.${binding}.taskId')`);
      }
    });
    runDataMigrationOnce("worktree-integration-current-slot-v1", () => {
      // This cleanup runs before v49 converts task IDs and integration job payloads.
      const outstandingConflictCleanup = `status='completed'
        AND COALESCE(json_extract(details_json,'$.conflictAutomation.cleanup.state'),'')<>'completed'
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=json_extract(details_json,'$.conflictAutomation.taskId')
          AND t.processing_job_id=worktree_integration_jobs.id)`;
      // Preserve the slot last shown in the UI, prioritizing execution that may need recovery.
      db.run(`DROP INDEX IF EXISTS idx_worktree_integration_jobs_active;
        DELETE FROM worktree_integration_jobs
        WHERE (${currentIntegrationJob} AND id IN (
          SELECT id FROM (
            SELECT id, row_number() OVER (PARTITION BY repository_id
              ORDER BY CASE WHEN status IN ('running','cancellation_requested','replanning')
                OR status='paused' AND json_extract(details_json,'$.conflictAutomation.status')='running'
                THEN 0 ELSE 1 END, created_at DESC, id DESC) AS slot
            FROM worktree_integration_jobs
          ) WHERE slot > 1
        )) OR (NOT (${currentIntegrationJob}) AND NOT (${outstandingConflictCleanup}));
        CREATE UNIQUE INDEX idx_worktree_integration_jobs_active
          ON worktree_integration_jobs(repository_id) WHERE ${currentIntegrationJob};`);
    });
    runDataMigrationOnce("pending-conflict-question-cards-v1", () => {
      const notices = selectAll(`SELECT json_extract(details_json,'$.conflictResolution.decisionNotice') AS notice
        FROM worktree_integration_jobs WHERE phase='conflict_waiting_for_user' AND status='paused'`);
      for (const row of notices) {
        const n = JSON.parse(row.notice);
        if (!n?.id || n.id !== n.messageId || !n.body) continue;
        const userInput = {schemaVersion:1,kind:"question",responseMode:"message",isBlocking:false,canCancel:false,
          questions:[{id:"decision",header:"",question:n.body,isOther:true,isSecret:false,selectionMode:"single"}]};
        db.run(`UPDATE session_items SET type='userInput',status='pending',raw_metadata_json=?
          WHERE session_id=? AND id=? AND type='agentMessage'`,[JSON.stringify({userInput,conflictStepId:n.stepId}),n.sessionId,n.id]);
      }
    });
    migrateDispatchReadIndexes(db);
    migrateDispatchReceipts(db, ensureColumn);
    runDataMigrationOnce("session-owned-task-titles-v1", () => migrateSessionOwnedTaskTitles({ db, selectAll }));
    migrateChildOutlineActivity(db);
    migrateMemoryMessageSources({ db, ensureColumn, runDataMigrationOnce });
    migrateAgentClaimReceipts(db);
    db.run(artifactRetentionTriggers);
    migrateDispatchResponses({ db, selectAll, selectOne, runDataMigrationOnce });
    repairCompletedDispatchTurns({ db, selectAll, runDataMigrationOnce });
    runDataMigrationOnce("settle-rejected-unattempted-deliveries-v1", () => {
      db.run(`UPDATE message_deliveries AS d SET status='failed',last_error=(
        SELECT op.last_error FROM agent_operations op WHERE op.session_id=d.session_id AND op.status='failed'
          AND COALESCE(json_extract(op.source_json,'$.messageId'),op.task_id)=d.message_id LIMIT 1)
        WHERE d.status='queued' AND d.attempt_count=0 AND d.provider_turn_id IS NULL AND d.provider_acknowledged_at IS NULL
          AND d.message_id IN (SELECT COALESCE(json_extract(op.source_json,'$.messageId'),op.task_id) FROM agent_operations op
            WHERE op.session_id=d.session_id AND op.status='failed' AND op.target_turn_id IS NULL
              AND json_extract(op.source_json,'$.dispatchBlock.kind')='rejected')
          AND NOT EXISTS (SELECT 1 FROM agent_operations live WHERE live.session_id=d.session_id AND live.status IN ('queued','running')
            AND COALESCE(json_extract(live.source_json,'$.messageId'),live.task_id)=d.message_id)`);
    });
    ensureColumn("tasks", "auto_reclaim_on_completion", "INTEGER NOT NULL DEFAULT 0");
    db.run(`CREATE TABLE IF NOT EXISTS child_reclaim_setting_changes(
      task_id TEXT NOT NULL REFERENCES tasks(id), request_key TEXT NOT NULL, session_id TEXT NOT NULL,
      enabled INTEGER NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY(task_id, request_key))`);
    db.run(`CREATE TABLE IF NOT EXISTS child_reclaim_batches(
      parent_id TEXT NOT NULL REFERENCES tasks(id), request_key TEXT NOT NULL, receipt_json TEXT NOT NULL,
      PRIMARY KEY(parent_id,request_key))`);
    runDataMigrationOnce("task-auto-reclaim-and-rejected-mail-v1", () => {
      db.run(`UPDATE tasks SET auto_reclaim_on_completion=1 WHERE id IN
        (SELECT target_task_id FROM task_coordination_dispatches WHERE json_extract(request_json,'$.action')='create'
         AND json_extract(request_json,'$.closeoutMode')='host_on_result')`);
      db.run(`UPDATE message_deliveries AS d SET status='failed',last_error='CHILD_RECLAMATION_IN_PROGRESS'
        WHERE status='queued' AND attempt_count=0 AND provider_turn_id IS NULL AND provider_acknowledged_at IS NULL
        AND EXISTS (SELECT 1 FROM agent_operations op WHERE op.session_id=d.session_id AND op.status='failed'
          AND op.target_turn_id IS NULL AND COALESCE(json_extract(op.source_json,'$.messageId'),op.task_id)=d.message_id
          AND json_extract(op.source_json,'$.dispatchBlock.code')='CHILD_RECLAMATION_IN_PROGRESS')
        AND NOT EXISTS (SELECT 1 FROM agent_operations live WHERE live.session_id=d.session_id AND live.status IN ('queued','running')
          AND COALESCE(json_extract(live.source_json,'$.messageId'),live.task_id)=d.message_id)`);
    });
    // Operation and delivery settle in the same SQLite statement, including worker-side rejections.
    db.run(`CREATE TRIGGER IF NOT EXISTS settle_child_reclamation_rejection AFTER UPDATE OF status ON agent_operations
      WHEN NEW.status='failed' AND NEW.target_turn_id IS NULL AND json_extract(NEW.source_json,'$.dispatchBlock.code')='CHILD_RECLAMATION_IN_PROGRESS'
      BEGIN UPDATE message_deliveries SET status='failed',last_error=NEW.last_error,updated_at=NEW.updated_at
        WHERE session_id=NEW.session_id AND message_id=COALESCE(json_extract(NEW.source_json,'$.messageId'),NEW.task_id)
        AND status='queued' AND attempt_count=0 AND provider_turn_id IS NULL AND provider_acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_operations live WHERE live.session_id=NEW.session_id AND live.status IN ('queued','running')
          AND COALESCE(json_extract(live.source_json,'$.messageId'),live.task_id)=message_deliveries.message_id);
      END`);
    installSessionErasure({ db, selectOne, runDataMigrationOnce });
    // installNavigationMessages(db);
    disableNavigationMessages(db);
    db.run(`CREATE INDEX IF NOT EXISTS idx_session_latest_settled_time
      ON session_turns(session_id, COALESCE(ended_at,started_at,updated_at));
      CREATE INDEX IF NOT EXISTS idx_provider_session_route
      ON provider_thread_bindings(provider_id, provider_session_id, CASE state WHEN 'active' THEN 0 ELSE 1 END, routing_version DESC);
      CREATE INDEX IF NOT EXISTS idx_ready_execution_space
      ON execution_spaces(logical_session_id, updated_at DESC) WHERE status='ready';
      CREATE INDEX IF NOT EXISTS idx_ready_session_startup
      ON project_session_startup_operations(logical_session_id, updated_at DESC) WHERE state='ready';`);
    runDataMigrationOnce("session-latest-memory-hits-v1", () => installLatestMemoryHits(db));
    installExplicitWriteIndexes(db, runDataMigrationOnce);
    prepareSessionOwnershipColumns(ensureColumn);
    runDataMigrationOnce("retire-assistant-role-type-v1", () =>
      retireAssistantRoleType({ db, selectAll, selectOne, dropColumnIfExists }));
    installRuntimeSessionHierarchy(db);
    migrateMessageQueue({ db, ensureColumn, runDataMigrationOnce });
    report(7); // finalize

}

export function installRuntimeSessionHierarchy(db) {
  installSessionHierarchyGuards(sql => db.run(sql));
  installWorkerOwnerGuard(db);
  db.run(`
    CREATE TABLE IF NOT EXISTS legacy_session_resolution (
      source_kind TEXT NOT NULL CHECK(source_kind IN ('task','session')),
      source_id TEXT NOT NULL, logical_session_id TEXT NOT NULL,
      rule TEXT NOT NULL, PRIMARY KEY(source_kind,source_id,logical_session_id)
    );
    CREATE TRIGGER IF NOT EXISTS session_retire_guard
      BEFORE UPDATE OF deleted_at ON sessions WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM logical_sessions p JOIN logical_sessions c
        ON c.parent_logical_session_id=p.logical_session_id
        WHERE p.legacy_session_id=OLD.id AND c.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;
    CREATE TRIGGER IF NOT EXISTS session_parent_active_insert
      BEFORE INSERT ON logical_sessions WHEN NEW.parent_logical_session_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM logical_sessions p JOIN sessions s ON s.id=p.legacy_session_id
        LEFT JOIN tasks t ON t.id=s.task_id AND t.current_session_id=s.id AND t.project_id=s.project_id
        WHERE p.logical_session_id=NEW.parent_logical_session_id AND s.project_id=NEW.project_id
          AND p.archived=0 AND s.archived=0 AND s.deleted_at IS NULL AND s.session_kind='worker'
          AND ((s.task_id IS NULL AND p.lifecycle_state IN ('todo','in_progress'))
            OR (t.archived=0 AND t.deletion_status IS NULL AND t.lifecycle_state IN ('todo','in_progress'))))
      BEGIN SELECT RAISE(ABORT,'SESSION_PARENT_UNAVAILABLE'); END;
    CREATE TRIGGER IF NOT EXISTS state_sync_logical_session_owner
      AFTER UPDATE OF parent_logical_session_id,lifecycle_state,ownership_revision ON logical_sessions
      WHEN OLD.parent_logical_session_id IS NOT NEW.parent_logical_session_id
        OR OLD.lifecycle_state IS NOT NEW.lifecycle_state OR OLD.ownership_revision IS NOT NEW.ownership_revision
      BEGIN UPDATE sessions SET archive_dependency_version=archive_dependency_version+1 WHERE id=NEW.legacy_session_id; END;
    CREATE TRIGGER IF NOT EXISTS state_sync_logical_session_created
      AFTER INSERT ON logical_sessions WHEN NEW.project_id IS NOT NULL
      BEGIN UPDATE sessions SET archive_dependency_version=archive_dependency_version+1 WHERE id=NEW.legacy_session_id; END;
    CREATE TRIGGER IF NOT EXISTS session_owner_association
      AFTER UPDATE OF session_kind,project_id,task_id ON sessions
      WHEN OLD.session_kind IS NOT NEW.session_kind OR OLD.project_id IS NOT NEW.project_id OR OLD.task_id IS NOT NEW.task_id
      BEGIN
        SELECT CASE WHEN EXISTS (SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=NEW.id
          AND l.deleted_at IS NULL AND l.resource_id IS NOT NULL AND (l.session_kind IS NOT NEW.session_kind
            OR l.project_id IS NOT NEW.project_id OR l.historical_task_id IS NOT NEW.task_id))
        THEN RAISE(ABORT,'SESSION_OWNER_CHANGED') END;
        UPDATE logical_sessions SET session_kind=NEW.session_kind,project_id=NEW.project_id,
          ownership_revision=ownership_revision+1,updated_at=NEW.updated_at
          WHERE legacy_session_id=NEW.id AND deleted_at IS NULL AND resource_id IS NULL AND lifecycle_state IS NOT NULL;
      END;
    CREATE TRIGGER IF NOT EXISTS session_owner_presentation
      AFTER UPDATE OF title,archived,pinned ON sessions
      WHEN OLD.title IS NOT NEW.title OR OLD.archived IS NOT NEW.archived OR OLD.pinned IS NOT NEW.pinned
      BEGIN UPDATE logical_sessions SET title=NEW.title,archived=NEW.archived,pinned=NEW.pinned,updated_at=NEW.updated_at
        WHERE legacy_session_id=NEW.id AND deleted_at IS NULL AND lifecycle_state IS NOT NULL
          AND (title IS NOT NEW.title OR archived IS NOT NEW.archived OR pinned IS NOT NEW.pinned); END;
  `);
}

export function prepareSessionOwnershipColumns(ensureColumn) {
  // Additive storage preparation only; historical ownership backfill remains
  // an explicit stopped-writer maintenance operation.
  ensureColumn("session_items", "logical_session_id", "TEXT");
  ensureColumn("session_events", "logical_session_id", "TEXT");
  // Nullable fields distinguish unconverted legacy routes. Do not infer or
  // backfill historical ownership during application startup.
  for (const column of ['project_id', 'title', 'lifecycle_state', 'parent_logical_session_id', 'session_kind']) {
    ensureColumn('logical_sessions', column, 'TEXT');
  }
  ensureColumn('logical_sessions', 'priority', "TEXT NOT NULL DEFAULT 'medium'");
  ensureColumn('logical_sessions', 'role_id', 'TEXT');
  ensureColumn('logical_sessions', 'ownership_revision', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('logical_sessions', 'resource_id', 'TEXT');
  ensureColumn('logical_sessions', 'historical_task_id', 'TEXT');
  ensureColumn('logical_sessions', 'historical_parent_task_id', 'TEXT');
  ensureColumn('logical_sessions', 'auto_title_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('logical_sessions', 'coordination_enabled', 'INTEGER NOT NULL DEFAULT 0');
}

export function dropCallbackTriggers(db) {
  db.run("DROP TRIGGER IF EXISTS quick_message_item_insert_v1; DROP TRIGGER IF EXISTS quick_message_item_update_v1;");
  db.run("DROP TRIGGER IF EXISTS memory_preference_insert; DROP TRIGGER IF EXISTS memory_preference_edit; DROP TRIGGER IF EXISTS memory_preference_delete;");
}

export function installExplicitWriteIndexes(db, runDataMigrationOnce) {
  runDataMigrationOnce("preference-selection-explicit-writes-v2", () => installPreferenceIndex(db));
  runDataMigrationOnce("legacy-mailbox-visibility-index-v1", () => indexLegacyMailboxItems(db));
  initializeQuickMessageIndex({ db }, { schedule: false });
}

// Frozen DDL for the parts of a new v49 database unaffected by the ownership
// cutover. The checked v49 step supplies the remaining tables and guards on
// both paths. Never replay historical migrations against an empty store.
export const baseTables = `
CREATE TABLE agent_creation_requests (
        idempotency_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        device_id TEXT,
        created_at TEXT NOT NULL
      );
CREATE TABLE agent_mcp_assignments (
      agent_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      added_at TEXT NOT NULL, credential_ref TEXT, credential_names_json TEXT NOT NULL DEFAULT '[]', credential_revision INTEGER NOT NULL DEFAULT 0, tool_allowlist_json TEXT,
      PRIMARY KEY (agent_id, server_id),
      FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE,
      FOREIGN KEY (server_id) REFERENCES mcp_server_registry(server_id) ON DELETE RESTRICT
    );
CREATE TABLE agent_operation_claims (
    operation_id TEXT PRIMARY KEY REFERENCES agent_operations(operation_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL UNIQUE, started_at TEXT NOT NULL);
CREATE TABLE agent_operations (
        operation_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('user', 'collaboration')),
        priority INTEGER NOT NULL,
        text TEXT NOT NULL,
        source_json TEXT NOT NULL DEFAULT '{}',
        local_visibility TEXT NOT NULL DEFAULT 'normal'
          CHECK (local_visibility IN ('normal', 'status_only')),
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        delivery_id TEXT,
        channel_delivery_id TEXT,
        target_turn_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL, execution_evidence_json TEXT,
        FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE,
        FOREIGN KEY (channel_delivery_id) REFERENCES session_collaboration_deliveries(delivery_id) ON DELETE CASCADE,
        UNIQUE (delivery_id),
        UNIQUE (channel_delivery_id)
      );
CREATE TABLE agent_sessions (
        binding_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        unbound_at TEXT,
        FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE
      );
CREATE TABLE agent_skill_links (
      agent_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, skill_id),
      FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE,
      FOREIGN KEY (skill_id) REFERENCES skill_registry(skill_id) ON DELETE CASCADE
    );
CREATE TABLE agents (
        agent_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'available'
          CHECK (status IN ('available', 'busy', 'offline', 'inactive')),
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        work_dir TEXT,
        avatar_path TEXT,
        current_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      , system_prompt TEXT NOT NULL DEFAULT '');
CREATE TABLE artifact_consumer_pins (
        kind TEXT NOT NULL CHECK(kind IN ('message','document','keep','delivery')),
        source_id TEXT NOT NULL, source_part TEXT NOT NULL,
        artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        PRIMARY KEY(kind,source_id,source_part,artifact_id,version)
      );
CREATE TABLE artifact_content_operations (
        operation_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        temp_path TEXT NOT NULL,
        final_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('prepared', 'file_committed', 'completed', 'rolled_back')),
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE artifact_index_jobs (
      artifact_id TEXT PRIMARY KEY, input_json TEXT NOT NULL, body TEXT
    );
CREATE TABLE artifact_ownership_operations (
        session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        PRIMARY KEY (session_id, idempotency_key)
      );
CREATE TABLE artifact_patch_operations (
        session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, idempotency_key)
      );
CREATE TABLE artifact_read_receipts (
        read_receipt_id TEXT PRIMARY KEY,
        logical_session_id TEXT NOT NULL,
        provider_binding_id TEXT NOT NULL,
        turn_execution_id TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('text', 'base64')),
        reference_id TEXT NOT NULL,
        authorization_revision TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (artifact_id, version)
          REFERENCES artifact_versions(artifact_id, version) ON DELETE RESTRICT,
        FOREIGN KEY (reference_id) REFERENCES artifact_references(reference_id) ON DELETE RESTRICT
      );
CREATE TABLE artifact_repository_promotions (
        promotion_id TEXT PRIMARY KEY,
        repository_path TEXT NOT NULL,
        target_path TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        authorization_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE VIRTUAL TABLE artifact_search_fts USING fts5(
  artifact_id UNINDEXED, project_id UNINDEXED, title, summary, kind, category_path,
  tags, aliases, keywords, body UNINDEXED, tokenize='unicode61 remove_diacritics 2');
CREATE TABLE artifact_search_rows (
      artifact_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL UNIQUE
    );
CREATE TABLE artifact_session_publish_operations (
        actor_scope_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        logical_session_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        operation_status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL,
        PRIMARY KEY(actor_scope_id,idempotency_key),
        UNIQUE(artifact_id,version),
        FOREIGN KEY(logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT,
        FOREIGN KEY(artifact_id,version) REFERENCES artifact_versions(artifact_id,version) ON DELETE RESTRICT,
        FOREIGN KEY(reference_id) REFERENCES artifact_references(reference_id) ON DELETE RESTRICT
      );
CREATE TABLE artifact_storage_audit_events (
        audit_id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE (action, storage_key)
      );
CREATE TABLE artifact_turn_read_usage (
        logical_session_id TEXT NOT NULL,
        provider_binding_id TEXT NOT NULL,
        turn_execution_id TEXT NOT NULL,
        unique_bytes INTEGER NOT NULL DEFAULT 0,
        unique_pages INTEGER NOT NULL DEFAULT 0,
        resource_version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (logical_session_id, provider_binding_id, turn_execution_id)
      );
CREATE TABLE artifact_versions (
        artifact_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'text/markdown',
        storage_key TEXT,
        source_session_id TEXT,
        source_event_id TEXT,
        supersedes_version INTEGER,
        approval_status TEXT NOT NULL DEFAULT 'approved'
          CHECK (approval_status IN ('draft', 'approved', 'rejected')),
        created_by_actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (artifact_id, version),
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id, supersedes_version)
          REFERENCES artifact_versions(artifact_id, version) ON DELETE RESTRICT
      );
CREATE TABLE automation_notification_clock (
        id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL
      );
CREATE TABLE automation_notification_feed (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
        environment TEXT NOT NULL, created_at TEXT NOT NULL, body_json TEXT NOT NULL
      );
CREATE TABLE child_artifact_sweep (
        artifact_id TEXT PRIMARY KEY REFERENCES artifacts(artifact_id) ON DELETE CASCADE, last_error TEXT
      );
CREATE TABLE child_delivery_interruptions(
      operation_id TEXT NOT NULL,effect_id TEXT NOT NULL REFERENCES coordination_effect_queue(outbox_id) ON DELETE CASCADE,
      last_error TEXT, PRIMARY KEY(operation_id,effect_id));
CREATE TABLE child_progress_attention (
    owner_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, reason TEXT NOT NULL,
    state TEXT NOT NULL, notice_id TEXT NOT NULL, title TEXT NOT NULL, occurred_at TEXT NOT NULL
  );
CREATE TABLE child_progress_resolved_notices (
    notice_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, resolved_at TEXT NOT NULL
  );
CREATE TABLE child_startup_worktree_intents (
    startup_id TEXT NOT NULL, target_path TEXT NOT NULL, branch_name TEXT NOT NULL,
    parent_path TEXT NOT NULL, repository_id TEXT NOT NULL,
    PRIMARY KEY(startup_id,target_path)
  );
CREATE TABLE collab_reputation_cache (
        entry_id TEXT PRIMARY KEY,
        trust_score REAL NOT NULL DEFAULT 0.5,
        sample_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
CREATE TABLE collaborator_registry (
        entry_type TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        capability_tags_json TEXT NOT NULL DEFAULT '[]',
        description TEXT NOT NULL DEFAULT '',
        availability TEXT NOT NULL DEFAULT 'idle',
        trust_score REAL NOT NULL DEFAULT 0.5,
        policy_json TEXT NOT NULL DEFAULT '{}',
        endpoint_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (entry_type, entry_id)
      );
CREATE TABLE conversation_search_checkpoint_v1 (id INTEGER PRIMARY KEY CHECK(id=1), last_row INTEGER NOT NULL, ready INTEGER NOT NULL);
CREATE VIRTUAL TABLE conversation_search_v1 USING fts5(text, tokenize='trigram');
CREATE TABLE coordination_decisions (
    decision_id TEXT PRIMARY KEY,main_session_id TEXT NOT NULL,plan_id TEXT REFERENCES execution_checklist_plans(plan_id) ON DELETE CASCADE,
    topic_key TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
    body_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    UNIQUE(main_session_id,topic_key)
  );
CREATE TABLE coordination_effect_queue(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
CREATE TABLE coordination_effect_receipts(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
CREATE TABLE coordination_result_receipts (
    recipient_session_id TEXT NOT NULL, execution_session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL, final_message_id TEXT NOT NULL, dispatch_id TEXT NOT NULL,
    mailbox_message_id TEXT NOT NULL, channel_message_id TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY(recipient_session_id,execution_session_id,turn_id,final_message_id)
  );
CREATE TABLE coordination_shadow_reports (
    report_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL,
    shadow_session_id TEXT NOT NULL, source_turn_id TEXT NOT NULL,
    requirement_revision INTEGER NOT NULL, body TEXT NOT NULL,
    decision_json TEXT, created_at TEXT NOT NULL,
    UNIQUE(shadow_session_id,source_turn_id)
  );
CREATE TABLE coordination_shadow_requests (
    request_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL, source_turn_id TEXT NOT NULL,
    body TEXT NOT NULL, source_json TEXT NOT NULL, mailbox_message_id TEXT,
    created_at TEXT NOT NULL, UNIQUE(main_session_id,source_turn_id)
  );
CREATE TABLE coordination_waits(effect_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
          owner TEXT NOT NULL,condition TEXT NOT NULL,subject TEXT NOT NULL,resource TEXT NOT NULL);
CREATE TABLE data_migrations (
        migration_id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
CREATE TABLE deleted_user_messages (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY(session_id, message_id)
      );
CREATE TABLE erased_provider_event_bindings(binding_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE erased_session_ids(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE execution_checklist_runtime (
    plan_id TEXT PRIMARY KEY REFERENCES execution_checklist_plans(plan_id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL DEFAULT 'idle',generation INTEGER NOT NULL DEFAULT 0,
    responsible_session_id TEXT NOT NULL,operation_id TEXT,body_json TEXT NOT NULL,updated_at TEXT NOT NULL
  );
CREATE TABLE execution_checklist_waits (
    plan_id TEXT NOT NULL REFERENCES execution_checklist_plans(plan_id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,body_json TEXT NOT NULL,
    PRIMARY KEY(plan_id,step_id)
  );
CREATE TABLE execution_plan_batches (
    batch_id TEXT PRIMARY KEY REFERENCES coordination_progress_batches(batch_id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL REFERENCES execution_checklist_plans(plan_id) ON DELETE CASCADE
  );
CREATE TABLE feishu_bindings (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        chat_id TEXT,
        tenant_key TEXT,
        verified_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(bot_id, open_id),
        FOREIGN KEY (bot_id) REFERENCES feishu_bots(id) ON DELETE CASCADE
      );
CREATE TABLE feishu_bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        profile TEXT NOT NULL UNIQUE,
        app_id TEXT,
        brand TEXT NOT NULL DEFAULT 'feishu',
        managed_profile INTEGER NOT NULL DEFAULT 0,
        remote_name TEXT,
        remote_avatar_url TEXT,
        remote_open_id TEXT,
        remote_activate_status INTEGER,
        transport_type TEXT NOT NULL DEFAULT 'lark-cli',
        enabled INTEGER NOT NULL DEFAULT 0,
        connection_status TEXT NOT NULL DEFAULT 'disabled',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE feishu_delivered_items (
        assignment_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        delivered_at TEXT NOT NULL,
        PRIMARY KEY (assignment_id, item_id),
        FOREIGN KEY (assignment_id) REFERENCES feishu_session_assignments(id) ON DELETE CASCADE
      );
CREATE TABLE feishu_inbound_events (
        event_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
CREATE TABLE feishu_pairing_codes (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (bot_id) REFERENCES feishu_bots(id) ON DELETE CASCADE
      );
CREATE TABLE feishu_session_assignments (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL UNIQUE,
        binding_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        assigned_at TEXT NOT NULL,
        last_event_sequence INTEGER NOT NULL DEFAULT 0,
        delivery_initialized INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (bot_id) REFERENCES feishu_bots(id) ON DELETE CASCADE,
        FOREIGN KEY (binding_id) REFERENCES feishu_bindings(id) ON DELETE CASCADE
      );
CREATE TABLE git_repositories (
        repository_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL UNIQUE,
        common_git_dir TEXT NOT NULL UNIQUE,
        discovered_at TEXT NOT NULL,
        last_validated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );
CREATE TABLE git_worktrees (
        worktree_id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        path TEXT NOT NULL,
        canonical_path TEXT,
        git_dir TEXT,
        is_main INTEGER NOT NULL DEFAULT 0,
        availability TEXT NOT NULL
          CHECK (availability IN ('available', 'missing', 'invalid', 'permissionDenied')),
        head_oid TEXT,
        branch_ref TEXT,
        branch_name TEXT,
        detached INTEGER NOT NULL DEFAULT 0,
        locked INTEGER NOT NULL DEFAULT 0,
        lock_reason TEXT,
        prunable INTEGER NOT NULL DEFAULT 0,
        prune_reason TEXT,
        inventory_version TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        dedicated INTEGER NOT NULL DEFAULT 0,
        created_by_startup_operation_id TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1,
        raw_json TEXT NOT NULL DEFAULT '{}',
        FOREIGN KEY (repository_id) REFERENCES git_repositories(repository_id) ON DELETE CASCADE
      );
CREATE TABLE host_effect_outbox(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
CREATE TABLE inbox_owner_bindings(owner TEXT NOT NULL,binding_id TEXT NOT NULL,
    PRIMARY KEY(owner,binding_id)) WITHOUT ROWID;
CREATE TABLE legacy_history_repair_items (
        session_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        inserted_at TEXT NOT NULL,
        PRIMARY KEY (session_id, item_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE legacy_history_repairs (
        session_id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        binding_id TEXT,
        provider_session_id TEXT,
        status TEXT NOT NULL
          CHECK (status IN ('imported', 'no_history', 'unsupported', 'unavailable', 'failed', 'conflict', 'rolled_back')),
        source_item_count INTEGER NOT NULL DEFAULT 0,
        imported_item_count INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        failure_code TEXT,
        failure_message TEXT,
        first_attempted_at TEXT NOT NULL,
        last_attempted_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE legacy_mailbox_items(
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY(session_id,item_id)) WITHOUT ROWID;
CREATE TABLE mcp_cleanup_queue (
    cleanup_kind TEXT NOT NULL CHECK (cleanup_kind IN ('package_path', 'credential_ref')),
    target TEXT NOT NULL,
    server_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cleanup_kind, target)
  );
CREATE TABLE mcp_runtime_events (
    event_id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL,
    agent_id TEXT,
    provider_id TEXT,
    logical_session_id TEXT,
    provider_binding_id TEXT,
    stage TEXT NOT NULL CHECK (stage IN ('tools-list', 'tool-call')),
    status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
    error_code TEXT,
    tool_name TEXT,
    tool_count INTEGER,
    created_at TEXT NOT NULL
  );
CREATE TABLE mcp_server_package_versions (
    server_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    transport TEXT NOT NULL,
    command TEXT,
    args_json TEXT NOT NULL,
    cwd TEXT,
    tool_count INTEGER NOT NULL,
    verified_at TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_locator TEXT,
    source_revision TEXT,
    package_root TEXT NOT NULL,
    package_hash TEXT NOT NULL,
    descriptor_path TEXT,
    credential_ref TEXT,
    credential_names_json TEXT NOT NULL DEFAULT '[]',
    retained_at TEXT NOT NULL,
    PRIMARY KEY (server_id, revision),
    FOREIGN KEY (server_id) REFERENCES mcp_server_registry(server_id) ON DELETE CASCADE
  );
CREATE TABLE mcp_server_registry (
      server_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      transport TEXT NOT NULL CHECK (transport IN ('http', 'sse', 'stdio')),
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      cwd TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      tool_count INTEGER NOT NULL,
      verified_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , last_checked_at TEXT, last_check_status TEXT NOT NULL DEFAULT 'available', last_error_code TEXT, observed_tool_names_json TEXT NOT NULL DEFAULT '[]', source_kind TEXT NOT NULL DEFAULT 'direct', source_locator TEXT, source_revision TEXT, package_root TEXT, package_hash TEXT, descriptor_path TEXT, runtime_profile TEXT, config_revision INTEGER NOT NULL DEFAULT 1, credential_ref TEXT, credential_names_json TEXT NOT NULL DEFAULT '[]', install_request_id TEXT);
CREATE TABLE memory_audit (
        id TEXT PRIMARY KEY,
        memory_id TEXT,
        action TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        reason TEXT,
        before_json TEXT,
        after_json TEXT,
        rollback_of TEXT,
        created_at TEXT NOT NULL
      );
CREATE TABLE memory_backfill_progress (
        session_id TEXT PRIMARY KEY,
        last_event_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE memory_dispatch_audits (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, delivery_id TEXT, attempt INTEGER,
      snapshot_id TEXT NOT NULL, phase TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL,
      scope TEXT NOT NULL, diagnostics TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1, touched INTEGER NOT NULL DEFAULT 0);
CREATE TABLE memory_dispatch_snapshots (
    id TEXT PRIMARY KEY, manifest TEXT NOT NULL, indexed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE memory_embeddings (
        memory_id TEXT PRIMARY KEY,
        vector TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
      );
CREATE TABLE memory_extraction_daily_budget (
        day TEXT PRIMARY KEY,
        calls INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE memory_extraction_jobs (
        session_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_error TEXT, history_after_sequence INTEGER, history_through_sequence INTEGER,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE memory_extraction_metadata (
        key TEXT PRIMARY KEY
      );
CREATE TABLE memory_extraction_progress (
        session_id TEXT PRIMARY KEY,
        last_event_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE memory_message_sequences(
      session_id TEXT NOT NULL, sequence INTEGER NOT NULL, PRIMARY KEY(session_id,sequence)) WITHOUT ROWID;
CREATE TABLE memory_message_sources (
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, memory_id TEXT NOT NULL, event_sequence INTEGER NOT NULL,
    PRIMARY KEY(session_id, item_id, memory_id),
    FOREIGN KEY(session_id, item_id) REFERENCES session_items(session_id,id) ON DELETE CASCADE,
    FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
  );
CREATE TABLE memory_preference_rules(id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,rule_json TEXT NOT NULL);
CREATE TABLE memory_preference_terms(owner_type TEXT,owner_id TEXT,term TEXT,id TEXT REFERENCES memory_preference_rules(id) ON DELETE CASCADE,
      PRIMARY KEY(owner_type,owner_id,term,id)) WITHOUT ROWID;
CREATE TABLE memory_recall_audit (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        phase TEXT NOT NULL,
        mode TEXT NOT NULL,
        reason TEXT NOT NULL,
        scope_json TEXT NOT NULL DEFAULT '{}',
        candidate_ids_json TEXT NOT NULL DEFAULT '[]',
        selected_ids_json TEXT NOT NULL DEFAULT '[]',
        diagnostics_json TEXT NOT NULL DEFAULT '{}',
        injection_status TEXT,
        created_at TEXT NOT NULL
      , entry_set_id TEXT);
CREATE TABLE "memory_recall_audit_entries" (
    audit_id TEXT NOT NULL, role TEXT NOT NULL, memory_id TEXT NOT NULL, position INTEGER NOT NULL, revision INTEGER,
    PRIMARY KEY(audit_id, role, memory_id)) WITHOUT ROWID;
CREATE TABLE memory_remember_operations (
        session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        project_id TEXT,
        memory_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, idempotency_key),
        UNIQUE (memory_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
      );
CREATE TABLE "memory_versions" (
    memory_id TEXT NOT NULL, revision INTEGER NOT NULL, delta_json TEXT NOT NULL, observed_at TEXT NOT NULL,
    PRIMARY KEY(memory_id, revision)) WITHOUT ROWID;
CREATE TABLE message_deliveries (
      delivery_id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      routing_version INTEGER NOT NULL,
      provider_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      -- Binary delivery state: accepted has a Provider turn/receipt,
      -- failed has neither. The old delivery_unknown was a third state
      -- that never settled and blocked Worktree sync forever; B3 removes it.
      status TEXT NOT NULL CHECK (status IN (
        'queued', 'dispatching', 'accepted', 'processing', 'completed',
        'failed', 'cancelled'
      )),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      provider_turn_id TEXT,
      last_attempt_at TEXT,
      provider_acknowledged_at TEXT,
      last_error TEXT,
      source_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, pending_provider_turn_id TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE migration_row_progress(id TEXT PRIMARY KEY,last_row INTEGER NOT NULL);
CREATE TABLE outbox_routes(seq INTEGER PRIMARY KEY AUTOINCREMENT,
    outbox_id TEXT NOT NULL UNIQUE,session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,bucket INTEGER NOT NULL);
CREATE TABLE pending_user_messages (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL, sort_priority INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(session_id,operation_id)
    ) WITHOUT ROWID;
CREATE TABLE platform_admin_confirmations (
        confirmation_id TEXT PRIMARY KEY,
        actor_session_id TEXT NOT NULL,
        operation_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'consumed', 'rejected')),
        created_at TEXT NOT NULL,
        confirmed_at TEXT,
        consumed_at TEXT,
        FOREIGN KEY (actor_session_id) REFERENCES sessions(id) ON DELETE RESTRICT
      );
CREATE TABLE platform_admin_operations (
        operation_id TEXT PRIMARY KEY,
        actor_session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        target_version TEXT,
        idempotency_key TEXT,
        request_digest TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (actor_session_id, idempotency_key),
        FOREIGN KEY (actor_session_id) REFERENCES sessions(id) ON DELETE RESTRICT
      );
CREATE TABLE product_event_outbox(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
CREATE TABLE project_branch_changes (
        operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        repository_id TEXT NOT NULL, branch_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(project_id), UNIQUE(repository_id,branch_name)
      );
CREATE TABLE project_contributors (
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'contributor' CHECK (role IN ('contributor')),
        is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, agent_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE RESTRICT
      );
CREATE TABLE project_git_bindings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        repository_id TEXT NOT NULL REFERENCES git_repositories(repository_id) ON DELETE RESTRICT,
        worktree_id TEXT UNIQUE REFERENCES git_worktrees(worktree_id) ON DELETE RESTRICT,
        maintenance_ref TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('ready','unavailable','switching')),
        CHECK (state != 'ready' OR (worktree_id IS NOT NULL AND maintenance_ref IS NOT NULL)),
        UNIQUE(repository_id, maintenance_ref)
      );
CREATE TABLE project_session_startup_audit (
        audit_id TEXT PRIMARY KEY,
        startup_operation_id TEXT NOT NULL,
        event TEXT NOT NULL,
        actor_logical_session_id TEXT,
        correlation_id TEXT NOT NULL,
        previous_resource_version INTEGER,
        resource_version INTEGER NOT NULL,
        binding_generation INTEGER,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (startup_operation_id) REFERENCES project_session_startup_operations(startup_operation_id) ON DELETE RESTRICT
      );
CREATE TABLE project_session_startup_receipts (
        startup_operation_id TEXT PRIMARY KEY,
        provider_binding_id TEXT NOT NULL,
        binding_generation INTEGER NOT NULL,
        receipt_schema_version INTEGER NOT NULL CHECK (receipt_schema_version=2),
        receipt_hash TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resource_version INTEGER NOT NULL,
        FOREIGN KEY (startup_operation_id) REFERENCES project_session_startup_operations(startup_operation_id) ON DELETE RESTRICT,
        FOREIGN KEY (provider_binding_id) REFERENCES project_session_startup_bindings(provider_binding_id) ON DELETE RESTRICT
      );
CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        avatar_path TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
        profile TEXT NOT NULL DEFAULT 'general' CHECK (profile IN ('general', 'software', 'office', 'data', 'design')),
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE RESTRICT
      );
CREATE TABLE provider_binding_cursors (
      binding_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      routing_version INTEGER NOT NULL,
      last_provider_sequence INTEGER,
      last_provider_event_id TEXT,
      resume_token TEXT,
      connection_status TEXT NOT NULL DEFAULT 'disconnected'
        CHECK (connection_status IN ('connected', 'reconnecting', 'disconnected')),
      sync_health TEXT NOT NULL DEFAULT 'healthy'
        CHECK (sync_health IN ('healthy', 'gap', 'degraded')),
      gap_expected_sequence INTEGER,
      gap_received_sequence INTEGER,
      last_connected_at TEXT,
      updated_at TEXT NOT NULL
    );
CREATE TABLE provider_event_inbox (
      provider_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      provider_event_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      logical_session_id TEXT,
      session_id TEXT,
      routing_version INTEGER NOT NULL,
      provider_sequence INTEGER,
      turn_id TEXT,
      item_id TEXT,
      event_type TEXT NOT NULL,
      occurred_at TEXT,
      received_at TEXT NOT NULL,
      raw_payload_json TEXT NOT NULL,
      normalized_event_json TEXT NOT NULL,
      event_fingerprint TEXT,
      status TEXT NOT NULL CHECK (status IN ('received', 'applied', 'quarantined', 'failed')),
      failure_code TEXT,
      failure_message TEXT,
      applied_at TEXT,
      PRIMARY KEY (provider_id, provider_session_id, provider_event_id)
    );
CREATE TABLE provider_model_usage_snapshots (
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      account_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, model_id)
    );
CREATE TABLE provider_terminal_outbox(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
CREATE TABLE provider_thread_bindings (
        provider_thread_id TEXT PRIMARY KEY,
        binding_id TEXT,
        provider_id TEXT,
        provider_session_id TEXT,
        logical_session_id TEXT NOT NULL,
        worktree_id TEXT,
        bound_cwd TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_binding_id TEXT,
        forked_at_turn_id TEXT,
        instruction_sources_json TEXT NOT NULL DEFAULT '[]',
        permission_snapshot_json TEXT NOT NULL DEFAULT '{}',
        provider_metadata_json TEXT NOT NULL DEFAULT '{}',
        routing_version INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL
          CHECK (state IN ('active', 'superseded', 'invalid', 'orphaned')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, binding_generation INTEGER NOT NULL DEFAULT 1, capability_revision TEXT NOT NULL DEFAULT 'legacy:unknown',
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (worktree_id) REFERENCES git_worktrees(worktree_id) ON DELETE SET NULL,
        FOREIGN KEY (parent_thread_id) REFERENCES provider_thread_bindings(provider_thread_id) ON DELETE SET NULL
      );
CREATE TABLE provider_thread_lineage (
        child_thread_id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        logical_session_id TEXT NOT NULL,
        transition_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (child_thread_id) REFERENCES provider_thread_bindings(provider_thread_id) ON DELETE CASCADE,
        FOREIGN KEY (parent_thread_id) REFERENCES provider_thread_bindings(provider_thread_id) ON DELETE RESTRICT,
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
      );
CREATE TABLE quick_message_build_v1 (
      id INTEGER PRIMARY KEY CHECK(id=1), last_row INTEGER NOT NULL DEFAULT 0,
      high_row INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0, common_revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE quick_message_contributions_v1 (
      source_row INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE quick_message_revisions_v1(session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
CREATE TABLE quick_message_stats_v1 (
      session_id TEXT NOT NULL, text TEXT NOT NULL, count INTEGER NOT NULL, last_at TEXT NOT NULL,
      PRIMARY KEY(session_id,text));
CREATE TABLE runtime_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
CREATE TABLE scene_command_previews (
      preview_token TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      session_id TEXT,
      command_json TEXT NOT NULL,
      command_hash TEXT NOT NULL,
      expected_instance_revision INTEGER NOT NULL,
      preview_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE
    );
CREATE TABLE scene_command_receipts (
      instance_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, idempotency_key),
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE
    );
CREATE TABLE scene_instances (
      instance_id TEXT PRIMARY KEY,
      owner_scope TEXT NOT NULL,
      template_id TEXT NOT NULL,
      template_version INTEGER NOT NULL,
      name TEXT NOT NULL,
      timezone TEXT NOT NULL,
      unit_preferences_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active',
      instance_revision INTEGER NOT NULL DEFAULT 0,
      resource_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (template_id, template_version)
        REFERENCES scene_template_versions(template_id, version)
    );
CREATE TABLE scene_mutations (
      mutation_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      instance_revision INTEGER NOT NULL,
      source_session_id TEXT,
      source_kind TEXT NOT NULL,
      command_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE,
      UNIQUE (instance_id, instance_revision)
    );
CREATE TABLE scene_records (
      instance_id TEXT NOT NULL,
      record_id TEXT NOT NULL,
      record_type TEXT NOT NULL,
      data_json TEXT NOT NULL,
      record_version INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, record_id),
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE
    );
CREATE TABLE scene_session_bindings (
      instance_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, session_id),
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE scene_template_versions (
      template_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (template_id, version)
    );
CREATE TABLE scene_views (
      instance_id TEXT NOT NULL,
      view_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (instance_id, view_id),
      FOREIGN KEY (instance_id) REFERENCES scene_instances(instance_id) ON DELETE CASCADE
    );
CREATE TABLE scheduled_timeline_backfill(event_id TEXT UNIQUE);
CREATE TABLE service_consumers (
        service_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (service_id, agent_id),
        FOREIGN KEY (service_id) REFERENCES services(service_id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE
      );
CREATE TABLE services (
        service_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        role_id TEXT,
        current_version TEXT,
        status TEXT NOT NULL DEFAULT 'unknown'
          CHECK (status IN ('unknown', 'stopped', 'starting', 'running', 'degraded', 'failed', 'inactive')),
        endpoint TEXT,
        repository_root TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (role_id) REFERENCES agents(agent_id) ON DELETE SET NULL
      );
CREATE TABLE session_ability_activations (
        logical_session_id TEXT PRIMARY KEY,
        enabled_skills_json TEXT NOT NULL DEFAULT '[]',
        enabled_mcps_json TEXT NOT NULL DEFAULT '[]'
      );
CREATE TABLE session_ability_preference_receipts (
        logical_session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        input_json TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (logical_session_id, request_id)
      );
CREATE TABLE session_ability_preferences (
        logical_session_id TEXT PRIMARY KEY,
        disabled_skills_json TEXT NOT NULL DEFAULT '[]',
        disabled_mcps_json TEXT NOT NULL DEFAULT '[]',
        resource_version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
CREATE TABLE session_active_tools (
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_def_json TEXT NOT NULL DEFAULT '{}',
        registered_at TEXT NOT NULL,
        PRIMARY KEY (session_id, tool_name)
      );
CREATE TABLE session_capability_grants (
        session_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        granted_by_session_id TEXT,
        revoked_at TEXT,
        PRIMARY KEY (session_id, capability),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE session_collaboration_batch_items (
    batch_id TEXT NOT NULL REFERENCES session_collaboration_batches(batch_id),
    delivery_id TEXT NOT NULL UNIQUE REFERENCES session_collaboration_deliveries(delivery_id),
    batch_order INTEGER NOT NULL,
    PRIMARY KEY(batch_id, batch_order)
  );
CREATE TABLE session_collaboration_batches (
    batch_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE REFERENCES agent_operations(operation_id),
    channel_id TEXT NOT NULL REFERENCES session_collaboration_channels(channel_id),
    recipient_session_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('prepared','dispatching','accepted','unknown','failed')),
    target_turn_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
CREATE TABLE session_collaboration_channel_authorizations (
        authorization_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        channel_id TEXT,
        requesting_session_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('confirmed', 'rejected', 'revoked')),
        evidence_json TEXT NOT NULL DEFAULT '{}',
        decided_at TEXT NOT NULL,
        FOREIGN KEY (request_id) REFERENCES session_collaboration_channel_requests(request_id) ON DELETE RESTRICT,
        FOREIGN KEY (channel_id) REFERENCES session_collaboration_channels(channel_id) ON DELETE RESTRICT
      );
CREATE TABLE session_collaboration_channel_requests (
        request_id TEXT PRIMARY KEY,
        channel_id TEXT,
        requesting_session_id TEXT NOT NULL,
        requested_recipient_session_id TEXT,
        request_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'confirmed', 'rejected', 'failed')),
        idempotency_key TEXT NOT NULL,
        first_message_id TEXT,
        failure_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE (requesting_session_id, idempotency_key),
        FOREIGN KEY (channel_id) REFERENCES session_collaboration_channels(channel_id) ON DELETE SET NULL
      );
CREATE TABLE session_collaboration_channels (
        channel_id TEXT PRIMARY KEY,
        session_a_id TEXT NOT NULL,
        session_b_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_authorization'
          CHECK (status IN ('pending_authorization', 'active', 'revoked', 'legacy_unresolved')),
        requested_by_session_id TEXT NOT NULL,
        authorized_at TEXT,
        revoked_at TEXT,
        revocation_reason TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (session_a_id < session_b_id),
        CHECK (requested_by_session_id IN (session_a_id, session_b_id))
      );
CREATE TABLE session_collaboration_deliveries (
        delivery_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        recipient_session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'queued', 'delivering', 'delivered', 'failed')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at TEXT,
        delivered_at TEXT,
        target_turn_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (message_id) REFERENCES session_collaboration_messages(message_id) ON DELETE CASCADE
      );
CREATE TABLE session_collaboration_message_order (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL UNIQUE REFERENCES session_collaboration_messages(message_id) ON DELETE CASCADE
  );
CREATE TABLE session_collaboration_messages (
        message_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender_session_id TEXT NOT NULL,
        recipient_session_id TEXT NOT NULL,
        message_kind TEXT NOT NULL DEFAULT 'message'
          CHECK (message_kind IN ('message', 'question', 'update')),
        body TEXT NOT NULL,
        in_reply_to_message_id TEXT,
        resource_context_json TEXT NOT NULL DEFAULT '{}',
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL, delivery_intent TEXT NOT NULL DEFAULT 'action_required', sender_operation_id TEXT, sender_turn_id TEXT, sender_provider_session_id TEXT, sender_binding_id TEXT,
        UNIQUE (sender_session_id, idempotency_key),
        FOREIGN KEY (channel_id) REFERENCES session_collaboration_channels(channel_id) ON DELETE RESTRICT,
        FOREIGN KEY (in_reply_to_message_id) REFERENCES session_collaboration_messages(message_id) ON DELETE SET NULL
      );
CREATE TABLE session_context_references (
        reference_id TEXT PRIMARY KEY,
        owner_session_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        target_id TEXT,
        locator TEXT,
        display_name TEXT NOT NULL,
        inclusion_mode TEXT NOT NULL DEFAULT 'default',
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        status TEXT NOT NULL DEFAULT 'available',
        snapshot_title TEXT,
        snapshot_text TEXT,
        snapshot_at TEXT,
        content_hash TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (owner_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        UNIQUE(owner_session_id, target_type, target_key)
      );
CREATE TABLE session_context_usage_snapshots (
      session_id TEXT PRIMARY KEY,
      binding_id TEXT,
      routing_version INTEGER,
      provider_id TEXT NOT NULL,
      model_id TEXT,
      context_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE session_erasure_observations(session_id TEXT NOT NULL,turn_execution_id TEXT NOT NULL,PRIMARY KEY(session_id,turn_execution_id)) WITHOUT ROWID;
CREATE TABLE session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        logical_session_id TEXT,
        event_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        source_json TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        storage_version INTEGER NOT NULL DEFAULT 1,
        has_agent_message INTEGER NOT NULL DEFAULT 0 CHECK (has_agent_message IN (0, 1)),
        created_at TEXT NOT NULL, log_id TEXT, producer TEXT, surface INTEGER NOT NULL DEFAULT 0, source_event_seqs_json TEXT, call_id TEXT,
        UNIQUE(session_id, sequence)
      );
CREATE TABLE session_execution_plan_state (
        session_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        plan_key TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, binding_id, plan_key),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE session_formal_messages (
      event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE session_item_archive_v1 (
        session_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        archived_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (session_id, item_id)
      );
CREATE TABLE session_items (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        turn_status TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        options_json TEXT,
        raw_metadata_json TEXT,
        binding_id TEXT,
        presentation_role TEXT,
        presentation_text TEXT,
        status TEXT,
        created_at TEXT NOT NULL, logical_session_id TEXT, queue_visibility INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE session_latest_memory_hits(
    session_id TEXT NOT NULL,memory_id TEXT NOT NULL,audit_id TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(session_id,memory_id)) WITHOUT ROWID;
CREATE TABLE session_logs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE TABLE session_mailbox_messages (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL UNIQUE,
    recipient_session_id TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK(source_type IN ('channel','automation','background','system')),
    source_id TEXT NOT NULL,
    channel_delivery_id TEXT UNIQUE REFERENCES session_collaboration_deliveries(delivery_id),
    operation_id TEXT UNIQUE REFERENCES agent_operations(operation_id),
    body TEXT,
    intent TEXT NOT NULL DEFAULT 'action_required',
    priority INTEGER NOT NULL DEFAULT 50,
    authorization_json TEXT NOT NULL DEFAULT '{}',
    disposition TEXT NOT NULL DEFAULT 'pending' CHECK(disposition IN ('pending','ignored','adopted','withdrawn')),
    manual_requested INTEGER NOT NULL DEFAULT 0,
    read_at TEXT,
    adopted_turn_id TEXT,
    adopted_binding_id TEXT,
    adopted_provider_session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
CREATE TABLE session_mailbox_pending_operations (
    message_id TEXT PRIMARY KEY REFERENCES session_mailbox_messages(message_id) ON DELETE CASCADE,
    descriptor_json TEXT NOT NULL
  );
CREATE TABLE session_mailbox_settings (
    recipient_session_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
CREATE TABLE session_memory_topics (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        profile_json TEXT NOT NULL DEFAULT '{}',
        message_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
CREATE TABLE session_message_queues (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      paused INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0, pending_count INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
CREATE TABLE session_read_receipts (
        session_id TEXT PRIMARY KEY,
        last_read_agent_message_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE session_recovery_attempts (
      attempt_id TEXT PRIMARY KEY,
      logical_session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'frozen', 'replacement_created', 'replaying', 'validated', 'committed',
        'cancel_requested', 'cancelled', 'failed', 'manual_required'
      )),
      snapshot_json TEXT NOT NULL,
      manifest_json TEXT,
      manifest_hash TEXT,
      replacement_json TEXT,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      error_code TEXT,
      error_message TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE (logical_session_id, idempotency_key),
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
    );
CREATE TABLE session_recovery_binding_audit (
      audit_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE,
      logical_session_id TEXT NOT NULL,
      old_binding_id TEXT NOT NULL,
      new_binding_id TEXT NOT NULL,
      old_provider_session_id TEXT NOT NULL,
      new_provider_session_id TEXT NOT NULL,
      old_routing_version INTEGER NOT NULL,
      new_routing_version INTEGER NOT NULL,
      old_binding_generation INTEGER NOT NULL,
      new_binding_generation INTEGER NOT NULL,
      capability_revision TEXT NOT NULL,
      manifest_hash TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      FOREIGN KEY (attempt_id) REFERENCES session_recovery_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
    );
CREATE TABLE session_runtime_release_receipts (
        session_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        released_at TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
CREATE TABLE session_sync_changes (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      object_id TEXT NOT NULL,
      binding_id TEXT,
      PRIMARY KEY(session_id, revision)
    ) WITHOUT ROWID;
CREATE TABLE session_sync_summary_changes (
      project_id TEXT NOT NULL, revision INTEGER NOT NULL, session_id TEXT NOT NULL,
      PRIMARY KEY(project_id, revision)
    ) WITHOUT ROWID;
CREATE TABLE session_timeline_change_log (
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
      changed_at TEXT NOT NULL,
      PRIMARY KEY (session_id, revision),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE session_timeline_revisions (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE session_tool_catalog_materializations (
        logical_session_id TEXT NOT NULL,
        provider_binding_id TEXT NOT NULL,
        desired_version TEXT NOT NULL,
        applied_version TEXT,
        desired_catalog_version TEXT NOT NULL,
        applied_catalog_version TEXT,
        desired_domains_json TEXT NOT NULL DEFAULT '[]',
        applied_domains_json TEXT NOT NULL DEFAULT '[]',
        exposure_plan_json TEXT NOT NULL DEFAULT '{}',
        provider_receipt_json TEXT,
        status TEXT NOT NULL
          CHECK (status IN ('uninitialized', 'stale', 'refreshing', 'applied', 'error', 'canceled')),
        attempt INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        last_error_summary TEXT,
        refresh_requested_at TEXT,
        refresh_started_at TEXT,
        applied_at TEXT,
        resource_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (logical_session_id, provider_binding_id),
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE
      );
CREATE TABLE session_turns (
      session_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      routing_version INTEGER NOT NULL,
      turn_id TEXT NOT NULL,
      execution_status TEXT NOT NULL
        CHECK (execution_status IN ('idle', 'running', 'blocked', 'completed', 'failed', 'cancelled')),
      final_item_id TEXT,
      started_at TEXT,
      ended_at TEXT,
      last_provider_sequence INTEGER,
      failure_json TEXT,
      sync_health TEXT NOT NULL DEFAULT 'healthy'
        CHECK (sync_health IN ('healthy', 'gap', 'degraded')),
      updated_at TEXT NOT NULL, native_turn_id TEXT,
      PRIMARY KEY (session_id, binding_id, turn_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE session_usage_snapshots (
      session_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model TEXT,
      context_json TEXT,
      account_json TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE skill_deletion_operations (
      operation_id TEXT PRIMARY KEY,
      skill_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'cleanup_failed', 'database_failed', 'completed')),
      affected_agents_json TEXT NOT NULL DEFAULT '[]',
      active_sessions_json TEXT NOT NULL DEFAULT '[]',
      cleanup_json TEXT NOT NULL DEFAULT '[]',
      recovery_json TEXT NOT NULL DEFAULT '[]',
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
CREATE TABLE skill_install_operations (
    operation_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_json TEXT NOT NULL,
    status TEXT NOT NULL,
    skill_id TEXT,
    snapshot_json TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
CREATE TABLE skill_registry (
      skill_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL CHECK (source_type IN ('local', 'git')),
      source TEXT NOT NULL,
      source_subpath TEXT NOT NULL DEFAULT '',
      package_subpath TEXT NOT NULL DEFAULT '',
      mcp_descriptor_subpath TEXT NOT NULL DEFAULT '',
      package_discovery_method TEXT NOT NULL DEFAULT '',
      cache_path TEXT,
      manifest_name TEXT NOT NULL DEFAULT '',
      manifest_description TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , managed_package_path TEXT, managed_skill_subpath TEXT NOT NULL DEFAULT '', package_revision TEXT, package_hash TEXT, origin_kind TEXT);
CREATE TABLE skill_runtime_events (
      event_id TEXT PRIMARY KEY,
      stage TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('info', 'success', 'failed', 'denied')),
      error_code TEXT,
      reason TEXT NOT NULL DEFAULT '',
      skill_id TEXT,
      agent_id TEXT,
      session_id TEXT,
      provider_id TEXT,
      server_names_json TEXT NOT NULL DEFAULT '[]',
      tool_count INTEGER,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (skill_id) REFERENCES skill_registry(skill_id) ON DELETE SET NULL,
      FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE SET NULL
    );
CREATE TABLE skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        scenario TEXT NOT NULL DEFAULT '',
        trigger_condition TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        risk_level TEXT NOT NULL DEFAULT 'moderate',
        source_memory_id TEXT,
        source_agent_id TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (source_memory_id) REFERENCES memories(id) ON DELETE SET NULL
      );
CREATE TABLE ssh_workspace_connections (
      connection_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      host_identity TEXT NOT NULL,
      credential_ref TEXT NOT NULL,
      host_alias TEXT NOT NULL,
      host_key_alias TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE ssh_workspace_locations (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES ssh_workspace_connections(connection_id) ON DELETE RESTRICT,
      host_identity TEXT NOT NULL,
      remote_root_path TEXT NOT NULL,
      connection_state TEXT NOT NULL DEFAULT 'unknown' CHECK(connection_state IN ('unknown','connected','disconnected')),
      last_validated_at TEXT,
      UNIQUE(host_identity, remote_root_path)
    );
CREATE TABLE ssh_workspace_observations (
      workspace_id TEXT PRIMARY KEY REFERENCES ssh_workspace_locations(workspace_id) ON DELETE CASCADE,
      observed_at TEXT NOT NULL,
      inventory_json TEXT NOT NULL
    );
CREATE TABLE state_change_log (
      revision INTEGER PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
      changed_at TEXT NOT NULL
    );
CREATE TABLE state_sync_clock (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL
    );
CREATE TABLE store_write_receipts(
    request_id TEXT PRIMARY KEY,
    method TEXT NOT NULL,
    result_json TEXT,
    committed_at TEXT NOT NULL
  );
CREATE TABLE verification_budget_defaults (
    id INTEGER PRIMARY KEY CHECK(id=1), limit_count INTEGER NOT NULL CHECK(limit_count > 0)
  , enabled INTEGER NOT NULL DEFAULT 0);
CREATE TABLE verification_budget_extensions (
    instruction_id TEXT NOT NULL REFERENCES verification_budgets(instruction_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, amount INTEGER NOT NULL, resume INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(instruction_id,request_id)
  );
CREATE TABLE verification_budget_policies (
    session_id TEXT PRIMARY KEY REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0, limit_count INTEGER NOT NULL DEFAULT 3,
    revision INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'user');
CREATE TABLE workspace_transitions (
        transition_id TEXT PRIMARY KEY,
        logical_session_id TEXT NOT NULL,
        source_thread_id TEXT NOT NULL,
        target_worktree_id TEXT,
        target_cwd TEXT NOT NULL,
        transition_kind TEXT NOT NULL DEFAULT 'workspace'
          CHECK (transition_kind IN ('workspace', 'provider')),
        target_provider_id TEXT,
        source_routing_version INTEGER NOT NULL,
        last_completed_turn_id TEXT,
        new_thread_id TEXT,
        resume_goal_after_transition INTEGER NOT NULL DEFAULT 0,
        continuation_prompt TEXT,
        continuation_state TEXT NOT NULL DEFAULT 'none'
          CHECK (continuation_state IN ('none', 'pending', 'queued', 'running', 'completed', 'failed')),
        continuation_turn_id TEXT,
        handoff_turn_id TEXT,
        tool_confirmation_json TEXT,
        continuation_error TEXT,
        phase TEXT NOT NULL
          CHECK (phase IN (
            'waitingForTurn', 'preflighting', 'forking', 'validatingInstructions',
            'committingRoute', 'committed', 'failed'
          )),
        strategy TEXT NOT NULL DEFAULT 'fork'
          CHECK (strategy IN ('fork', 'handoff', 'settingsUpdate')),
        error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
        FOREIGN KEY (source_thread_id) REFERENCES provider_thread_bindings(provider_thread_id) ON DELETE RESTRICT,
        FOREIGN KEY (target_worktree_id) REFERENCES git_worktrees(worktree_id) ON DELETE RESTRICT
      );
CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('managedLocal', 'linkedLocal', 'cloud')),
        ownership TEXT NOT NULL CHECK (ownership IN ('corptieManaged', 'userManaged', 'externalManaged')),
        root_path TEXT,
        canonical_root_path TEXT UNIQUE,
        status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('pending', 'ready', 'unavailable')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE worktree_integration_jobs (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        plan_fingerprint TEXT NOT NULL,
        fingerprint_version INTEGER,
        idempotency_key TEXT,
        start_request_fingerprint TEXT,
        start_request_fingerprint_version INTEGER,
        details_json TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        confirmed_at TEXT,
        completed_at TEXT,
        FOREIGN KEY (repository_id) REFERENCES git_repositories(repository_id) ON DELETE RESTRICT
      );
CREATE TABLE store_write_receipt_owners(
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES store_write_receipts(request_id) ON DELETE CASCADE,
  PRIMARY KEY(owner_id, request_id)
) WITHOUT ROWID;
CREATE VIEW event_outbox AS SELECT outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at,rowid AS rowid FROM product_event_outbox UNION ALL SELECT outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at,rowid AS rowid FROM coordination_effect_queue UNION ALL SELECT outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at,rowid AS rowid FROM coordination_effect_receipts UNION ALL SELECT outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at,rowid AS rowid FROM provider_terminal_outbox UNION ALL SELECT outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at,rowid AS rowid FROM host_effect_outbox;
`;

export const baseObjects = `
CREATE INDEX agent_verification_continuation_source ON agent_operations(
    COALESCE(json_extract(source_json,'$.checklistContinuation.sourceOperationId'),
             json_extract(source_json,'$.verificationContinuation.sourceOperationId')));
CREATE INDEX artifact_delivery_source ON artifact_consumer_pins(source_part,kind,artifact_id);
CREATE INDEX artifact_pin_target ON artifact_consumer_pins(artifact_id,kind,source_id);
CREATE INDEX artifact_promotion_target ON artifact_repository_promotions(repository_path, target_path, content_hash);
CREATE INDEX artifact_storage_key_consumer ON artifact_versions(storage_key) WHERE storage_key IS NOT NULL;
CREATE INDEX channel_execution_result ON session_collaboration_messages(recipient_session_id,sender_operation_id,sender_turn_id);
CREATE INDEX child_attention_recent ON child_progress_attention(occurred_at);
CREATE INDEX child_attention_session ON child_progress_attention(session_id,state);
CREATE INDEX child_interruption_effect ON child_delivery_interruptions(effect_id);
CREATE INDEX child_resolved_recent ON child_progress_resolved_notices(resolved_at);
CREATE INDEX coordination_cleanup_lease ON coordination_effect_queue(
      json_extract(payload_json,'$.hostId'),json_extract(payload_json,'$.leaseUntil'))
      WHERE status='pending' AND event_type='child.delivery' AND json_extract(payload_json,'$.phase')='executing';
CREATE INDEX coordination_decision_pending ON coordination_decisions(main_session_id,status);
CREATE INDEX coordination_decision_plan ON coordination_decisions(plan_id,status);
CREATE INDEX coordination_effect_queue_ready ON coordination_effect_queue(created_at,outbox_id) WHERE status='pending';
CREATE INDEX coordination_effect_queue_topic ON coordination_effect_queue(topic,status,outbox_id);
CREATE INDEX coordination_effect_ready ON coordination_effect_queue(topic,event_type,created_at,outbox_id)
      WHERE status='pending' AND json_extract(payload_json,'$.phase')='pending';
CREATE INDEX coordination_effect_receipts_ready ON coordination_effect_receipts(created_at,outbox_id) WHERE status='pending';
CREATE INDEX coordination_effect_receipts_topic ON coordination_effect_receipts(topic,status,outbox_id);
CREATE INDEX coordination_shadow_report_main ON coordination_shadow_reports(main_session_id,created_at);
CREATE INDEX coordination_wait_owner ON coordination_waits(owner);
CREATE INDEX coordination_wait_subject ON coordination_waits(subject,condition);
CREATE INDEX execution_plan_batch_group ON execution_plan_batches(plan_id,batch_id);
CREATE INDEX execution_runtime_active ON execution_checklist_runtime(enabled,state,plan_id);
CREATE INDEX execution_runtime_operation ON execution_checklist_runtime(operation_id);
CREATE INDEX execution_wait_resource ON execution_checklist_waits(kind,resource_id);
CREATE INDEX host_effect_outbox_ready ON host_effect_outbox(created_at,outbox_id) WHERE status='pending';
CREATE INDEX host_effect_outbox_topic ON host_effect_outbox(topic,status,outbox_id);
CREATE INDEX idx_agent_creation_requests_agent
      ON agent_creation_requests(agent_id, created_at);
CREATE INDEX idx_agent_mcp_assignments_server
      ON agent_mcp_assignments(server_id);
CREATE UNIQUE INDEX idx_agent_operations_channel_delivery
      ON agent_operations(channel_delivery_id) WHERE channel_delivery_id IS NOT NULL;
CREATE INDEX idx_agent_operations_live
      ON agent_operations(operation_id) WHERE status IN ('queued', 'running');
CREATE INDEX idx_agent_operations_next
      ON agent_operations(agent_id, status, priority DESC, created_at ASC);
CREATE UNIQUE INDEX idx_agent_operations_one_running_per_session
      ON agent_operations(session_id) WHERE status = 'running';
CREATE INDEX idx_agent_operations_session_next
      ON agent_operations(session_id, status, priority DESC, created_at ASC);
CREATE INDEX idx_agent_operations_session_turn
      ON agent_operations(session_id, target_turn_id);
CREATE UNIQUE INDEX idx_agent_sessions_active_pair
      ON agent_sessions(agent_id, session_id) WHERE unbound_at IS NULL;
CREATE UNIQUE INDEX idx_agent_sessions_current_session
      ON agent_sessions(session_id) WHERE unbound_at IS NULL;
CREATE INDEX idx_agent_skill_links_skill ON agent_skill_links(skill_id);
CREATE INDEX idx_artifact_read_receipts_boundary ON artifact_read_receipts(logical_session_id,artifact_id,version,byte_offset,byte_length);
CREATE INDEX idx_artifact_versions_storage_key
      ON artifact_versions(storage_key)
      WHERE storage_key IS NOT NULL;
CREATE INDEX idx_automation_notification_environment
      ON automation_notification_feed(environment, sequence);
CREATE INDEX idx_automation_notification_retention
      ON automation_notification_feed(created_at);
CREATE INDEX idx_collaborator_availability
        ON collaborator_registry(entry_type, availability);
CREATE INDEX idx_delivery_active_session
      ON message_deliveries(session_id)
      WHERE status IN ('dispatching','accepted','processing');
CREATE UNIQUE INDEX idx_delivery_pending_turn
      ON message_deliveries(session_id,binding_id,pending_provider_turn_id)
      WHERE pending_provider_turn_id IS NOT NULL;
CREATE INDEX idx_delivery_provider_turn
      ON message_deliveries(session_id,binding_id,provider_turn_id,created_at DESC);
CREATE INDEX idx_dispatch_audit_delivery ON memory_dispatch_audits(delivery_id,attempt);
CREATE INDEX idx_dispatch_audit_session ON memory_dispatch_audits(session_id,phase,status);
CREATE INDEX idx_dispatch_audit_snapshot ON memory_dispatch_audits(snapshot_id);
CREATE INDEX idx_dispatch_audit_work ON memory_dispatch_audits(created_at) WHERE pending=1;
CREATE INDEX idx_feishu_pairing_bot
      ON feishu_pairing_codes(bot_id, expires_at);
CREATE INDEX idx_formal_message_time ON session_formal_messages(session_id, created_at DESC);
CREATE UNIQUE INDEX idx_git_worktrees_git_dir
      ON git_worktrees(repository_id, git_dir) WHERE git_dir IS NOT NULL;
CREATE INDEX idx_git_worktrees_repository
      ON git_worktrees(repository_id, availability, path);
CREATE INDEX idx_latest_memory_hits_audit ON session_latest_memory_hits(audit_id);
CREATE INDEX idx_latest_memory_hits_page ON session_latest_memory_hits(session_id,created_at DESC,memory_id);
CREATE INDEX idx_legacy_history_repairs_status
      ON legacy_history_repairs(status, last_attempted_at);
CREATE INDEX idx_mcp_runtime_events_server
    ON mcp_runtime_events(server_id, created_at DESC, event_id DESC);
CREATE UNIQUE INDEX idx_mcp_server_install_request
    ON mcp_server_registry(install_request_id) WHERE install_request_id IS NOT NULL;
CREATE INDEX idx_memory_audit_memory ON memory_audit(memory_id, created_at DESC);
CREATE INDEX idx_memory_extraction_jobs_queue
        ON memory_extraction_jobs(state, retry_at, created_at);
CREATE INDEX idx_memory_hits_entry_set ON memory_recall_audit(COALESCE(entry_set_id,id)) WHERE injection_status='provider_accepted';
CREATE INDEX idx_memory_message_sources_memory ON memory_message_sources(memory_id,session_id,item_id);
CREATE INDEX idx_memory_recall_entries_memory ON memory_recall_audit_entries(memory_id,audit_id) WHERE role='selected';
CREATE INDEX idx_memory_recall_session ON memory_recall_audit(session_id, created_at DESC);
CREATE INDEX idx_memory_recall_startup_phase
        ON memory_recall_audit(session_id, phase) WHERE phase = 'startup';
CREATE INDEX idx_memory_remember_operations_project
      ON memory_remember_operations(project_id, created_at DESC);
CREATE INDEX idx_message_deliveries_dispatch
    ON message_deliveries(status, created_at);
CREATE INDEX idx_message_deliveries_session
    ON message_deliveries(session_id, created_at DESC);
CREATE INDEX idx_platform_admin_operations_session
      ON platform_admin_operations(actor_session_id, created_at DESC);
CREATE UNIQUE INDEX idx_project_contributors_one_primary
      ON project_contributors(project_id) WHERE is_primary = 1;
CREATE INDEX idx_project_session_startup_audit_operation
      ON project_session_startup_audit(startup_operation_id, created_at, audit_id);
CREATE INDEX idx_provider_bindings_erasure_owner
              ON provider_thread_bindings(logical_session_id, binding_id);
CREATE INDEX idx_provider_event_inbox_binding_sequence
    ON provider_event_inbox(binding_id, provider_sequence);
CREATE INDEX idx_provider_event_inbox_status
    ON provider_event_inbox(status, received_at);
CREATE INDEX idx_provider_session_route
      ON provider_thread_bindings(provider_id, provider_session_id, CASE state WHEN 'active' THEN 0 ELSE 1 END, routing_version DESC);
CREATE UNIQUE INDEX idx_provider_thread_bindings_active
      ON provider_thread_bindings(logical_session_id) WHERE state = 'active';
CREATE UNIQUE INDEX idx_provider_thread_bindings_binding_id ON provider_thread_bindings(binding_id);
CREATE UNIQUE INDEX idx_provider_thread_bindings_provider_session
     ON provider_thread_bindings(provider_id, provider_session_id) WHERE state = 'active';
CREATE INDEX idx_provider_thread_bindings_worktree
      ON provider_thread_bindings(worktree_id, state);
CREATE INDEX idx_quick_message_contributions_scope
      ON quick_message_contributions_v1(session_id,text,created_at DESC);
CREATE INDEX idx_quick_message_stats_common ON quick_message_stats_v1(trim(text));
CREATE UNIQUE INDEX idx_scene_default_session
      ON scene_session_bindings(instance_id) WHERE is_default=1;
CREATE INDEX idx_scene_instances_updated
      ON scene_instances(status, updated_at DESC, instance_id);
CREATE INDEX idx_scene_mutations_revision
      ON scene_mutations(instance_id, instance_revision);
CREATE INDEX idx_scene_previews_expiry
      ON scene_command_previews(instance_id, expires_at);
CREATE INDEX idx_scene_records_view
      ON scene_records(instance_id, record_type, deleted_at, updated_at DESC, record_id);
CREATE INDEX idx_session_capability_grants_active
      ON session_capability_grants(session_id, capability)
      WHERE revoked_at IS NULL;
CREATE INDEX idx_session_channel_mailbox
    ON session_collaboration_deliveries(recipient_session_id, status, created_at);
CREATE INDEX idx_session_collaboration_channel_authorizations_channel
      ON session_collaboration_channel_authorizations(channel_id, decided_at ASC);
CREATE UNIQUE INDEX idx_session_collaboration_channel_authorizations_request_decision
      ON session_collaboration_channel_authorizations(request_id, decision);
CREATE INDEX idx_session_collaboration_channel_requests_session
      ON session_collaboration_channel_requests(requesting_session_id, status, created_at DESC);
CREATE INDEX idx_session_collaboration_channels_a
      ON session_collaboration_channels(session_a_id, status, updated_at DESC);
CREATE INDEX idx_session_collaboration_channels_b
      ON session_collaboration_channels(session_b_id, status, updated_at DESC);
CREATE UNIQUE INDEX idx_session_collaboration_channels_pair_active
      ON session_collaboration_channels(session_a_id, session_b_id)
      WHERE status IN ('pending_authorization', 'active');
CREATE INDEX idx_session_collaboration_deliveries_pending
      ON session_collaboration_deliveries(status, next_attempt_at, created_at ASC);
CREATE INDEX idx_session_collaboration_messages_channel
      ON session_collaboration_messages(channel_id, created_at ASC, message_id ASC);
CREATE INDEX idx_session_context_references_owner
      ON session_context_references(owner_session_id, enabled, priority, created_at);
CREATE INDEX idx_session_events_agent_message
        ON session_events(session_id, sequence DESC)
        WHERE has_agent_message = 1
      ;
CREATE INDEX idx_session_events_call_id ON session_events(session_id, call_id);
CREATE INDEX idx_session_events_canonical_completion
      ON session_events(session_id, sequence)
      WHERE type = 'turn.completed'
    ;
CREATE INDEX idx_session_events_producer ON session_events(session_id, producer);
CREATE INDEX idx_session_items_latest ON session_items(session_id, created_at DESC, id DESC);
CREATE INDEX idx_session_items_session_id ON session_items(session_id, created_at);
CREATE INDEX idx_session_items_turn_window ON session_items(session_id, turn_id, created_at, id);
CREATE INDEX idx_session_latest_settled_time
      ON session_turns(session_id, COALESCE(ended_at,started_at,updated_at));
CREATE INDEX idx_session_logs_session_id ON session_logs(session_id);
CREATE INDEX idx_session_mailbox_dispatch_candidates
    ON session_mailbox_messages(sequence,operation_id,recipient_session_id)
    WHERE disposition='pending' AND operation_id IS NOT NULL
      AND (manual_requested=1 OR intent IN ('action_required','response_required','notification'));
CREATE INDEX idx_session_mailbox_pending
    ON session_mailbox_messages(recipient_session_id,disposition,intent,sequence);
CREATE INDEX idx_session_mailbox_recipient
    ON session_mailbox_messages(recipient_session_id,sequence DESC);
CREATE INDEX idx_session_recovery_resume
    ON session_recovery_attempts(state, updated_at);
CREATE INDEX idx_session_runtime_release_receipts_released
        ON session_runtime_release_receipts(released_at DESC);
CREATE INDEX idx_session_timeline_change_item
    ON session_timeline_change_log(session_id, item_id, revision DESC);
CREATE INDEX idx_session_tool_catalog_materializations_status
      ON session_tool_catalog_materializations(status, updated_at);
CREATE INDEX idx_session_turns_active
    ON session_turns(session_id, execution_status, updated_at DESC);
CREATE INDEX idx_session_turns_identity
      ON session_turns(session_id,turn_id,binding_id);
CREATE INDEX idx_session_turns_repair_active
    ON session_turns(binding_id, turn_id, session_id)
    WHERE execution_status IN ('idle', 'running', 'blocked');
CREATE INDEX idx_skill_deletion_operations_skill
    ON skill_deletion_operations(skill_id, created_at DESC);
CREATE INDEX idx_skill_runtime_events_agent
    ON skill_runtime_events(agent_id, created_at DESC);
CREATE INDEX idx_skill_runtime_events_session
    ON skill_runtime_events(session_id, created_at DESC);
CREATE INDEX idx_skill_runtime_events_skill
    ON skill_runtime_events(skill_id, created_at DESC);
CREATE INDEX idx_skills_agent ON skills(source_agent_id);
CREATE INDEX idx_skills_status ON skills(status);
CREATE INDEX idx_state_change_log_entity
    ON state_change_log(entity_type, entity_id, revision DESC);
CREATE INDEX idx_store_write_receipts_committed_at ON store_write_receipts(committed_at);
CREATE INDEX idx_workspace_transitions_session
      ON workspace_transitions(logical_session_id, created_at DESC);
CREATE UNIQUE INDEX idx_worktree_integration_jobs_active
          ON worktree_integration_jobs(repository_id) WHERE status NOT IN ('completed','canceled');
CREATE UNIQUE INDEX idx_worktree_integration_jobs_idempotency
      ON worktree_integration_jobs(repository_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_worktree_integration_jobs_repository
      ON worktree_integration_jobs(repository_id, created_at DESC);
CREATE INDEX idx_worktree_integration_jobs_status_repo ON worktree_integration_jobs(status,repository_id,created_at);
CREATE INDEX memory_preference_terms_id ON memory_preference_terms(id);
CREATE INDEX outbox_routes_session ON outbox_routes(session_id);
CREATE INDEX pending_user_messages_order
      ON pending_user_messages(session_id,sort_priority,created_at,operation_id);
CREATE INDEX product_event_outbox_ready ON product_event_outbox(created_at,outbox_id) WHERE status='pending';
CREATE INDEX product_event_outbox_topic ON product_event_outbox(topic,status,outbox_id);
CREATE INDEX provider_terminal_outbox_ready ON provider_terminal_outbox(created_at,outbox_id) WHERE status='pending';
CREATE INDEX provider_terminal_outbox_topic ON provider_terminal_outbox(topic,status,outbox_id);
CREATE INDEX session_sync_recent_turns ON session_turns(session_id, updated_at DESC);
CREATE INDEX ssh_connections_host_idx ON ssh_workspace_connections(host_identity);
CREATE TRIGGER artifact_message_removed AFTER DELETE ON session_items
      WHEN OLD.type IN ('userMessage','agentMessage') BEGIN
        DELETE FROM artifact_consumer_pins WHERE kind='message' AND source_id=OLD.session_id AND source_part=OLD.id;
      END;
CREATE TRIGGER child_interruption_insert AFTER INSERT ON coordination_effect_queue
    WHEN NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown' BEGIN
      INSERT INTO child_delivery_interruptions VALUES(json_extract(NEW.payload_json,'$.input.operationId'),NEW.outbox_id,NEW.last_error);
    END;
CREATE TRIGGER child_interruption_update AFTER UPDATE ON coordination_effect_queue
    WHEN NEW.event_type='child.delivery' BEGIN
      DELETE FROM child_delivery_interruptions WHERE effect_id=OLD.outbox_id;
      INSERT INTO child_delivery_interruptions SELECT json_extract(NEW.payload_json,'$.input.operationId'),NEW.outbox_id,NEW.last_error
        WHERE json_extract(NEW.payload_json,'$.phase')='unknown';
    END;
CREATE TRIGGER conversation_search_delete_v2 AFTER DELETE ON session_items BEGIN
      DELETE FROM conversation_search_v1 WHERE rowid=old.rowid; END;
CREATE TRIGGER conversation_search_insert_v2 AFTER INSERT ON session_items WHEN new.type IN ('userMessage','agentMessage') AND COALESCE(new.presentation_role,'') NOT IN ('commentary','reasoning') AND (new.type='userMessage' OR (lower(COALESCE(new.status,'')) NOT IN ('inprogress','in_progress','running','streaming') AND lower(COALESCE(new.turn_status,'')) NOT IN ('inprogress','in_progress','running','streaming')))  BEGIN
      INSERT INTO conversation_search_v1(rowid,text) VALUES(new.rowid,COALESCE(NULLIF(new.presentation_text,''),new.text)); END;
CREATE TRIGGER conversation_search_update_v2 AFTER UPDATE OF text,presentation_text,presentation_role,type,status,turn_status ON session_items WHEN old.type IN ('userMessage','agentMessage') AND COALESCE(old.presentation_role,'') NOT IN ('commentary','reasoning') AND (old.type='userMessage' OR (lower(COALESCE(old.status,'')) NOT IN ('inprogress','in_progress','running','streaming') AND lower(COALESCE(old.turn_status,'')) NOT IN ('inprogress','in_progress','running','streaming')))  OR new.type IN ('userMessage','agentMessage') AND COALESCE(new.presentation_role,'') NOT IN ('commentary','reasoning') AND (new.type='userMessage' OR (lower(COALESCE(new.status,'')) NOT IN ('inprogress','in_progress','running','streaming') AND lower(COALESCE(new.turn_status,'')) NOT IN ('inprogress','in_progress','running','streaming')))  BEGIN
      DELETE FROM conversation_search_v1 WHERE rowid=old.rowid;
      INSERT INTO conversation_search_v1(rowid,text) SELECT new.rowid,COALESCE(NULLIF(new.presentation_text,''),new.text) WHERE new.type IN ('userMessage','agentMessage') AND COALESCE(new.presentation_role,'') NOT IN ('commentary','reasoning') AND (new.type='userMessage' OR (lower(COALESCE(new.status,'')) NOT IN ('inprogress','in_progress','running','streaming') AND lower(COALESCE(new.turn_status,'')) NOT IN ('inprogress','in_progress','running','streaming'))) ; END;
CREATE TRIGGER coordination_archive_settled AFTER UPDATE OF status ON coordination_effect_queue
    WHEN CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=2 BEGIN
      UPDATE outbox_routes SET bucket=2 WHERE outbox_id=NEW.outbox_id;
      INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at) VALUES(NEW.rowid,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at);
      DELETE FROM coordination_effect_queue WHERE outbox_id=NEW.outbox_id;
    END;
CREATE TRIGGER coordination_wait_job_changed AFTER UPDATE ON worktree_integration_jobs
    WHEN NEW.phase IS NOT OLD.phase OR NEW.status IS NOT OLD.status OR NEW.details_json IS NOT OLD.details_json BEGIN
      DELETE FROM coordination_waits WHERE subject=NEW.id AND (condition='job_change' OR
        (condition IN ('merge_target','worktree_free') AND (NEW.status NOT IN ('queued','running','paused','replanning','cancellation_requested')
          OR (condition='merge_target' AND NOT EXISTS(
            SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE
            json_extract(value,'$.worktreeId')=json_extract(NEW.details_json,'$.currentWorktreeId') AND json_extract(value,'$.mergeStatus')='conflict'
            AND resource=coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND coalesce(json_extract(NEW.details_json,'$.plan.operationType'),'')<>'sync'))
          OR (condition='worktree_free' AND resource IS NOT coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE json_extract(value,'$.worktreeId')=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.reservedWorktreeIds') WHERE value=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.dispatchSafety.blockedWorktreeIds') WHERE value=resource)))));
    END;
CREATE TRIGGER coordination_wait_job_deleted AFTER DELETE ON worktree_integration_jobs BEGIN
      DELETE FROM coordination_waits WHERE subject=OLD.id AND condition IN ('job_change','merge_target','worktree_free');
    END;
CREATE TRIGGER coordination_wait_ready AFTER DELETE ON coordination_waits BEGIN
      UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase','pending')
        WHERE outbox_id=OLD.effect_id AND json_extract(payload_json,'$.phase')='waiting';
    END;
CREATE TRIGGER deleted_user_message_no_reprojection
      BEFORE INSERT ON session_items
      WHEN EXISTS (SELECT 1 FROM deleted_user_messages d
        WHERE d.session_id=NEW.session_id AND d.message_id=NEW.id)
      BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER formal_message_delete AFTER DELETE ON session_events WHEN (OLD.type IN (
    'user/message', 'user.message.accepted', 'SessionUserMessageCreated'
  ) OR OLD.has_agent_message = 1) BEGIN
        DELETE FROM session_formal_messages WHERE event_id=OLD.event_id; END;
CREATE TRIGGER formal_message_insert AFTER INSERT ON session_events
        WHEN (NEW.type IN (
    'user/message', 'user.message.accepted', 'SessionUserMessageCreated'
  ) OR NEW.has_agent_message = 1) BEGIN
        INSERT OR REPLACE INTO session_formal_messages VALUES(NEW.event_id, NEW.session_id, NEW.created_at); END;
CREATE TRIGGER formal_message_update AFTER UPDATE OF event_id,session_id,created_at,type,has_agent_message ON session_events
        WHEN (OLD.type IN (
    'user/message', 'user.message.accepted', 'SessionUserMessageCreated'
  ) OR OLD.has_agent_message = 1) OR (NEW.type IN (
    'user/message', 'user.message.accepted', 'SessionUserMessageCreated'
  ) OR NEW.has_agent_message = 1) BEGIN
        DELETE FROM session_formal_messages WHERE event_id=OLD.event_id;
        INSERT OR REPLACE INTO session_formal_messages SELECT NEW.event_id,NEW.session_id,NEW.created_at WHERE (NEW.type IN (
    'user/message', 'user.message.accepted', 'SessionUserMessageCreated'
  ) OR NEW.has_agent_message = 1); END;
CREATE TRIGGER inbox_owners_insert AFTER INSERT ON provider_event_inbox BEGIN INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.session_id,NEW.binding_id WHERE NEW.session_id IS NOT NULL;
    INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.logical_session_id,NEW.binding_id WHERE NEW.logical_session_id IS NOT NULL; END;
CREATE TRIGGER inbox_owners_update AFTER UPDATE OF binding_id,logical_session_id,session_id ON provider_event_inbox BEGIN INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.session_id,NEW.binding_id WHERE NEW.session_id IS NOT NULL;
    INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.logical_session_id,NEW.binding_id WHERE NEW.logical_session_id IS NOT NULL; END;
CREATE TRIGGER integration_answer_insert AFTER INSERT ON session_items
      WHEN NEW.type='userInput' AND NEW.status='submitted' BEGIN
      INSERT OR IGNORE INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
    SELECT 'integration-answer:'||a.notice_id,'coordination-effects:v1','integration.answer',
      json_object('version',1,'phase','pending','claimId',NULL,'input',json_object('sessionId',a.session_id,'jobId',a.owner_id,'noticeId',a.notice_id)),
      strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM child_progress_attention a JOIN worktree_integration_jobs j ON j.id=a.owner_id
    JOIN session_items i ON i.session_id=a.session_id AND i.id=json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId')
    WHERE a.state='waiting_input' AND j.phase='conflict_waiting_for_user' AND i.type='userInput' AND i.status='submitted' AND a.session_id=NEW.session_id AND i.id=NEW.id; END;
CREATE TRIGGER integration_answer_registration AFTER INSERT ON child_progress_attention
    WHEN NEW.state='waiting_input' BEGIN INSERT OR IGNORE INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
    SELECT 'integration-answer:'||a.notice_id,'coordination-effects:v1','integration.answer',
      json_object('version',1,'phase','pending','claimId',NULL,'input',json_object('sessionId',a.session_id,'jobId',a.owner_id,'noticeId',a.notice_id)),
      strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM child_progress_attention a JOIN worktree_integration_jobs j ON j.id=a.owner_id
    JOIN session_items i ON i.session_id=a.session_id AND i.id=json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId')
    WHERE a.state='waiting_input' AND j.phase='conflict_waiting_for_user' AND i.type='userInput' AND i.status='submitted' AND a.owner_id=NEW.owner_id; END;
CREATE TRIGGER integration_answer_update AFTER UPDATE OF status ON session_items
      WHEN NEW.type='userInput' AND NEW.status='submitted' BEGIN
      INSERT OR IGNORE INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
    SELECT 'integration-answer:'||a.notice_id,'coordination-effects:v1','integration.answer',
      json_object('version',1,'phase','pending','claimId',NULL,'input',json_object('sessionId',a.session_id,'jobId',a.owner_id,'noticeId',a.notice_id)),
      strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM child_progress_attention a JOIN worktree_integration_jobs j ON j.id=a.owner_id
    JOIN session_items i ON i.session_id=a.session_id AND i.id=json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId')
    WHERE a.state='waiting_input' AND j.phase='conflict_waiting_for_user' AND i.type='userInput' AND i.status='submitted' AND a.session_id=NEW.session_id AND i.id=NEW.id; END;
CREATE TRIGGER mcp_assignment_credential_cleanup
    AFTER DELETE ON agent_mcp_assignments
    WHEN OLD.credential_ref IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO mcp_cleanup_queue
        (cleanup_kind, target, server_id, created_at)
      VALUES ('credential_ref', OLD.credential_ref, OLD.server_id,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;
CREATE TRIGGER memory_dispatch_accepted AFTER UPDATE OF provider_acknowledged_at ON message_deliveries
      WHEN NEW.provider_acknowledged_at IS NOT NULL AND OLD.provider_acknowledged_at IS NULL BEGIN
      UPDATE memory_dispatch_audits SET status='provider_accepted',pending=1
        WHERE delivery_id=NEW.delivery_id AND attempt=NEW.attempt_count AND status IN ('context_included','dispatch_failed'); END;
CREATE TRIGGER memory_dispatch_failed AFTER UPDATE OF status ON message_deliveries
      WHEN OLD.status='dispatching' AND NEW.status IN ('queued','failed','cancelled') AND NEW.provider_acknowledged_at IS NULL BEGIN
      UPDATE memory_dispatch_audits SET status='dispatch_failed',pending=1
        WHERE delivery_id=NEW.delivery_id AND attempt=OLD.attempt_count AND status='context_included'; END;
CREATE TRIGGER memory_hit_audit_change AFTER UPDATE OF injection_status ON memory_recall_audit
      WHEN OLD.injection_status IS NOT NEW.injection_status BEGIN
      DELETE FROM session_latest_memory_hits WHERE audit_id=OLD.id;
      INSERT INTO session_latest_memory_hits(session_id,memory_id,audit_id,created_at) SELECT a.session_id,e.memory_id,a.id,a.created_at
    FROM memory_recall_audit a JOIN memory_recall_audit_entries e
      ON e.audit_id=COALESCE(a.entry_set_id,a.id) AND e.role='selected'
    WHERE a.injection_status='provider_accepted' AND a.session_id IS NOT NULL AND a.id=NEW.id ON CONFLICT(session_id,memory_id) DO UPDATE SET
    audit_id=excluded.audit_id,created_at=excluded.created_at
    WHERE excluded.created_at>session_latest_memory_hits.created_at OR
      (excluded.created_at=session_latest_memory_hits.created_at AND
       (SELECT rowid FROM memory_recall_audit WHERE id=excluded.audit_id)>
       (SELECT rowid FROM memory_recall_audit WHERE id=session_latest_memory_hits.audit_id)); END;
CREATE TRIGGER memory_hit_audit_delete AFTER DELETE ON memory_recall_audit BEGIN
      DELETE FROM session_latest_memory_hits WHERE audit_id=OLD.id; END;
CREATE TRIGGER memory_hit_audit_insert AFTER INSERT ON memory_recall_audit
      WHEN NEW.injection_status='provider_accepted' BEGIN
      INSERT INTO session_latest_memory_hits(session_id,memory_id,audit_id,created_at) SELECT a.session_id,e.memory_id,a.id,a.created_at
    FROM memory_recall_audit a JOIN memory_recall_audit_entries e
      ON e.audit_id=COALESCE(a.entry_set_id,a.id) AND e.role='selected'
    WHERE a.injection_status='provider_accepted' AND a.session_id IS NOT NULL AND a.id=NEW.id ON CONFLICT(session_id,memory_id) DO UPDATE SET
    audit_id=excluded.audit_id,created_at=excluded.created_at
    WHERE excluded.created_at>session_latest_memory_hits.created_at OR
      (excluded.created_at=session_latest_memory_hits.created_at AND
       (SELECT rowid FROM memory_recall_audit WHERE id=excluded.audit_id)>
       (SELECT rowid FROM memory_recall_audit WHERE id=session_latest_memory_hits.audit_id)); END;
CREATE TRIGGER memory_hit_entry_delete AFTER DELETE ON memory_recall_audit_entries
      WHEN OLD.role='selected' BEGIN
      DELETE FROM session_latest_memory_hits WHERE memory_id=OLD.memory_id AND audit_id IN
        (SELECT id FROM memory_recall_audit WHERE COALESCE(entry_set_id,id)=OLD.audit_id
          AND injection_status='provider_accepted'); END;
CREATE TRIGGER memory_hit_entry_insert AFTER INSERT ON memory_recall_audit_entries
      WHEN NEW.role='selected' BEGIN
      INSERT INTO session_latest_memory_hits(session_id,memory_id,audit_id,created_at) SELECT a.session_id,e.memory_id,a.id,a.created_at
    FROM memory_recall_audit a JOIN memory_recall_audit_entries e
      ON e.audit_id=COALESCE(a.entry_set_id,a.id) AND e.role='selected'
    WHERE a.injection_status='provider_accepted' AND a.session_id IS NOT NULL AND COALESCE(a.entry_set_id,a.id)=NEW.audit_id
        AND e.memory_id=NEW.memory_id ON CONFLICT(session_id,memory_id) DO UPDATE SET
    audit_id=excluded.audit_id,created_at=excluded.created_at
    WHERE excluded.created_at>session_latest_memory_hits.created_at OR
      (excluded.created_at=session_latest_memory_hits.created_at AND
       (SELECT rowid FROM memory_recall_audit WHERE id=excluded.audit_id)>
       (SELECT rowid FROM memory_recall_audit WHERE id=session_latest_memory_hits.audit_id)); END;
CREATE TRIGGER memory_hit_restore_previous AFTER DELETE ON session_latest_memory_hits BEGIN
      INSERT INTO session_latest_memory_hits(session_id,memory_id,audit_id,created_at) SELECT a.session_id,e.memory_id,a.id,a.created_at
    FROM memory_recall_audit a JOIN memory_recall_audit_entries e
      ON e.audit_id=COALESCE(a.entry_set_id,a.id) AND e.role='selected'
    WHERE a.injection_status='provider_accepted' AND a.session_id IS NOT NULL AND a.session_id=OLD.session_id AND e.memory_id=OLD.memory_id
        ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1; END;
CREATE TRIGGER memory_sequence_delete AFTER DELETE ON session_events WHEN (OLD.type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (OLD.type='turn.completed' AND OLD.has_agent_message=1)) BEGIN
      DELETE FROM memory_message_sequences WHERE session_id=OLD.session_id AND sequence=OLD.sequence; END;
CREATE TRIGGER memory_sequence_insert AFTER INSERT ON session_events WHEN (NEW.type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (NEW.type='turn.completed' AND NEW.has_agent_message=1)) BEGIN
      INSERT OR IGNORE INTO memory_message_sequences VALUES(NEW.session_id,NEW.sequence); END;
CREATE TRIGGER memory_sequence_update AFTER UPDATE OF type,has_agent_message,session_id,sequence ON session_events
      WHEN (NEW.type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (NEW.type='turn.completed' AND NEW.has_agent_message=1)) OR (OLD.type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (OLD.type='turn.completed' AND OLD.has_agent_message=1)) BEGIN
      DELETE FROM memory_message_sequences WHERE session_id=OLD.session_id AND sequence=OLD.sequence;
      INSERT OR IGNORE INTO memory_message_sequences SELECT NEW.session_id,NEW.sequence WHERE (NEW.type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (NEW.type='turn.completed' AND NEW.has_agent_message=1)); END;
CREATE TRIGGER outbox_route_delete INSTEAD OF DELETE ON event_outbox BEGIN
      DELETE FROM outbox_routes WHERE outbox_id=OLD.outbox_id;
    END;
CREATE TRIGGER outbox_route_insert INSTEAD OF INSERT ON event_outbox BEGIN
      INSERT INTO outbox_routes(outbox_id,session_id,bucket) VALUES(NEW.outbox_id,NEW.session_id,CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END);
      SELECT CASE WHEN changes()=0 THEN RAISE(IGNORE) END;
      INSERT INTO product_event_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=0;
INSERT INTO coordination_effect_queue(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=1;
INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=2;
INSERT INTO provider_terminal_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=3;
INSERT INTO host_effect_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=4;
    END;
CREATE TRIGGER outbox_update_coordination_effect_queue INSTEAD OF UPDATE ON event_outbox
      WHEN CASE OLD.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(OLD.status,'pending')='pending' OR
      (OLD.event_type='child.delivery' AND json_extract(OLD.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=1 BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END,session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END OR session_id IS NOT NEW.session_id);
        UPDATE coordination_effect_queue SET topic=NEW.topic,session_id=NEW.session_id,revision=NEW.revision,event_type=NEW.event_type,payload_json=NEW.payload_json,status=NEW.status,attempt_count=NEW.attempt_count,last_error=NEW.last_error,created_at=NEW.created_at,published_at=NEW.published_at
          WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=1;
        DELETE FROM coordination_effect_queue WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END<>1;
        INSERT INTO product_event_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=0;
INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=2;
INSERT INTO provider_terminal_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=3;
INSERT INTO host_effect_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=4;
      END;
CREATE TRIGGER outbox_update_coordination_effect_receipts INSTEAD OF UPDATE ON event_outbox
      WHEN CASE OLD.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(OLD.status,'pending')='pending' OR
      (OLD.event_type='child.delivery' AND json_extract(OLD.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=2 BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END,session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END OR session_id IS NOT NEW.session_id);
        UPDATE coordination_effect_receipts SET topic=NEW.topic,session_id=NEW.session_id,revision=NEW.revision,event_type=NEW.event_type,payload_json=NEW.payload_json,status=NEW.status,attempt_count=NEW.attempt_count,last_error=NEW.last_error,created_at=NEW.created_at,published_at=NEW.published_at
          WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=2;
        DELETE FROM coordination_effect_receipts WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END<>2;
        INSERT INTO product_event_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=0;
INSERT INTO coordination_effect_queue(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=1;
INSERT INTO provider_terminal_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=3;
INSERT INTO host_effect_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=4;
      END;
CREATE TRIGGER outbox_update_host_effect_outbox INSTEAD OF UPDATE ON event_outbox
      WHEN CASE OLD.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(OLD.status,'pending')='pending' OR
      (OLD.event_type='child.delivery' AND json_extract(OLD.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=4 BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END,session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END OR session_id IS NOT NEW.session_id);
        UPDATE host_effect_outbox SET topic=NEW.topic,session_id=NEW.session_id,revision=NEW.revision,event_type=NEW.event_type,payload_json=NEW.payload_json,status=NEW.status,attempt_count=NEW.attempt_count,last_error=NEW.last_error,created_at=NEW.created_at,published_at=NEW.published_at
          WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=4;
        DELETE FROM host_effect_outbox WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END<>4;
        INSERT INTO product_event_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=0;
INSERT INTO coordination_effect_queue(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=1;
INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=2;
INSERT INTO provider_terminal_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=3;

      END;
CREATE TRIGGER outbox_update_product_event_outbox INSTEAD OF UPDATE ON event_outbox
      WHEN CASE OLD.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(OLD.status,'pending')='pending' OR
      (OLD.event_type='child.delivery' AND json_extract(OLD.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=0 BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END,session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END OR session_id IS NOT NEW.session_id);
        UPDATE product_event_outbox SET topic=NEW.topic,session_id=NEW.session_id,revision=NEW.revision,event_type=NEW.event_type,payload_json=NEW.payload_json,status=NEW.status,attempt_count=NEW.attempt_count,last_error=NEW.last_error,created_at=NEW.created_at,published_at=NEW.published_at
          WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=0;
        DELETE FROM product_event_outbox WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END<>0;
INSERT INTO coordination_effect_queue(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=1;
INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=2;
INSERT INTO provider_terminal_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=3;
INSERT INTO host_effect_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=4;
      END;
CREATE TRIGGER outbox_update_provider_terminal_outbox INSTEAD OF UPDATE ON event_outbox
      WHEN CASE OLD.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(OLD.status,'pending')='pending' OR
      (OLD.event_type='child.delivery' AND json_extract(OLD.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=3 BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END,session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END OR session_id IS NOT NEW.session_id);
        UPDATE provider_terminal_outbox SET topic=NEW.topic,session_id=NEW.session_id,revision=NEW.revision,event_type=NEW.event_type,payload_json=NEW.payload_json,status=NEW.status,attempt_count=NEW.attempt_count,last_error=NEW.last_error,created_at=NEW.created_at,published_at=NEW.published_at
          WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END=3;
        DELETE FROM provider_terminal_outbox WHERE outbox_id=OLD.outbox_id AND CASE NEW.topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(NEW.status,'pending')='pending' OR
      (NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END<>3;
        INSERT INTO product_event_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=0;
INSERT INTO coordination_effect_queue(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=1;
INSERT INTO coordination_effect_receipts(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=2;
INSERT INTO host_effect_outbox(rowid,outbox_id,topic,session_id,revision,event_type,payload_json,status,attempt_count,last_error,created_at,published_at)
  SELECT seq,NEW.outbox_id,NEW.topic,NEW.session_id,NEW.revision,NEW.event_type,NEW.payload_json,coalesce(NEW.status,'pending'),coalesce(NEW.attempt_count,0),NEW.last_error,NEW.created_at,NEW.published_at FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=4;
      END;
CREATE TRIGGER prevent_erased_agent_operations BEFORE INSERT ON agent_operations
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_inbox_routing BEFORE INSERT ON provider_event_inbox
            WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
              OR EXISTS(SELECT 1 FROM erased_provider_event_bindings WHERE binding_id=NEW.binding_id)
              OR EXISTS(SELECT 1 FROM provider_thread_bindings b JOIN erased_session_ids e
                ON e.id=b.logical_session_id WHERE b.binding_id=NEW.binding_id)
            BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_memory_recall_audit BEFORE INSERT ON memory_recall_audit
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_provider_event_inbox BEFORE INSERT ON provider_event_inbox
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.logical_session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_provider_thread_bindings BEFORE INSERT ON provider_thread_bindings
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.logical_session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_session_events BEFORE INSERT ON session_events
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_session_items BEFORE INSERT ON session_items
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER prevent_erased_session_mailbox_messages BEFORE INSERT ON session_mailbox_messages
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.recipient_session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
CREATE TRIGGER queue_add AFTER INSERT ON session_items WHEN NEW.queue_visibility=1 BEGIN
      INSERT INTO pending_user_messages
          SELECT NEW.session_id,NEW.id,-priority,created_at FROM agent_operations
          WHERE operation_id=NEW.id AND session_id=NEW.session_id;
        INSERT INTO session_message_queues(session_id,pending_count,revision) VALUES(NEW.session_id,1,1)
          ON CONFLICT(session_id) DO UPDATE SET pending_count=pending_count+1,revision=revision+1;
    END;
CREATE TRIGGER queue_operation_settled AFTER UPDATE OF status ON agent_operations
    WHEN NEW.kind='user' AND OLD.status<>NEW.status AND NEW.status IN ('failed','cancelled','completed')
    BEGIN
      UPDATE session_items SET queue_visibility=CASE
        WHEN NEW.status='cancelled' AND json_extract(NEW.execution_evidence_json,'$.cancellation.reason')='QUEUED_MESSAGE_CANCELLED'
        THEN 2 ELSE 0 END
        WHERE session_id=NEW.session_id AND id=NEW.operation_id AND queue_visibility=1
          AND (NEW.status<>'completed' OR NOT EXISTS (
            SELECT 1 FROM coordination_requests WHERE main_session_id=(
              SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=NEW.session_id)
              AND message_id=NEW.operation_id AND status='accepted'));
    END;
CREATE TRIGGER queue_release AFTER UPDATE OF queue_visibility ON session_items WHEN OLD.queue_visibility=1 AND NEW.queue_visibility<>1 BEGIN
      DELETE FROM pending_user_messages WHERE session_id=OLD.session_id AND operation_id=OLD.id;
        UPDATE session_message_queues SET pending_count=pending_count-1,revision=revision+1 WHERE session_id=OLD.session_id;
    END;
CREATE TRIGGER queue_remove AFTER DELETE ON session_items WHEN OLD.queue_visibility=1 BEGIN
      DELETE FROM pending_user_messages WHERE session_id=OLD.session_id AND operation_id=OLD.id;
        UPDATE session_message_queues SET pending_count=pending_count-1,revision=revision+1 WHERE session_id=OLD.session_id;
    END;
CREATE TRIGGER queue_restore AFTER UPDATE OF queue_visibility ON session_items WHEN OLD.queue_visibility<>1 AND NEW.queue_visibility=1 BEGIN
      INSERT INTO pending_user_messages
          SELECT NEW.session_id,NEW.id,-priority,created_at FROM agent_operations
          WHERE operation_id=NEW.id AND session_id=NEW.session_id;
        INSERT INTO session_message_queues(session_id,pending_count,revision) VALUES(NEW.session_id,1,1)
          ON CONFLICT(session_id) DO UPDATE SET pending_count=pending_count+1,revision=revision+1;
    END;
CREATE TRIGGER queue_sync_INSERT AFTER INSERT ON session_message_queues BEGIN
      INSERT INTO session_sync_changes(session_id,revision,kind,object_id)
        SELECT NEW.session_id,COALESCE(MAX(revision),0)+1,'queue','' FROM session_sync_changes WHERE session_id=NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id=NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id=NEW.session_id);
    END;
CREATE TRIGGER queue_sync_UPDATE AFTER UPDATE ON session_message_queues BEGIN
      INSERT INTO session_sync_changes(session_id,revision,kind,object_id)
        SELECT NEW.session_id,COALESCE(MAX(revision),0)+1,'queue','' FROM session_sync_changes WHERE session_id=NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id=NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id=NEW.session_id);
    END;
CREATE TRIGGER quick_message_contribution_delete_v1 AFTER DELETE ON quick_message_contributions_v1 BEGIN
      UPDATE quick_message_stats_v1 SET count=count-1,
        last_at=COALESCE((SELECT MAX(created_at) FROM quick_message_contributions_v1
          WHERE session_id=old.session_id AND text=old.text),'')
        WHERE session_id=old.session_id AND text=old.text;
      DELETE FROM quick_message_stats_v1 WHERE session_id=old.session_id AND text=old.text AND count<=0;
      INSERT INTO quick_message_revisions_v1 VALUES(old.session_id,1)
        ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;
      UPDATE quick_message_build_v1 SET common_revision=common_revision+1 WHERE trim(old.text) IN ('继续','开始开发','给我一个完整方案','检查并运行测试','继续开发','开始实现','总结一下','修复这个问题','提交更改','Continue','Run tests');
    END;
CREATE TRIGGER quick_message_contribution_insert_v1 AFTER INSERT ON quick_message_contributions_v1 BEGIN
      INSERT INTO quick_message_stats_v1 VALUES(new.session_id,new.text,1,new.created_at)
        ON CONFLICT(session_id,text) DO UPDATE SET count=count+1,last_at=MAX(last_at,excluded.last_at);
      INSERT INTO quick_message_revisions_v1 VALUES(new.session_id,1)
        ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;
      UPDATE quick_message_build_v1 SET common_revision=common_revision+1 WHERE trim(new.text) IN ('继续','开始开发','给我一个完整方案','检查并运行测试','继续开发','开始实现','总结一下','修复这个问题','提交更改','Continue','Run tests');
    END;
CREATE TRIGGER quick_message_item_delete_v1 AFTER DELETE ON session_items WHEN old.type='userMessage' BEGIN
      DELETE FROM quick_message_contributions_v1 WHERE source_row=old.rowid;
    END;
CREATE TRIGGER quick_message_item_retyped AFTER UPDATE OF type ON session_items
      WHEN old.type='userMessage' AND new.type<>old.type BEGIN
      DELETE FROM quick_message_contributions_v1 WHERE source_row=old.rowid;
    END;
CREATE TRIGGER resource_idle_agent_operations_DELETE
        AFTER DELETE ON agent_operations BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id); END;
CREATE TRIGGER resource_idle_agent_operations_INSERT
        AFTER INSERT ON agent_operations BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (NEW.session_id); END;
CREATE TRIGGER resource_idle_agent_operations_UPDATE
        AFTER UPDATE OF status,session_id ON agent_operations BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id,NEW.session_id); END;
CREATE TRIGGER resource_idle_message_deliveries_DELETE
        AFTER DELETE ON message_deliveries BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id); END;
CREATE TRIGGER resource_idle_message_deliveries_INSERT
        AFTER INSERT ON message_deliveries BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (NEW.session_id); END;
CREATE TRIGGER resource_idle_message_deliveries_UPDATE
        AFTER UPDATE OF status,session_id ON message_deliveries BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id,NEW.session_id); END;
CREATE TRIGGER resource_idle_session_turns_DELETE
        AFTER DELETE ON session_turns BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id); END;
CREATE TRIGGER resource_idle_session_turns_INSERT
        AFTER INSERT ON session_turns BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (NEW.session_id); END;
CREATE TRIGGER resource_idle_session_turns_UPDATE
        AFTER UPDATE OF execution_status ON session_turns BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (OLD.session_id,NEW.session_id); END;
CREATE TRIGGER session_channel_message_sequence
    AFTER INSERT ON session_collaboration_messages BEGIN
      INSERT INTO session_collaboration_message_order(message_id) VALUES(NEW.message_id);
    END;
CREATE TRIGGER session_collaboration_channel_authorizations_immutable_delete
      BEFORE DELETE ON session_collaboration_channel_authorizations
      BEGIN SELECT RAISE(ABORT, 'CHANNEL_AUTHORIZATION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_collaboration_channel_authorizations_immutable_update
      BEFORE UPDATE ON session_collaboration_channel_authorizations
      BEGIN SELECT RAISE(ABORT, 'CHANNEL_AUTHORIZATION_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_mailbox_channel_received
    AFTER INSERT ON session_collaboration_deliveries BEGIN
      INSERT OR IGNORE INTO session_mailbox_messages
        (message_id,recipient_session_id,source_type,source_id,channel_delivery_id,intent,created_at,updated_at)
      SELECT 'mailbox:' || m.message_id,m.recipient_session_id,'channel',m.channel_id,NEW.delivery_id,
        m.delivery_intent,m.created_at,m.created_at FROM session_collaboration_messages m WHERE m.message_id=NEW.message_id;
    END;
CREATE TRIGGER session_recovery_audit_immutable_delete BEFORE DELETE ON session_recovery_binding_audit
      WHEN NOT EXISTS(SELECT 1 FROM erased_session_ids WHERE id=OLD.logical_session_id)
      BEGIN SELECT RAISE(ABORT,'SESSION_RECOVERY_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_recovery_audit_immutable_update
    BEFORE UPDATE ON session_recovery_binding_audit
    BEGIN SELECT RAISE(ABORT, 'SESSION_RECOVERY_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER session_recovery_snapshot_immutable
    BEFORE UPDATE OF snapshot_json, logical_session_id, idempotency_key, created_at
    ON session_recovery_attempts
    BEGIN SELECT RAISE(ABORT, 'SESSION_RECOVERY_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER session_sync_item AFTER INSERT ON session_timeline_change_log  BEGIN
      INSERT INTO session_sync_changes(session_id, revision, kind, object_id, binding_id)
      SELECT NEW.session_id, COALESCE(MAX(revision), 0) + 1, 'item', NEW.item_id, NULL
      FROM session_sync_changes WHERE session_id = NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id = NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id = NEW.session_id);
    END;
CREATE TRIGGER session_sync_summary AFTER INSERT ON state_change_log
      WHEN (NEW.entity_type='session') AND (SELECT project_id FROM sessions WHERE id=NEW.entity_id) IS NOT NULL BEGIN
      INSERT INTO session_sync_summary_changes(project_id,revision,session_id)
      SELECT (SELECT project_id FROM sessions WHERE id=NEW.entity_id),COALESCE(MAX(revision),0)+1,NEW.entity_id FROM session_sync_summary_changes WHERE project_id=(SELECT project_id FROM sessions WHERE id=NEW.entity_id);
      DELETE FROM session_sync_summary_changes WHERE project_id=(SELECT project_id FROM sessions WHERE id=NEW.entity_id) AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_summary_changes WHERE project_id=(SELECT project_id FROM sessions WHERE id=NEW.entity_id));
    END;
CREATE TRIGGER session_sync_turn_delete AFTER DELETE ON session_turns WHEN EXISTS(SELECT 1 FROM sessions WHERE id=OLD.session_id) BEGIN
      INSERT INTO session_sync_changes(session_id, revision, kind, object_id, binding_id)
      SELECT OLD.session_id, COALESCE(MAX(revision), 0) + 1, 'turn', OLD.turn_id, OLD.binding_id
      FROM session_sync_changes WHERE session_id = OLD.session_id;
      DELETE FROM session_sync_changes WHERE session_id = OLD.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id = OLD.session_id);
    END;
CREATE TRIGGER session_sync_turn_insert AFTER INSERT ON session_turns  BEGIN
      INSERT INTO session_sync_changes(session_id, revision, kind, object_id, binding_id)
      SELECT NEW.session_id, COALESCE(MAX(revision), 0) + 1, 'turn', NEW.turn_id, NEW.binding_id
      FROM session_sync_changes WHERE session_id = NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id = NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id = NEW.session_id);
    END;
CREATE TRIGGER session_sync_turn_update AFTER UPDATE ON session_turns WHEN NEW.execution_status IS NOT OLD.execution_status OR NEW.final_item_id IS NOT OLD.final_item_id OR NEW.failure_json IS NOT OLD.failure_json BEGIN
      INSERT INTO session_sync_changes(session_id, revision, kind, object_id, binding_id)
      SELECT NEW.session_id, COALESCE(MAX(revision), 0) + 1, 'turn', NEW.turn_id, NEW.binding_id
      FROM session_sync_changes WHERE session_id = NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id = NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id = NEW.session_id);
    END;
CREATE TRIGGER session_timeline_delete
      AFTER DELETE ON session_items
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id)
      BEGIN
        INSERT INTO session_timeline_revisions (session_id, revision, updated_at)
        VALUES (OLD.session_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(session_id) DO UPDATE SET
          revision = session_timeline_revisions.revision + 1,
          updated_at = excluded.updated_at;
        INSERT INTO session_timeline_change_log (
          session_id, revision, item_id, operation, changed_at
        )
        SELECT OLD.session_id, revision, OLD.id, 'delete', updated_at
        FROM session_timeline_revisions WHERE session_id = OLD.session_id;
        DELETE FROM session_timeline_change_log
        WHERE session_id = OLD.session_id
          AND revision < MAX(0, (
            SELECT revision FROM session_timeline_revisions
            WHERE session_id = OLD.session_id
          ) - 2000);
      END;
CREATE TRIGGER session_timeline_insert
      AFTER INSERT ON session_items
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id)
      BEGIN
        INSERT INTO session_timeline_revisions (session_id, revision, updated_at)
        VALUES (NEW.session_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(session_id) DO UPDATE SET
          revision = session_timeline_revisions.revision + 1,
          updated_at = excluded.updated_at;
        INSERT INTO session_timeline_change_log (
          session_id, revision, item_id, operation, changed_at
        )
        SELECT NEW.session_id, revision, NEW.id, 'upsert', updated_at
        FROM session_timeline_revisions WHERE session_id = NEW.session_id;
        DELETE FROM session_timeline_change_log
        WHERE session_id = NEW.session_id
          AND revision < MAX(0, (
            SELECT revision FROM session_timeline_revisions
            WHERE session_id = NEW.session_id
          ) - 2000);
      END;
CREATE TRIGGER session_timeline_update
      AFTER UPDATE ON session_items
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id)
      BEGIN
        INSERT INTO session_timeline_revisions (session_id, revision, updated_at)
        VALUES (NEW.session_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(session_id) DO UPDATE SET
          revision = session_timeline_revisions.revision + 1,
          updated_at = excluded.updated_at;
        INSERT INTO session_timeline_change_log (
          session_id, revision, item_id, operation, changed_at
        )
        SELECT NEW.session_id, revision, NEW.id, 'upsert', updated_at
        FROM session_timeline_revisions WHERE session_id = NEW.session_id;
        DELETE FROM session_timeline_change_log
        WHERE session_id = NEW.session_id
          AND revision < MAX(0, (
            SELECT revision FROM session_timeline_revisions
            WHERE session_id = NEW.session_id
          ) - 2000);
      END;
CREATE TRIGGER settle_child_reclamation_rejection AFTER UPDATE OF status ON agent_operations
      WHEN NEW.status='failed' AND NEW.target_turn_id IS NULL AND json_extract(NEW.source_json,'$.dispatchBlock.code')='CHILD_RECLAMATION_IN_PROGRESS'
      BEGIN UPDATE message_deliveries SET status='failed',last_error=NEW.last_error,updated_at=NEW.updated_at
        WHERE session_id=NEW.session_id AND message_id=COALESCE(json_extract(NEW.source_json,'$.messageId'),NEW.operation_id)
        AND status='queued' AND attempt_count=0 AND provider_turn_id IS NULL AND provider_acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_operations live WHERE live.session_id=NEW.session_id AND live.status IN ('queued','running')
          AND COALESCE(json_extract(live.source_json,'$.messageId'),live.operation_id)=message_deliveries.message_id);
      END;
CREATE TRIGGER state_sync_agent_skill_links_delete
      AFTER DELETE ON agent_skill_links
      BEGIN
        UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
        INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
        SELECT revision, 'agent', OLD.agent_id, 'upsert',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM state_sync_clock WHERE singleton = 1;
      END;
CREATE TRIGGER state_sync_agent_skill_links_insert
      AFTER INSERT ON agent_skill_links
      BEGIN
        UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
        INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
        SELECT revision, 'agent', NEW.agent_id, 'upsert',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM state_sync_clock WHERE singleton = 1;
      END;
CREATE TRIGGER state_sync_agents_delete
        AFTER DELETE ON agents

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'agent', OLD.agent_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_agents_insert
        AFTER INSERT ON agents

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'agent', NEW.agent_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_agents_update
        AFTER UPDATE ON agents
        WHEN OLD.agent_id IS NOT NEW.agent_id OR OLD.name IS NOT NEW.name OR OLD.description IS NOT NEW.description OR OLD.status IS NOT NEW.status OR OLD.capabilities_json IS NOT NEW.capabilities_json OR OLD.current_session_id IS NOT NEW.current_session_id OR OLD.created_at IS NOT NEW.created_at OR OLD.updated_at IS NOT NEW.updated_at OR OLD.system_prompt IS NOT NEW.system_prompt OR OLD.work_dir IS NOT NEW.work_dir OR OLD.avatar_path IS NOT NEW.avatar_path
        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'agent', NEW.agent_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifact_versions_delete
        AFTER DELETE ON artifact_versions

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', OLD.artifact_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifact_versions_insert
        AFTER INSERT ON artifact_versions

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_artifact_versions_update
        AFTER UPDATE ON artifact_versions

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'artifact', NEW.artifact_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_git_repositories_delete
        AFTER DELETE ON git_repositories

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'repository', OLD.repository_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_git_repositories_insert
        AFTER INSERT ON git_repositories

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'repository', NEW.repository_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_git_repositories_update
        AFTER UPDATE ON git_repositories

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'repository', NEW.repository_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_projects_delete
        AFTER DELETE ON projects

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'project', OLD.id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_projects_insert
        AFTER INSERT ON projects

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'project', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_projects_update
        AFTER UPDATE ON projects

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'project', NEW.id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_session_events_agent_message_insert
    AFTER INSERT ON session_events
    WHEN NEW.has_agent_message = 1
    BEGIN
      UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
      INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
      SELECT revision, 'session', NEW.session_id, 'upsert',
             strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM state_sync_clock WHERE singleton = 1;
    END;
CREATE TRIGGER state_sync_session_read_receipts_insert
      AFTER INSERT ON session_read_receipts
      BEGIN
        UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
        INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
        SELECT revision, 'session', NEW.session_id, 'upsert',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM state_sync_clock WHERE singleton = 1;
      END;
CREATE TRIGGER state_sync_session_read_receipts_update
      AFTER UPDATE ON session_read_receipts
      BEGIN
        UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
        INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
        SELECT revision, 'session', NEW.session_id, 'upsert',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM state_sync_clock WHERE singleton = 1;
      END;
CREATE TRIGGER state_sync_skill_registry_delete
        AFTER DELETE ON skill_registry

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'skill', OLD.skill_id, 'delete',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_skill_registry_insert
        AFTER INSERT ON skill_registry

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'skill', NEW.skill_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_skill_registry_update
        AFTER UPDATE ON skill_registry

        BEGIN
          UPDATE state_sync_clock SET revision = revision + 1 WHERE singleton = 1;
          INSERT INTO state_change_log (revision, entity_type, entity_id, operation, changed_at)
          SELECT revision, 'skill', NEW.skill_id, 'upsert',
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM state_sync_clock WHERE singleton = 1;
          DELETE FROM state_change_log
          WHERE revision < MAX(0, (SELECT revision FROM state_sync_clock WHERE singleton = 1) - 10000);
        END;
CREATE TRIGGER state_sync_turn_delete
    AFTER DELETE ON session_turns
    BEGIN
      UPDATE sessions SET archive_dependency_version = archive_dependency_version + 1
      WHERE id = OLD.session_id;
    END;
CREATE TRIGGER state_sync_turn_insert
    AFTER INSERT ON session_turns
    BEGIN
      UPDATE sessions SET archive_dependency_version = archive_dependency_version + 1
      WHERE id = NEW.session_id;
    END;
CREATE TRIGGER state_sync_turn_status
    AFTER UPDATE OF execution_status ON session_turns
    WHEN NEW.execution_status IS NOT OLD.execution_status
    BEGIN
      UPDATE sessions SET archive_dependency_version = archive_dependency_version + 1
      WHERE id = NEW.session_id;
    END;
CREATE INDEX idx_receipt_owners_request ON store_write_receipt_owners(request_id);
INSERT INTO state_sync_clock(singleton, revision) VALUES(1, 0);
INSERT INTO conversation_search_checkpoint_v1(id, last_row, ready) VALUES(1, 0, 0);
INSERT INTO quick_message_build_v1(id, last_row, high_row, ready, common_revision) VALUES(1, 0, 0, 1, 0);
INSERT INTO memory_extraction_metadata(key) VALUES('initial_baseline');

-- Baseline markers prevent an old data repair from being applied to new rows.
INSERT INTO data_migrations(migration_id,applied_at) VALUES
  ('agent-always-available-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('artifact-path-versions-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('artifact-scope-taxonomy-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('artifact-search-row-locator-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('automation-session-user-source-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('automation-timeline-whitelist-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('automation-titles-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('binary-delivery-state-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('child-attention-initial-projection-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('completed-dispatch-turn-overruled-by-idle-probe-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('completion-native-user-source-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('coordination-host-receipts-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('delivered-user-input-cards-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('integration-processing-purpose-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('legacy-mailbox-visibility-index-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('mailbox-retry-unstarted-channel-route',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('memory-extraction-source-quarantine-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('memory-message-windows-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('memory-model-extraction-quarantine-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('memory-recall-deltas-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('memory-topics-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('pending-conflict-question-cards-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('pending-user-messages-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('preference-selection-explicit-writes-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('remove-legacy-task-start-operations-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('remove-legacy-task-start-projections-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('request-dispatch-response-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('resume-submitted-conflict-decisions-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-assistant-role-type-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-git-command-effects-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-git-outcome-marker-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-task-collaboration-delivery-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-task-collaboration-items-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('retire-worktree-git-observations-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-erasure-event-pages-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-erasure-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-events-agent-message-index-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-events-canonical-agent-message-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-events-has-agent-message-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-events-log-id-backfill-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-item-binding-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-item-presentation-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-latest-memory-hits-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-mailbox-channel-history-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('session-owned-task-titles-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('sessions-active-work-chat-index-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('settle-rejected-unattempted-deliveries-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('single-session-title-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('startup-receipt-signature-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-auto-reclaim-and-rejected-mail-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-creation-origins-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-creation-retirement-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-creation-state-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-definition-fields-removal-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-goal-removal-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-leaf-deletion-retirement-v2',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('task-memory-association-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('unreceived-message-delete-capability-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('worktree-integration-current-slot-v1',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
`;

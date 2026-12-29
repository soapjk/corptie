import { canAccessWorkerMemory, sessionMemoryScope } from "../application/memorySourceSession.mjs";
import { hasDispatchAuditWork, projectDispatchAudit, stageDispatchAudits } from "./dispatchMemoryAudit.mjs";
import { createHash, randomUUID } from "node:crypto";
import { MemoryExtractor } from "../application/memoryExtractor.mjs";
import { MemoryOperationService } from "../application/memoryOperationService.mjs";
import { MemoryRecallService, isTrustedMemory, presentMemoryRecallAudit, presentSessionMemoryHits, presentSessionMemoryHitsPage } from "../application/memoryRecallService.mjs";
import { HubService } from "../application/hubService.mjs";
import { CollaborationCore } from "../collaboration/collaborationCore.mjs";
import { memorySchedulerMethods } from "./memoryDomainContract.mjs";
import { assertWorker, runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createMemoryDomain(store) {
  assertWorker();
  const extractor = new MemoryExtractor({ store });
  const hub = new HubService({ store });
  const recall = new MemoryRecallService({ store, hubService: hub });
  const startupRecorded = sessionId => store.hasMemoryStartupRecall(sessionId) || Boolean(store.selectOne(
      "SELECT 1 FROM memory_dispatch_audits WHERE session_id=? AND phase='startup' AND status IN ('not_selected','provider_accepted') LIMIT 1", [sessionId]));
  const collaboration = new CollaborationCore(store, { initialize: false });
  const operations = new MemoryOperationService({ store, hubService: hub,
    resolveAgentForSession: id => collaboration.getAgentForSession(id) });
  // Source-marker effects must survive a lost RPC ACK/process restart. This
  // writer runs inside the same transaction as Memory/source changes.
  store.memorySkillRepository.durableSourceRowsWriter = rows => {
    for (let offset = 0; offset < rows.length; offset += 100) {
      store.enqueueEventOutbox({ outboxId: `knowledge-memory:${randomUUID()}`, topic: "knowledge-effects", createdAt: new Date().toISOString(),
        sessionId: null, eventType: "MemorySourcesChanged", payload: { owner: "knowledge", kind: "memory-sources-changed", rows: rows.slice(offset, offset + 100) } });
    }
  };
  const handlers = {
    readMemoryRecallAuditPage: (options = {}) => store.listMemoryRecallAudit({ ...options,
      limit: Math.max(1, Math.min(200, Number(options.limit) || 200)) }).map(audit => presentMemoryRecallAudit(store, audit)),
    readSessionMemoryHitSnapshot: sessionId => { requireSession(store, sessionId); return presentSessionMemoryHits(store, sessionId); },
    readSessionMemoryHitPage: (sessionId, options) => { requireSession(store, sessionId); return presentSessionMemoryHitsPage(store, sessionId, options); },
    readMemoryExecutionScope: (sessionId, claimed) => {
      const scope = extractor.resolveExecutionScope(sessionId, claimed);
      return { ...scope, scopeProof: scopeProofFor(store, { ...scope, sessionId }) };
    },
    readMemoryExtractionWindow: input => { extractor.resolveExecutionScope(input.sessionId); return store.readMemoryMessageWindow(input); },
    readMemoryExtractionCandidates: input => { extractor.resolveExecutionScope(input.sessionId, input); return store.readExtractionCandidates(input); },
    readMemoryExtractionProgress: (sessionId, backfill) => { extractor.resolveExecutionScope(sessionId); return extractor.extractionProgress(sessionId, backfill); },
    readLegacyMemoryClassificationPage: () => extractor.readLegacyClassificationPage(),
    readOrdinaryRecallInputs(scope) {
      const snapshot = recallSnapshot(store, scope, true);
      const owners = [["global","user:local"],["project",scope.projectId],["workerSession",scope.workerSessionId],["agent",scope.agentId]].filter(([,id]) => id);
      const preferences = store.selectAll(`SELECT m.id,m.owner_type,m.content,m.kind,m.created_at,m.applies_to_json,
        m.snapshot_revision,m.promotion_status,m.trust_level,m.source_type,m.expires_at,r.rule_json
        FROM json_each(?) o CROSS JOIN memories m JOIN memory_preference_rules r ON r.id=m.id
        WHERE m.owner_type=json_extract(o.value,'$[0]') AND m.owner_id=json_extract(o.value,'$[1]')
          AND (m.owner_type<>'workerSession' OR m.worker_session_id=m.owner_id) AND m.kind='preference' AND m.revoked_at IS NULL AND m.promotion_status='active'`, [JSON.stringify(owners)]);
      return { ...snapshot, preferences, startupRecorded: startupRecorded(scope.sessionId) };
    },
    readDispatchPreferences: (scope, profile, intent) => {
      assertScope(store, scope);
      const { selected, diagnostics } = recall.selectPreferences(scope, profile, intent);
      return { selected: selected.map(({id, snapshot_revision, owner_type, content}) =>
        ({id, snapshot_revision, owner_type, content})), diagnostics };
    },
    stageStandaloneMemoryAudit: (sessionId, records) => {
      stageDispatchAudits(store, records, requireSession(store, sessionId), null, new Date().toISOString());
      return true;
    },
    settleStandaloneMemoryAudit: (sessionId, ids, status) => {
      if (!["provider_accepted","provider_rejected","dispatch_failed"].includes(status)) fail("MEMORY_INJECTION_STATUS_INVALID");
      store.db.run(`UPDATE memory_dispatch_audits SET status=?,pending=1 WHERE session_id=? AND delivery_id IS NULL
        AND status='context_included' AND id IN (SELECT value FROM json_each(?))`, [status,sessionId,JSON.stringify(ids)]);
      return true;
    },
    hasDispatchAuditWork: () => hasDispatchAuditWork(store),
    projectDispatchAudit: () => { projectDispatchAudit(store); return true; },
    readMemoryRecallSnapshot: (scope, omitPreferences) => recallSnapshot(store, scope, omitPreferences),
    readMemoryStartupRecall: startupRecorded,
    readMemoryEmbeddingSnapshot: stamp => matchingMemory(store, stamp) ? store.getMemoryEmbedding(stamp.id) : null,
    readMemoryToolContext: input => operations.readToolContext(input),
    readMemoryToolOperation: input => {
      if (!["corptie_memory_get", "corptie_memory_list"].includes(input?.tool)) fail("HOST_TOOL_UNSUPPORTED");
      return operations.executeDatabaseOperation(input);
    },
    readHubDiscovery: (intent, scope) => { assertScope(store, scope); return hub.discover(intent, scope); },
    readActiveMemoryTools: sessionId => { requireSession(store, sessionId); return hub.listActiveTools(sessionId); },
    readMemoryTopicSnapshot: sessionId => topicSnapshot(store, sessionId)
  };
  const writes = {
    commitMemoryExtraction: input => {
      const { scopeProof, ...scope } = input.scope;
      assertScopeProof(store, { ...scope, sessionId: input.sessionId }, scopeProof);
      return extractor.commitExtraction(input);
    },
    commitLegacyMemoryClassification: input => extractor.commitLegacyClassifications(input),
    commitMemoryRecall: input => {
      const visibleNow = recallOwnerFilter(store, input.scope);
      const selected = resolveSelected(store, visibleNow, input.selected);
      const candidates = input.candidates.map(stamp => matchingMemory(store, stamp)).filter(visibleNow);
      return recall.recordDecision({ ...input, selected, candidates });
    },
    commitMemoryApplicablePreferences: (scope, profile, intent) => { assertScope(store, scope); return recall.applicablePreferences(scope, profile, intent); },
    commitMemoryInjection: ({ id, status }) => {
      if (!id) return false;
      if (!["context_included", "provider_accepted", "not_selected", "provider_rejected", "dispatch_failed", "context_omitted"].includes(status)) fail("MEMORY_INJECTION_STATUS_INVALID");
      const row = store.selectOne("SELECT selected_ids_json FROM memory_recall_audit WHERE id=?", [id]);
      if (!row) return false;
      const updated = store.updateMemoryRecallAuditInjection(id, status);
      if (updated && status === "provider_accepted") {
        for (const memoryId of JSON.parse(row.selected_ids_json)) {
          const memory = store.getMemory(memoryId);
          if (memory && active(memory)) store.touchMemory(memoryId);
        }
      }
      return updated;
    },
    commitMemorySelection: ({ scope, selected, touch }) => {
      const current = resolveSelected(store, recallOwnerFilter(store, scope), selected);
      if (touch) for (const memory of current) store.touchMemory(memory.id);
      return current.map(memory => store.getMemory(memory.id));
    },
    commitMemoryEmbedding: (stamp, vector) => {
      if (!matchingMemory(store, stamp)) return false;
      if (!Array.isArray(vector) || vector.length < 1 || vector.length > 8192 || vector.some(value => !Number.isFinite(value))) fail("MEMORY_EMBEDDING_INVALID");
      store.setMemoryEmbedding(stamp.id, vector); return true;
    },
    executeMemoryToolOperation: input => {
      if (!["corptie_memory_remember", "corptie_memory_update", "corptie_memory_revoke"].includes(input?.tool)) fail("HOST_TOOL_UNSUPPORTED");
      store.db.run("SAVEPOINT memory_tool_operation");
      try {
        const result = operations.executeDatabaseOperation(input);
        store.db.run("RELEASE memory_tool_operation");
        return result;
      } catch (error) {
        store.db.run("ROLLBACK TO memory_tool_operation");
        store.db.run("RELEASE memory_tool_operation");
        operations.recordOperationRefusal(input, error);
        return { rejected: true, error: { code: error.code ?? "MEMORY_OPERATION_FAILED", message: error.message,
          statusCode: error.statusCode ?? 409, stage: error.stage ?? null } };
      }
    },
    searchMemoryHub: (intent, scope, options) => { assertScope(store, scope); return hub.search(intent, scope, options); },
    proposeMemorySkill: (draft, options = {}) => {
      if (options.agentId && !store.getAgent(options.agentId)) fail("AGENT_NOT_FOUND");
      if (options.sourceSessionId) assertScope(store, { sessionId: options.sourceSessionId, agentId: options.agentId });
      return hub.proposeSkill(draft, options);
    },
    registerMemoryTool: (sessionId, ...args) => { requireSession(store, sessionId); return hub.registerActiveTool(sessionId, ...args); },
    commitMemoryTopicProfile: input => {
      const snapshot = topicSnapshot(store, input.sessionId);
      if (snapshot.scopeProof !== input.scopeProof || snapshot.profileHash !== input.expectedProfileHash || !snapshot.idle) return null;
      const reservation = store.getRuntimeState(`memory-topic-request:${input.sessionId}`);
      if (reservation?.requestId !== input.requestId) return null;
      store.upsertSessionMemoryTopics(input.sessionId, input.profile);
      return { profile: input.profile, profileHash: hash(input.profile) };
    },
    reserveMemoryTopicRequest: input => {
      const snapshot = topicSnapshot(store, input.sessionId);
      if (snapshot.session.sessionPurpose === "coordinationShadow" || snapshot.scopeProof !== input.scopeProof) return null;
      store.setRuntimeState(`memory-topic-request:${input.sessionId}`, { requestId: input.requestId });
      return snapshot;
    }
  };
  for (const [method, execute] of Object.entries(writes)) handlers[method] = request => runKnowledgeCommand(store, method, request, execute);
  for (const [name, kind] of Object.entries(memorySchedulerMethods)) {
    const method = `memoryScheduler${name[0].toUpperCase()}${name.slice(1)}`;
    const execute = (...args) => {
      // `finishMemoryExtractionJob` must settle jobs whose Session was deleted
      // after the job was selected; requiring a live Session there turns the
      // terminal-state write into a SESSION_NOT_FOUND and loops forever.
      if (["enqueueMemoryExtraction", "getMemoryExtractionProgress"].includes(name)) requireSession(store, args[0]);
      return store[name](...args);
    };
    handlers[method] = kind === "read" ? execute : request => runKnowledgeCommand(store, method, request, execute);
  }
  return Object.freeze(handlers);
}

function requireSession(store, sessionId) {
  const session = store.getSession(sessionId);
  if (!session || session.deletedAt) fail("SESSION_NOT_FOUND", 404);
  return session;
}
function assertScope(store, scope = {}) {
  const session = scope.sessionId ? requireSession(store, scope.sessionId) : null;
  if (session) for (const key of ["projectId", "workerSessionId", "agentId"]) {
    if (scope[key] != null && scope[key] !== session[key]) fail("MEMORY_SCOPE_MISMATCH");
  }
  const task = scope.workerSessionId ? store.getWorkerSession(scope.workerSessionId) : null;
  if (session?.sessionPurpose === "coordinationShadow" && !task) fail("MEMORY_SCOPE_MISMATCH");
  if (scope.workerSessionId && (!task || task.deleted_at || task.deletion_status || !task.legacy_session_id
      || scope.projectId && task.project_id !== scope.projectId
      || scope.agentId && task.role_id !== scope.agentId
      || session && !canAccessWorkerMemory(store, task, session))) fail("MEMORY_SCOPE_MISMATCH");
  if (scope.projectId && !store.getProject(scope.projectId)) fail("PROJECT_NOT_FOUND");
  return { session, task };
}
function scopeProofFor(store, scope) {
  const { session, task } = assertScope(store, scope);
  const route = session ? store.getLogicalSessionByLegacySessionId(session.id) : null;
  return hash({ scope, session: session ? { id: session.id, agentId: session.agentId, projectId: session.projectId,
    workerSessionId: session.workerSessionId, kind: session.sessionKind, archived: session.archived } : null,
  workerSession: task ? { id: task.id, projectId: task.project_id, legacySessionId: task.legacy_session_id,
    deletionStatus: task.deletion_status, ownershipRevision: task.ownership_revision } : null,
  route: route ? { logicalSessionId: route.logicalSessionId, bindingId: route.activeBinding?.bindingId, bindingState: route.activeBinding?.state,
    routingVersion: route.routingVersion, activeThreadId: route.activeThreadId, archived: route.archived } : null });
}
function assertScopeProof(store, scope, proof) {
  const current = scopeProofFor(store, scope);
  if (proof != null && current !== proof) fail("MEMORY_SCOPE_MISMATCH");
}
function visible(store, scope, omitPreferences) {
  const owners = [["workerSession", scope.workerSessionId], ["project", scope.projectId], ["global", "user:local"], ["agent", scope.agentId]].filter(([, id]) => id);
  const now = new Date().toISOString();
  return owners.flatMap(([type, id]) => store.selectAll(`SELECT * FROM memories
    WHERE owner_type=? AND owner_id=? AND (owner_type<>'workerSession' OR worker_session_id=owner_id) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
    ${omitPreferences === true ? "AND kind != 'preference'" : ""}
    ORDER BY confidence DESC, id LIMIT 500`, [type, id, now]));
}
function recallSnapshot(store, scope = {}, omitPreferences = false) {
  assertScope(store, scope);
  return { memories: visible(store, scope, omitPreferences) };
}
function matchingMemory(store, stamp) {
  const current = stamp?.id ? store.getMemory(stamp.id) : null;
  return current && !current.revoked_at && current.version === stamp.version && current.updated_at === stamp.updatedAt ? current : null;
}
function recallOwnerFilter(store, scope) {
  const { session } = assertScope(store, scope);
  const owners = new Map([["global", "user:local"]]);
  for (const [type, key] of [["workerSession", "workerSessionId"], ["project", "projectId"], ["agent", "agentId"]]) {
    if (scope[key] && (!session || session[key] === scope[key])) owners.set(type, scope[key]);
  }
  return memory => memory && owners.has(memory.owner_type) && owners.get(memory.owner_type) === memory.owner_id
    && (memory.owner_type !== "workerSession" || memory.worker_session_id === memory.owner_id);
}
function resolveSelected(store, visibleNow, stamps) {
  if (!Array.isArray(stamps) || stamps.length > 100) fail("MEMORY_SELECTION_INVALID");
  return stamps.map(stamp => matchingMemory(store, stamp)).filter(memory => visibleNow(memory) && active(memory));
}
function topicSnapshot(store, sessionId) {
  const session = requireSession(store, sessionId);
  const scopeProof = scopeProofFor(store, sessionMemoryScope(session));
  const task = session.workerSessionId ? store.getWorkerSession(session.workerSessionId) : null;
  const topicSessionId = task?.legacy_session_id ?? sessionId;
  const profile = store.getSessionMemoryTopics(topicSessionId)?.profile ?? null;
  return { session, profile, profileHash: hash(profile), scopeProof,
    taskTitle: task?.title ?? "",
    project: session.projectId ? store.getProject(session.projectId) : null,
    idle: topicSessionId === sessionId && !session.archived && session.status !== "running" && !store.getRunningAgentTaskForSession(sessionId)
      && store.listQueuedAgentTasksForSession(sessionId, 1).length === 0 };
}
function active(memory) { return memory.promotion_status === "active" && !memory.revoked_at && isTrustedMemory(memory)
  && (!memory.expires_at || Date.parse(memory.expires_at) > Date.now()); }
function hash(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function fail(code, statusCode = 409) { throw Object.assign(new Error(code), { code, statusCode }); }

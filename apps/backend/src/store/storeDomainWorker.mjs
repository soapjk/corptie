import { effectiveSessionArchivedSQL } from "./storedSessionProjection.mjs";
import { createPlatformOperationDatabase } from "./platformOperationDatabase.mjs";
import { createBenchmarkDatabase } from "./benchmarkDatabase.mjs";
import { readFailedStartupAllocation, readWorkerSessionStartupWorktree, readWorkerSessionWorktreeOccupancy } from "./taskWorktreeInspectionDomain.mjs";
import { readClaudeStoredSession, persistClaudeSessionIdentity } from "./claudeSessionIdentityDomain.mjs";
import { CollaborationRouter } from "../application/collaborationRouter.mjs";
import { readMcpInteractionRoute, createMcpInteractionItem, settleMcpInteractionItem } from "./mcpInteractionDomain.mjs";
import { McpRegistryDatabase } from "./mcpRegistryDatabase.mjs";
import { PlatformConfirmationService } from "../application/platformConfirmationService.mjs";
import { ensureBuiltinComputerUse, reconcileInterruptedSkillInstallations } from "./startupCatalogDomain.mjs";
import { providerTurnDigest } from "../observability/codeTaskObservability.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { createTaskSummaryDomain } from "./taskSummaryDomain.mjs";
import { createSessionToolBindingProjection } from "../application/sessionToolBindingProjection.mjs";
import { createSessionToolContextResolver } from "../application/sessionToolScope.mjs";
import { ProjectCodeStartupReceiptRepository, readProjectCodeContext } from "../project-code/projectCodeStartupReceiptRepository.mjs";
import { taskCollaborationEdges } from "../application/taskCollaborationEdges.mjs";
import { readBackendUpgradeBlockers, readDataRootMigrationBlockers } from "./dataRootMigrationBlockers.mjs";
import { createClientInspectorDatabase } from "./clientInspectorDatabase.mjs";
import { persistedProviderWorkspaceProof } from "../agent-provider/providerWorkspaceBindingService.mjs";
import { ensureFirstRunAssistantGreeting } from "../application/firstRunAssistantGreeting.mjs";
import { resolveDataRootLayout } from "../runtime/dataRootLayout.mjs";
import { environmentName } from "./storeDataLocation.mjs";
import { resumeQuickMessageIndex } from "./quickMessageIndex.mjs";
import { serializeStoreDomainError as serializeError } from "./storeDomainErrorWire.mjs";
import { encodeStoreWriteResult, ensureStoreWriteReceiptTable,
  readStoreWriteReceipt, recordStoreWriteReceipt } from "./storeWriteReceipts.mjs";
import { createSessionLaunchPreparationDomain } from "./sessionLaunchPreparationDomain.mjs";
import { createRuntimeQueueDomain } from "./runtimeQueueDomain.mjs";
import { createClientProjectionDomain } from "./clientProjectionDomain.mjs";
import { createSessionApplicationDomain } from "./sessionApplicationDomain.mjs";
import { createMemoryUserDomain } from "./memoryUserDomain.mjs";
import { createKnowledgeDomainBundle } from "./knowledgeDomainBundle.mjs";
import { createEntityPresentationDomain } from "./entityPresentationDomain.mjs";
import { createProjectWorkspaceDomain } from "./projectWorkspaceDomain.mjs";
import { createSessionInteractionDomain } from "./sessionInteractionDomain.mjs";
import { createProviderTerminalDomain } from "./providerTerminalDomain.mjs";
import { createCoordinationDatabaseDomain } from "./coordinationDomainCommands.mjs";
import { createProductEventDomain } from "./productEventDomain.mjs";
import { createProviderEventDomain } from "./providerEventDomain.mjs";
import { prepareKnowledgeWrite } from "./knowledgeDomainReceipts.mjs";
import { knowledgeDomainBundleOperations } from "./knowledgeDomainBundleContract.mjs";
import { memoryUserDomainOperations } from "./memoryUserDomainContract.mjs";
import { clientImageUploadDomainHandlers, prepareClientImageChunk } from "./clientImageUploadDomain.mjs";
import { messageDomainHandlers } from "./messageDomainCommands.mjs";
import { createSessionAbilityDomain } from "./sessionAbilityDomain.mjs";
import { providerSessionLifecycleDomainHandlers } from "./providerSessionLifecycleDomain.mjs";
import { getSessionReferenceData, getHistoricalSessionReferenceData, getCoordinationRequestForUserOperation } from "./sessionReferenceDomain.mjs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { trackOrdinaryAuthorityChanges } from "./ordinaryAuthorityChanges.mjs";
import { probeStoreWrite, writeProbes } from "./storeWriteAdmission.mjs";
import { CorptieStore } from "./corptieStore.mjs";
import { requireStoreDomainOperation, storeDomainOperations, storeDomainError,
  validateStoreDomainArguments } from "./storeDomainContract.mjs";

if (isMainThread || !parentPort || !["read", "write"].includes(workerData?.kind)) {
  throw new Error("The domain Store executor must run in a dedicated database Worker.");
}

const store = new CorptieStore({ dbPath: workerData.dbPath, configPath: workerData.configPath,
  dataRoot: workerData.dataRoot, manageProcessEnvironment: false });
let handlers;
let collectAuthorityChanges;
let refreshRuntimeConfiguration;
let initialized = false;
let gatewaySessions;
let notifications = null;

try {
  // Migrations use their own Worker before this facade is initialized. No
  // runtime index builds, configuration writes, or provider activity run here.
  if (workerData.dataRoot) store.layout = resolveDataRootLayout(workerData.dataRoot, environmentName);
  store.config = workerData.config ?? {};
  store.defaultProviderId = workerData.defaultProviderId ?? null;
  await store.initialize({ resolveDataPath: false, performMigrations: false,
    initializeRuntimeIndexes: false, readOnly: workerData.kind === "read" });
if (workerData.kind === "write") collectAuthorityChanges = trackOrdinaryAuthorityChanges(store.db.database);
const abilityHandlers = createSessionAbilityDomain(store);
const productEvents = createProductEventDomain(store);
const workProductEvents = {
  recordProductEvent(input) {
    const result = productEvents.recordProductEvent(input);
    if (result.outboxId) notifications.productEvents.push(result.outboxId);
    return result;
  }
};
const knowledge = createKnowledgeDomainBundle(store);
let terminal;
const coordination = createCoordinationDatabaseDomain(store, { productEvents: {
  recordProductEvent(input) {
    const publishAfterCommit = input.type === "WorkerSessionChanged" && input.payload?.action === "coordination-state"
      || input.type === "SessionCoordinationMilestone" || input.type === "SessionChannelMessageSent";
    return (publishAfterCommit ? workProductEvents : productEvents).recordProductEvent(input);
  }
}, artifactDomain: knowledge.artifactDomain,
  settleTerminal: args => terminal.settleProviderTerminal(args),
  defaultProviderId: workerData.defaultProviderId });
terminal = createProviderTerminalDomain(store, { productEvents: workProductEvents, mailbox: coordination.services.mailbox });
refreshRuntimeConfiguration = input => {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || !input.config || typeof input.config !== "object" || Array.isArray(input.config)
      || input.defaultProviderId !== null && typeof input.defaultProviderId !== "string"
      || Object.keys(input).some(key => !["config", "defaultProviderId"].includes(key))) {
    throw storeDomainError("STORE_RUNTIME_CONFIGURATION_INVALID", "A bounded runtime configuration snapshot is required.", 400);
  }
  store.config = input.config;
  store.defaultProviderId = input.defaultProviderId;
  coordination.services.collaboration.defaultProviderId = input.defaultProviderId;
};
const startupReceipts = new ProjectCodeStartupReceiptRepository({ store });
const toolBinding = createSessionToolBindingProjection({ store });
const resolveToolInvocation = createSessionToolContextResolver({ store, projectToolHostBinding: toolBinding.projectToolHostBinding });
const mcpRegistry = new McpRegistryDatabase(store);
const sessionApplication = createSessionApplicationDomain(store, { core: coordination.services.core, productEvents });
handlers = {
  readStoreWriteReceipt: requestId => readStoreWriteReceipt(store, requestId),
  ...createPlatformOperationDatabase(store),
  ...createBenchmarkDatabase(store),
  mcpCredentialMigrationReferences: (...args) => mcpRegistry.credentialMigrationReferences(...args),
  readClaudeStoredSession: id => readClaudeStoredSession(store, id),
  persistClaudeSessionIdentity: (id, agentSessionId) => persistClaudeSessionIdentity(store, id, agentSessionId),
  readMcpInteractionRoute: metadata => readMcpInteractionRoute(store, metadata),
  createMcpInteractionItem: (metadata, item) => createMcpInteractionItem(store, metadata, item),
  settleMcpInteractionItem: input => settleMcpInteractionItem(store, input),
  mcpList: (...args) => mcpRegistry.list(...args),
  mcpDefaultEnabledServerIds: (...args) => mcpRegistry.defaultEnabledServerIds(...args),
  readMcpInstallationForUpdate(id) {
    const server = mcpRegistry.get(id);
    return server && {...server, credentialRef:server.credentialRef};
  },
  mcpGet: (...args) => mcpRegistry.get(...args),
  mcpInstalledForRequest: (...args) => mcpRegistry.installedForRequest(...args),
  mcpListPackageVersions: (...args) => mcpRegistry.listPackageVersions(...args),
  mcpListForAgent: (...args) => mcpRegistry.listForAgent(...args),
  mcpAssignmentDetailsForAgent: (...args) => mcpRegistry.assignmentDetailsForAgent(...args),
  mcpDeletionImpact: (...args) => mcpRegistry.deletionImpact(...args),
  mcpRuntimeEvents: (...args) => mcpRegistry.runtimeEvents(...args),
  mcpLatestRuntimeEvent: (...args) => mcpRegistry.latestRuntimeEvent(...args),
  mcpCleanupRows: (...args) => mcpRegistry.cleanupRows(...args),
  mcpPackageReferenced: (...args) => mcpRegistry.packageReferenced(...args),
  mcpCredentialReferenced: (...args) => mcpRegistry.credentialReferenced(...args),
  mcpCleanupCount: (...args) => mcpRegistry.cleanupCount(...args),
  mcpRetainedVersion: (...args) => mcpRegistry.retainedVersion(...args),
  mcpAssignment: (...args) => mcpRegistry.assignment(...args),
  mcpEnabledServerRows: (...args) => mcpRegistry.enabledServerRows(...args),
  mcpInstallationRevisionRows: (...args) => mcpRegistry.installationRevisionRows(...args),
  mcpAgentServerRows: (...args) => mcpRegistry.agentServerRows(...args),
  mcpAgentRevisionRows: (...args) => mcpRegistry.agentRevisionRows(...args),
  mcpEnqueueCleanup: (...args) => mcpRegistry.enqueueCleanup(...args),
  mcpSaveVerified: (...args) => mcpRegistry.saveVerified(...args),
  mcpSetEnabled: (...args) => mcpRegistry.setEnabled(...args),
  mcpRecordRuntimeEvent: (...args) => mcpRegistry.recordRuntimeEvent(...args),
  mcpFinishCleanup: (...args) => mcpRegistry.finishCleanup(...args),
  mcpRetryCleanup: (...args) => mcpRegistry.retryCleanup(...args),
  mcpReplacePackage: (...args) => mcpRegistry.replacePackage(...args),
  mcpReplaceConfig: (...args) => mcpRegistry.replaceConfig(...args),
  mcpUpdateAssignment: (...args) => mcpRegistry.updateAssignment(...args),
  mcpRecordCheckSuccess: (...args) => mcpRegistry.recordCheckSuccess(...args),
  mcpRecordCheckFailure: (...args) => mcpRegistry.recordCheckFailure(...args),
  mcpRemove: (...args) => mcpRegistry.remove(...args),

  ...Object.fromEntries(Object.entries(messageDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  ...Object.fromEntries(Object.entries(providerSessionLifecycleDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  ...abilityHandlers,
  ...productEvents,
  ...coordination.handlers,
  ...createProjectWorkspaceDomain(store, coordination.services.childDelivery, sessionApplication),
  ...createEntityPresentationDomain(store),
  ...knowledge.handlers,
  ...createMemoryUserDomain(store),
  ...sessionApplication,
  ...createRuntimeQueueDomain(store, { core: coordination.services.core, mailbox: coordination.services.mailbox, requests: coordination.services.requests, productEvents: workProductEvents }),
  ...createClientProjectionDomain(store),
  ...createClientInspectorDatabase(store, (sessionId, logicalSessionId) =>
    coordination.handlers.coordinationTurnState({ sessionId, logicalSessionId })),
  ...createTaskSummaryDomain(store),
  ...createSessionLaunchPreparationDomain(store),
  ...terminal.handlers,
  ...createSessionInteractionDomain(store),
  ...createProviderEventDomain(store, { terminal }),
  ...Object.fromEntries(Object.entries(clientImageUploadDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  sshWorkspaceConnection: (...args) => store.sshWorkspaces.connection(...args),
  sshWorkspaceListConnections: (...args) => store.sshWorkspaces.listConnections(...args),
  sshWorkspaceLocation: (...args) => store.sshWorkspaces.location(...args),
  sshWorkspaceObservation: (...args) => store.sshWorkspaces.observation(...args),
  sshWorkspaceRemoveConnection: (...args) => store.sshWorkspaces.removeConnection(...args),
  sshWorkspaceRegisterConnection: (...args) => store.sshWorkspaces.registerConnection(...args),
  sshWorkspaceRegisterWorkspace: (...args) => store.sshWorkspaces.registerWorkspace(...args),
  sshWorkspaceRecordObservation: (...args) => store.sshWorkspaces.recordObservation(...args),
  sshWorkspaceRecordConnectionState: (...args) => store.sshWorkspaces.recordConnectionState(...args),
  // Migrate a legacy binding only on its first successful gateway dispatch.
  // The existing audit transaction fences late responses against a route switch.
  recordSkillRuntimeEvent({ fixedRoute, ...event }) {
    if (fixedRoute && event.stage === "tool-call" && event.status === "success") {
      store.db.run(`UPDATE provider_thread_bindings
        SET provider_metadata_json = json_set(provider_metadata_json, '$.toolDelivery', 'restricted_gateway')
        WHERE logical_session_id = ? AND binding_id = ? AND state = 'active'
          AND json_extract(provider_metadata_json, '$.toolDelivery') IS NULL`,
        [fixedRoute.logicalSessionId, fixedRoute.providerBindingId]);
    }
    return store.recordSkillRuntimeEvent(event);
  },
  readSessionToolMetadata: toolBinding.sessionToolMetadata,
  readSessionToolBinding: toolBinding.resolveToolHostBinding,
  readProspectiveSessionToolBinding: toolBinding.prospectiveToolHostBinding,
  readSessionToolInvocation(credentials) {
    const { context } = resolveToolInvocation(credentials);
    const { actorId, metadata, binding } = context;
    if (!credentials.artifactRead || !metadata.turnId) return { actorId, metadata, binding };
    const startup = startupReceipts.get(metadata.logicalSessionId);
    // A non-project Session has no startup receipt. Its read cursor is scoped
    // by the verified binding and live Turn, separate from project observations.
    const turnExecutionId = startup
      ? `turn_execution:${providerTurnDigest(startup, metadata.turnId)}`
      : `artifact_turn:${JSON.stringify([metadata.providerBindingId, metadata.turnId])}`;
    return { actorId, metadata: { ...metadata, turnExecutionId }, binding };
  },
  readWorkerSessionCollaborationEdges: () => taskCollaborationEdges(store),
  readProjectCodeContext: id => readProjectCodeContext(store, startupReceipts, id),
  requireProjectCodeStartupReceipt: id => startupReceipts.requireReady(id),
  readProjectStartupReceiptByReference: reference => startupReceipts.getByReference(reference),
  readDataRootMigrationBlockers: () => readDataRootMigrationBlockers(store),
  readBackendUpgradeBlockers: includeDetails => readBackendUpgradeBlockers(store, includeDetails),
  readDshTimelineRevisions: ids => [...store.listSessionTimelineRevisions(ids)],
  readProviderWorkspaceProof: input => persistedProviderWorkspaceProof(store, input),
  readFeishuBotInventory() {
    const assignments = new Map(store.listFeishuAssignments().map(row => [row.botId, row]));
    return store.listFeishuBots().map(bot => ({...bot, assignment:assignments.get(bot.id) ?? null, bindings:store.listFeishuBindings(bot.id)}));
  },
  readFeishuEnabledAssignmentBots: () => store.selectAll("SELECT a.bot_id FROM feishu_session_assignments a JOIN feishu_bots b ON b.id=a.bot_id WHERE b.enabled=1").map(row => row.bot_id),
  readEnabledFeishuAssignments: () => store.selectAll(`SELECT a.id, a.bot_id AS botId, a.session_id AS sessionId, b.profile, f.chat_id AS chatId, s.title, s.status
    FROM feishu_session_assignments a JOIN feishu_bots b ON b.id=a.bot_id AND b.enabled=1
    JOIN feishu_bindings f ON f.id=a.binding_id AND f.bot_id=b.id AND f.revoked_at IS NULL
    LEFT JOIN sessions s ON s.id=a.session_id WHERE f.chat_id IS NOT NULL`),
  advanceFeishuDeliveryCursor(sessionId, sequence) {
    const assignment = store.getFeishuAssignmentForSession(sessionId);
    if (!assignment || !store.getFeishuBot(assignment.botId)?.enabled) return null;
    store.updateFeishuAssignmentCursor(assignment.botId, sequence);
    return assignment;
  },
  releaseFeishuAssignment(botId, expectedAssignmentId) {
    const previous = store.getFeishuAssignmentForBot(botId);
    if (expectedAssignmentId !== undefined && previous?.id !== expectedAssignmentId)
      throw Object.assign(new Error("Feishu assignment changed."), {code:"TARGET_CHANGED",statusCode:409});
    store.releaseFeishuSession(botId);
    return previous;
  },
  feishuDeliveredItemIds: (id, seeds) => [...store.initializeFeishuDelivery(id, seeds)],
  listWorktreeManagementSessions: worktreeIds => store.selectAll(
    `SELECT l.active_workspace_id AS worktreeId, l.logical_session_id AS logicalSessionId,
       s.id AS sessionId, COALESCE(NULLIF(l.title,''), NULLIF(s.title,''), l.logical_session_id) AS title
     FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
     WHERE l.active_workspace_id IN (SELECT value FROM json_each(?))
       AND l.deleted_at IS NULL AND s.deleted_at IS NULL ORDER BY l.rowid`,
    [JSON.stringify(worktreeIds)]
  ),
  listWorktreeRepositoryRoots: () => store.selectAll(`SELECT r.repository_id AS id, w.canonical_root_path AS root
    FROM git_repositories r JOIN workspaces w ON w.workspace_id=r.workspace_id`),
  readFailedStartupAllocation: (...args) => readFailedStartupAllocation(store, ...args),
  readWorkerSessionStartupWorktree: (...args) => readWorkerSessionStartupWorktree(store, ...args),
  readWorkerSessionWorktreeOccupancy: (...args) => readWorkerSessionWorktreeOccupancy(store, ...args),
  readWorkspaceTransitionProviderSession(routeId) {
    const binding = store.getProviderThreadBinding(routeId);
    if (binding?.providerSessionId) return binding.providerSessionId;
    const previous = store.selectOne("SELECT source_thread_id FROM workspace_transitions WHERE new_thread_id=? ORDER BY updated_at DESC LIMIT 1", [routeId]);
    return previous ? store.getProviderThreadBinding(previous.source_thread_id)?.providerSessionId ?? null : null;
  },
  rankCollaborationResources: input => new CollaborationRouter({store}).route(input),
  initializeBenchmarkSchema() { store.createBenchmarkControlStore().initialize(); return true; },
  ensureBuiltinComputerUse: config => ensureBuiltinComputerUse(store, config),
  reconcileInterruptedSkillInstallations: () => reconcileInterruptedSkillInstallations(store),
  issuePlatformConfirmation: input => new PlatformConfirmationService({store}).issue(input),
  resolvePlatformConfirmation: (id, approved) => new PlatformConfirmationService({store}).resolve(id, approved),
  consumePlatformConfirmation: input => new PlatformConfirmationService({store}).consume(input),
  readWorkspaceHandoffPage({ sessionId, lastCompletedTurnId, cursor }) {
    if (!sessionId || !lastCompletedTurnId || lastCompletedTurnId.startsWith("corptie-empty:")) {
      return { items: [], cursor: null };
    }
    const edge = cursor ?? store.selectOne(`SELECT created_at, id FROM session_items
      WHERE session_id = ? AND turn_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    [sessionId, lastCompletedTurnId]);
    if (!edge) return { items: [], cursor: null, boundaryUnavailable: true };
    const rows = store.selectAll(`SELECT id, type, status, turn_status AS turnStatus,
      created_at, CASE WHEN length(COALESCE(presentation_text, text)) > 16000
        THEN substr(COALESCE(presentation_text, text), 1, 8000)
          || ' [… omitted; see the original Corptie message …] '
          || substr(COALESCE(presentation_text, text), -8000)
        ELSE COALESCE(presentation_text, text) END AS text
      FROM session_items WHERE session_id = ? AND (created_at, id) ${cursor ? "<" : "<="} (?, ?)
        AND type IN ('userMessage','agentMessage')
        AND COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning')
        AND turn_status IN ('completed','complete','succeeded')
      ORDER BY created_at DESC, id DESC LIMIT 12`, [sessionId, edge.created_at, edge.id]);
    const last = rows.at(-1);
    return { items: rows, cursor: rows.length === 12 ? { created_at: last.created_at, id: last.id } : null };
  },
  readWorkspaceTransitionCheckpoint(sessionId, bindingId) {
    const unsettled = store.listUnsettledSessionTurns(sessionId);
    const active = [...unsettled].reverse().find((turn) => !bindingId || turn.binding_id === bindingId)
      ?? unsettled.at(-1)
      ?? null;
    const completed = store.latestCompletedSessionTurn(sessionId, bindingId)
      ?? store.latestCompletedSessionTurn(sessionId);
    return {
      activeTurnId: active?.turn_id ?? null,
      lastCompletedTurnId: completed?.turn_id ?? null
    };
  },
  listProviderSessionBindings(providerId) {
    return [false, true].flatMap(archived => store.listSessions({archived})
      .filter(session => session.external?.provider === providerId && session.external.threadId)
      .map(session => session.external.threadId));
  },
  listProviderActiveThreads: providerId => activeProviderThreads(providerId, false),
  hasProviderActiveThread: providerId => activeProviderThreads(providerId, true),
  providerHasActiveRun(providerId) {
    return store.listSessions().some(session => session.external?.provider === providerId && sessionHasActiveRun(session));
  },
  invalidateProviderSessionProjections(providerId) {
    for (const archived of [false, true]) {
      for (const session of store.listSessions({archived})) {
        if (session.external?.provider === providerId) store.touchSessionProjectionDependency(session.id);
      }
    }
    return true;
  },
  firstRunHasProjects: () => Boolean(store.selectOne("SELECT 1 FROM projects LIMIT 1")),
  firstRunHasProviderUsage: id => store.sessionReadRepository.hasVisibleProvider(id),
  firstRunProjectSession: () => {
    const project = store.selectOne("SELECT id FROM projects ORDER BY created_at DESC LIMIT 1");
    const session = project && store.getProjectChatSession(project.id);
    return session ? { id: session.id } : null;
  },
  firstRunAssistantSession: () => store.selectOne(
    `SELECT s.id FROM sessions s JOIN session_capability_grants g ON g.session_id=s.id
      WHERE g.capability='platform.manage' AND g.revoked_at IS NULL
        AND s.session_kind='assistantChat' AND s.archived=0 AND s.deleted_at IS NULL
        AND s.project_id IS NULL
      ORDER BY s.created_at ASC, s.id LIMIT 1`) ?? null,
  ensureFirstRunAssistantGreeting: (...args) => { ensureFirstRunAssistantGreeting(store, ...args); return true; },
  getCoordinationRequestForUserOperation: operationId => getCoordinationRequestForUserOperation(store, operationId),
  getSessionReferenceData: (id, options) => getSessionReferenceData(store, id, options),
  getHistoricalSessionReferenceData: (...args) => getHistoricalSessionReferenceData(store, ...args)
};
  for (const operation of Object.values(storeDomainOperations)) {
    const executor = handlers[operation.method] ?? store[operation.method];
    if (typeof executor !== "function") throw new Error(`Declared Store method is missing: ${operation.method}`);
    if (executor.constructor?.name === "AsyncFunction") {
      throw new Error(`An asynchronous Store method cannot be a transaction command: ${operation.method}`);
    }
  }
  store.setStateDirtyListener(() => { if (notifications) notifications.stateDirty = true; });
  store.timelineMutationRepository.onProjectionChanged = (sessionId, item) => {
    if (!notifications || !gatewaySessions?.has(sessionId)) return;
    let items = notifications.items.get(sessionId);
    if (!items) notifications.items.set(sessionId, items = new Map());
    items.set(item.id, item);
  };
  store.setTimelineDirtyListener(change => {
    if (notifications) notifications.timelines.set(change.sessionId, change);
    else if (workerData.maintainQuickMessageIndex && change.quickMessagesGlobalChanged) parentPort.postMessage({type: "indexTimelineChanged", change});
  });
  if (workerData.kind === "write") store.scheduleArtifactIndex = () => parentPort.postMessage({ type: "artifactIndexChanged" });
  if (workerData.kind === "write") refreshGatewaySessions();
  initialized = true;
  parentPort.postMessage({ type: "ready" });

  // Deferred index setup. Only cheap, idempotent DDL and the batched quick-message
  // builder run here, and only after ready. The heavy receipt prune (hundreds of
  // thousands of rows on a production database) is NOT safe in this Worker: the
  // write port has a single slot, so a synchronous DELETE blocks every queued
  // write — including the startup's initializeReliableMessageSchema — until the
  // 10s execution deadline kills the backend. Receipt pruning now runs in the
  // detached post-startup maintenance Worker together with coordination repair.
  if (workerData.kind === "write") {
    setImmediate(() => runDeferredWriteMaintenance());
  }
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch { /* Preserve startup error. */ }
  parentPort.postMessage({ type: "fatal", error: serializeError(error) });
  parentPort.close();
}

function runDeferredWriteMaintenance() {
  // Schema for managed data roots is owned by the migration worker; these are
  // best-effort guards for ad-hoc and in-memory Stores (tests, isolated Workers).
  // A locked or read-only database must still serve reads.
  try { ensureStoreWriteReceiptTable(store.db); }
  catch (error) { console.warn(`[store-receipts] table unavailable: ${error?.message ?? error}`); }
  if (workerData.maintainQuickMessageIndex) {
    store.quickMessageBuild = resumeQuickMessageIndex(store);
  }
}

if (initialized) parentPort.on("message", message => {
  if (message?.type !== "execute" || typeof message.requestId !== "string") return;
  let committed = false;
  const timings = {};
  store.db.namedCommandActive = true;
  store.db.trackDependencies();
  notifications = { stateDirty: false, timelines: new Map(), items: new Map(), productEvents: [] };
  try {
    const operation = requireStoreDomainOperation(message.method,
      // Receipt lookup must be serviceable by the writer that just lost its
      // response; the caller is not allowed to send arbitrary reads here.
      message.method === "readStoreWriteReceipt" ? null : workerData.kind);
    validateStoreDomainArguments(message.runtimeConfiguration == null ? message.args : [message.args, message.runtimeConfiguration]);
    if (message.runtimeConfiguration != null) refreshRuntimeConfiguration(message.runtimeConfiguration);
    if (operation.kind === "write") {
      // A stable, allowlisted source avoids building and formatting a JS
      // stack for every SQL statement while this connection owns the writer.
      store.db.commandSource = operation.method;
      store.db.observability.deferSlowQueries = true;
      if (operation.method === "appendClientImageUpload") prepareClientImageChunk(message.args[0]);
      else if (Object.hasOwn(knowledgeDomainBundleOperations, operation.method) || Object.hasOwn(memoryUserDomainOperations, operation.method)) {
        prepareKnowledgeWrite(operation.method, message.args[0]);
      }
    }
    const execute = () => {
      if (message.method === "createUserMessageDelivery") assertMessageAdmission(message.args[0]);
      const result = handlers[operation.method]
        ? handlers[operation.method](...message.args)
        : store[operation.method](...message.args);
      if (result && typeof result.then === "function") {
        // A database command may not hold a transaction across arbitrary
        // asynchronous effects. Add a dedicated synchronous command instead.
        result.catch(() => {});
        throw storeDomainError("STORE_ASYNC_COMMAND_FORBIDDEN", "A database command attempted an asynchronous effect.", 500);
      }
      return result;
    };
    // The receipt and the mutation share one transaction: a missing receipt is
    // positive proof that SQLite rolled the write back. The encoded payload is
    // reused for the RPC response so a reconnecting reader hands the caller the
    // original result rather than a placeholder.
    const started = performance.now();
    let serializationMs = 0;
    let encoded = null;
    let answer;
    if (operation.kind === "write" && Object.hasOwn(writeProbes, operation.method)) {
      const probeStart = performance.now();
      answer = probeStoreWrite(store, operation.method, message.args, handlers, readSnapshot);
      timings.probeMs = Math.round(performance.now() - probeStart);
      timings.readOnlyResult = Boolean(answer);
    }
    const result = answer ? answer.value : operation.kind === "write"
      ? store.runInTransaction(() => {
          const value = execute();
          notifications.authorityChanges = collectAuthorityChanges(store.db.dependencies("write"));
          const beforeEncode = performance.now();
          const owners = new Set();
          try { encoded = encodeStoreWriteResult(value, owners); } catch { encoded = null; }
          serializationMs = performance.now() - beforeEncode;
          const receiptStart = performance.now();
          recordStoreWriteReceipt(store, message.requestId, operation.method, encoded, undefined, owners);
          timings.receiptMs = Math.round(performance.now() - receiptStart);
          return value;
        }, { statement: workerData.databaseStatement, timings })
      : readSnapshot(execute);
    committed = operation.kind === "write" && !answer;
    const databaseMs = Math.round(performance.now() - started - serializationMs);
    const beforePayload = performance.now();
    if (!committed) encoded = JSON.stringify({ value: result });
    if (encoded === null) {
      throw storeDomainError("STORE_WRITE_COMMITTED_RESULT_UNENCODABLE",
        "The write committed but its result could not be serialized.", 503, { committed: true, retryable: false });
    }
    const payload = new TextEncoder().encode(encoded);
    const maximum = Math.max(1024, Math.min(32 * 1024 * 1024, Number(workerData.maximumResultBytes) || 8 * 1024 * 1024));
    if (payload.byteLength > maximum) {
      throw storeDomainError(committed ? "STORE_WRITE_COMMITTED_RESULT_OVERSIZE" : "STORE_RESULT_TOO_LARGE",
        committed ? "The write committed but its result exceeds the RPC response limit."
          : "The operation result exceeded the bounded RPC response size.", 503,
        committed ? { committed: true, retryable: false } : {});
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      readTables: store.db.dependencies("read"), timings: { ...timings, databaseMs, serializationMs: Math.round(serializationMs + performance.now() - beforePayload), resultBytes: payload.byteLength },
      notifications: committed ? committedNotifications(message.method) : undefined, payload }, [payload.buffer]);
  } catch (error) {
    if (error?.databaseConnectionInvalid) {
      // The connection is unusable, so this Worker cannot answer anything else.
      // The committed write receipt survives in the database file: the parent
      // reaps this Worker, reopens a connection and settles the request from
      // that receipt instead of guessing.
      parentPort.postMessage({ type: "fatal", error: serializeError(error) });
      parentPort.close();
      return;
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, timings,
      notifications: committed ? committedNotifications(message.method) : undefined,
      error: serializeError(error) });
  } finally {
    notifications = null;
    store.db.namedCommandActive = false;
    store.db.commandSource = undefined;
    store.db.observability.flushSlowQueries();
  }
});

function readSnapshot(execute) {
  store.db.run("BEGIN DEFERRED");
  try {
    const value = execute();
    store.db.run("COMMIT");
    return value;
  } catch (error) {
    try { store.db.run("ROLLBACK"); } catch {
      error.databaseConnectionInvalid = true;
    }
    throw error;
  }
}

function assertMessageAdmission(input) {
  if (!input || typeof input !== "object") throw storeDomainError("MESSAGE_INPUT_INVALID", "Message input is required.", 400);
  const session = store.getSession(input.sessionId);
  const route = store.getLogicalSessionByLegacySessionId(input.sessionId);
  if (!session || session.deletedAt || session.archived || session.status === "deleted") {
    throw storeDomainError("SESSION_UNAVAILABLE", "Session is unavailable.", 409);
  }
  if (route?.activeBinding?.bindingId !== input.binding?.bindingId
    || route?.activeBinding?.state !== "active" || route?.transitionState) {
    throw storeDomainError("STALE_WORKSPACE_ROUTE", "Session binding changed before message admission.", 409);
  }
}

function activeProviderThreads(providerId, existsOnly) {
  const raw = "CASE WHEN json_valid(sessions.raw_json) THEN sessions.raw_json ELSE '{}' END";
  const thread = `CASE WHEN json_extract(${raw},'$.awaitingStartupBinding') THEN sessions.id
    ELSE COALESCE(b.provider_thread_id,json_extract(${raw},'$.threadId'),
      CASE WHEN ?='codex-app-server' AND substr(sessions.id,1,6)='codex:' THEN substr(sessions.id,7) ELSE sessions.id END) END`;
  const sql = `SELECT ${existsOnly ? "1" : thread + " AS threadId"} FROM sessions
    LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id AND l.deleted_at IS NULL
    LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
      AND b.logical_session_id=l.logical_session_id AND b.state='active'
    WHERE sessions.deleted_at IS NULL AND COALESCE(b.provider_id,sessions.provider)=?
      AND ${effectiveSessionArchivedSQL("l")}=0 AND COALESCE(json_extract(${raw},'$.activeTurnId'),'')<>''
      AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions sh JOIN logical_sessions sl ON sl.logical_session_id=sh.shadow_session_id WHERE sl.legacy_session_id=sessions.id)
      AND NOT EXISTS (SELECT 1 FROM coordination_requests rq JOIN logical_sessions rl ON rl.logical_session_id=rq.shadow_session_id WHERE rl.legacy_session_id=sessions.id)
    ${existsOnly ? "LIMIT 1" : "ORDER BY sessions.pinned DESC,sessions.sort_order ASC,sessions.updated_at DESC"}`;
  return existsOnly ? Boolean(store.selectOne(sql,[providerId])) : store.selectAll(sql,[providerId,providerId]).map(row => row.threadId);
}

function refreshGatewaySessions() {
  gatewaySessions = new Set(store.selectAll(`SELECT a.session_id FROM feishu_session_assignments a
    JOIN feishu_bots b ON b.id=a.bot_id AND b.enabled=1`).map(row => row.session_id));
}
function committedNotifications(method) {
  const feishuAssignmentsChanged = ["assignFeishuSession", "releaseFeishuAssignment", "deleteFeishuBot", "revokeFeishuBinding", "updateFeishuBindingChat", "updateFeishuBot"].includes(method);
  if (feishuAssignmentsChanged) refreshGatewaySessions();
  const writeTables = store.db.dependencies("write");
  const stateProjectionChanged = writeTables ? writeTables.includes("state_sync_clock") || writeTables.includes("state_change_log") : true;
  return { writeTables, authorityChanges: notifications.authorityChanges, stateProjectionChanged, feishuAssignmentsChanged,
    stateDirty: !["advanceSessionErasure","drainSessionErasurePage","markSessionMessagesRead","drainArtifactIndexJobs"].includes(method) || notifications.stateDirty, timelines: [...notifications.timelines.values()].map(change => notifications.items.has(change.sessionId) ? {...change, items: [...notifications.items.get(change.sessionId).values()]} : change), productEvents: notifications.productEvents };
}

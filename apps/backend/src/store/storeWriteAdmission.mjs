import { firstRunGreetingId } from "../application/firstRunProductGuide.mjs";
import { ensureBuiltinComputerUse } from "./startupCatalogDomain.mjs";
import { childManagementRelation } from "../application/childManagementRoute.mjs";
import { probeChildDeliveryApproval } from "./childDeliveryApprovalDomain.mjs";
import { PROVIDER_TERMINAL_TOPIC } from "./providerTerminalDomain.mjs";
import { readMailboxDispatchPage } from "./dispatchReadQueries.mjs";
import { probeKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";
import { knowledgeDomainBundleOperations } from "./knowledgeDomainBundleContract.mjs";
import { memoryUserDomainOperations } from "./memoryUserDomainContract.mjs";
import { needsCleanupMaintenance } from "./coordinationEffects.mjs";
import { planWorktreeAutoFollow } from "./worktreeAutoFollowDomain.mjs";
import { sessionReceiptPage } from "./sessionErasure.mjs";

// A probe may return a complete, read-only answer. Nothing computed here
// authorizes a later mutation. A miss always goes through the original command
// with current data, in a fresh transaction. Never retry a handler on BUSY.
const done = value => ({ value });
const mayDelegate = (store, { message }) => childManagementRelation(store, message.senderSessionId, message.recipientSessionId);

function mayReconcileBatch(store) {
  return store.records.sessionChannelMailbox.unknownBatches().some(batch => {
    const operation = store.getAgentTask(batch.operation_id);
    return operation?.deliveryId && store.getMessageDelivery(operation.deliveryId)?.providerTurnId;
  });
}

function schemaReady(store, tables, indexes) {
  const names = [...tables, ...indexes];
  const rows = store.selectAll("SELECT name,type FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))",
    [JSON.stringify(names)]);
  return rows.length === names.length && rows.every(row => row.type === (tables.includes(row.name) ? "table" : "index"));
}

// These handlers take positional arguments and use the Store transaction receipt.
// They never receive the operationId/args envelope consumed by runKnowledgeCommand.
const directWrites = new Set([
  "acknowledgeKnowledgeEffect", "drainArtifactIndexJobs",
  "stageStandaloneMemoryAudit", "settleStandaloneMemoryAudit", "projectDispatchAudit"
]);
const receiptProbes = Object.fromEntries(
  Object.values({ ...knowledgeDomainBundleOperations, ...memoryUserDomainOperations })
    .filter(({ kind, method }) => kind === "write" && !directWrites.has(method))
    .map(({ method }) => [method, (store, [request]) => probeKnowledgeCommand(store, method, request)])
);

export const writeProbes = Object.freeze({
  ...receiptProbes,
  initializeBenchmarkSchema(store) {
    if (schemaReady(store, ["benchmark_catalog_entries", "benchmark_experiments", "benchmark_sample_plans",
      "benchmark_attempts", "benchmark_receipt_links", "benchmark_run_reports", "benchmark_suite_reports",
      "benchmark_gate_policies", "benchmark_gate_decisions"], ["idx_benchmark_experiments_scope",
      "idx_benchmark_attempts_experiment", "idx_benchmark_decisions_experiment"])) return done(true);
  },
  initializeReliableMessageSchema(store) {
    if (!schemaReady(store, ["client_message_receipts", "client_command_receipts"],
      ["client_message_receipts_expiry", "idx_ended_receipt_wait", "idx_agent_operations_session_admission"])) return;
    const columns = store.selectAll("PRAGMA table_info(client_command_receipts)").map(row => row.name);
    if (columns.includes("result_json") && columns.includes("detail_request_hash")) return done({ ready: true });
  },
  initializeClientImageUploadSchema(store) {
    if (!schemaReady(store, ["client_image_uploads", "client_image_chunks"], ["client_image_uploads_expiry"])) return;
    const columns = store.selectAll("PRAGMA table_info(client_image_uploads)").map(row => row.name);
    if (columns.includes("generation") && columns.includes("removed_at")
        && !store.selectOne("SELECT 1 FROM client_image_uploads WHERE generation IS NULL LIMIT 1")) return done({ ready: true });
  },
  ensureFirstRunAssistantGreeting(store, [sessionId]) {
    if (store.getSessionItem(sessionId, firstRunGreetingId(sessionId))) return done(true);
  },
  ensureBuiltinComputerUse(store, [config]) {
    const current = ensureBuiltinComputerUse(store, config, true);
    if (current) return done(current);
  },
  reconcileInterruptedSkillInstallations(store) {
    if (!store.listPendingInstallOperations().length) return done([]);
  },
  prepareChildDeliveryApproval(store, args) {
    return probeChildDeliveryApproval(store, ...args);
  },
  settleTaskSessionExecution(store, [id], handlers) {
    const result = handlers.probeTaskSessionExecution(id);
    if (result) return done(result);
  },
  settleTaskWorkspaceContinuation(store, [id], handlers) {
    const result = handlers.probeTaskWorkspaceContinuation(id);
    if (result) return done(result);
  },
  reconcileTaskExecutionPage(store, [page], handlers) {
    const result = handlers.probeTaskExecutionPage(page);
    if (result) return done(result);
  },
  recoverProviderTerminalEffects(store) {
    if (!store.selectOne(`SELECT 1 FROM provider_terminal_outbox WHERE topic=? AND status='pending'
        AND json_extract(payload_json,'$.phase')='executing' LIMIT 1`, [PROVIDER_TERMINAL_TOPIC])) return done({ recovered: 0 });
  },
  ingestProviderEvent(store, args, handlers) {
    const result = handlers.probeProviderEvent(...args);
    if (result) return done(result);
  },
  ingestProviderObservation(store, args, handlers) {
    const result = handlers.probeProviderObservation(...args);
    if (result) return done(result);
  },
  saveProviderToolResults(store, args, handlers) {
    const result = handlers.probeProviderToolResults(...args);
    if (result) return done(result);
  },
  sessionChannelClaimDelivery(store, [id]) {
    if (!store.selectOne(`SELECT 1 FROM session_collaboration_deliveries WHERE delivery_id=?
        AND status IN ('pending','queued','failed')`, [id])) return done(null);
  },
  sessionChannelResolveDeliveryRoute(store, [id], handlers) {
    const envelope = handlers.sessionChannelGetDeliveryEnvelope(id);
    if (!envelope || !mayDelegate(store, envelope)) return done(handlers.sessionChannelResolveDeliveryRoute(id));
  },
  coordinationShadowChannelRecipient(store, [envelope]) {
    if (!mayDelegate(store, envelope)) return done(null);
  },
  channelMailboxRecoverInterruptedBatches(store) {
    const records = store.records.sessionChannelMailbox;
    if (!records.rejectedOutbox().length && !records.incompleteBatches().length) return done(undefined);
  },
  channelMailboxReconcileUncertainBatches(store) {
    if (!mayReconcileBatch(store)) return done(undefined);
  },
  channelMailboxCandidates(store, [id], handlers) {
    if (!handlers.sessionChannelGetDeliveryEnvelope(id)) return done([]);
  },
  channelMailboxWaitMs(store, [id], handlers) {
    const records = store.records.sessionChannelMailbox;
    if (records.manualRequest(id)?.manual_requested || records.batchForDelivery(id)
        || !handlers.sessionChannelGetDeliveryEnvelope(id)) return done(0);
  },
  sessionMailboxValidate(store, [row], handlers) {
    if (!row.channel_delivery_id) return done(handlers.sessionMailboxValidate(row));
  },
  synchronizeChannelDeliveryQueue(store, [{ after = 0, maxAttempts = 3 } = {}], handlers) {
    if (!after && mayReconcileBatch(store)) return;
    if (!handlers.channelMailboxListWakeDeliveries(1, maxAttempts, after).length) {
      return done({ queued: [], hasMore: false, nextCursor: 0 });
    }
  },
  synchronizeMailboxQueuePage(store, [{ after = 0, pendingAfter = 0, limit = 100 } = {}]) {
    if (!after && store.records.sessionMailbox.pendingPage(pendingAfter, 1).length) return;
    const page = readMailboxDispatchPage(store.db, { after, limit: Math.max(1, Math.min(100, Number(limit) || 100)) });
    if (!page.rows.length) return done({ queued: [], nextCursor: page.nextCursor });
  },
  removeUnstartedCoordinationMessage(store, [sessionId, itemId]) {
    const item = store.getSessionItem(sessionId, itemId);
    if (!item || item.turnId) return done(false);
  },
  claimClientCommandReceipt(store, [input], handlers) {
    if (handlers.readClientCommandReceipt(input.principal, input.requestId)) {
      return done(handlers.claimClientCommandReceipt(input));
    }
  },
  settleClientCommandReceipt(store, [principal, requestId, status], handlers) {
    const row = handlers.readClientCommandReceipt(principal, requestId);
    if (row?.status !== "dispatching" && !(row?.status === "unknown" && row.kind === "send" && status === "accepted")) {
      return done({ changed: false });
    }
  },
  cleanupClientImageUploads(store) {
    if (!store.selectOne("SELECT 1 FROM client_image_uploads WHERE expires_at<=? LIMIT 1", [Date.now()])) return done({ removed: 0 });
  },
  pruneExpiredReliableMessageReceipts(store, [cutoff]) {
    if (!store.selectOne("SELECT 1 FROM client_message_receipts WHERE expires_at<? LIMIT 1", [cutoff])) return done({ removed: 0 });
  },
  drainSessionErasurePage(store, [id]) {
    const row = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=?", [id]);
    if (!row) return done(null);
    const job = JSON.parse(row.targets_json);
    if (job.historyPage == null) return done(job);
  },
  advanceSessionErasure(store, [id, target, after = 0]) {
    const row = store.selectOne("SELECT logical_id FROM session_erasure_jobs WHERE session_id=?", [id]);
    if (!row) return done(undefined);
    // Most pages have nothing to erase. Skip the write lock and its own receipt.
    if (target === "complete") {
      const page = sessionReceiptPage(store, id, row.logical_id, after);
      if (page.next != null && !page.matches.length) return done(page.next);
    }
  },
  drainArtifactIndexJobs(store) {
    if (!store.selectOne("SELECT 1 FROM artifact_index_jobs LIMIT 1")) return done({ processed: 0, hasMore: false });
  },
  acknowledgeKnowledgeEffect(store, [id]) {
    if (!store.selectOne("SELECT 1 FROM event_outbox WHERE outbox_id=? AND topic='knowledge-effects' AND json_extract(payload_json,'$.owner')='knowledge'", [id])) return done(true);
  },
  resolveTaskDeliveryProof(store, args, handlers) {
    if (store.getTaskDeliveryBinding(args[0])) return done(handlers.resolveTaskDeliveryProof(...args));
  },
  markProductEventPublished(store, [id]) {
    if (typeof id === "string" && id.startsWith("product-event:") &&
        !store.selectOne("SELECT 1 FROM event_outbox WHERE outbox_id=?", [id])) return done({ published: true, outboxId: id });
  },
  acknowledgeProviderOutbox(store, [id]) {
    if (!store.selectOne("SELECT 1 FROM event_outbox WHERE outbox_id=?", [id])) return done(false);
  },
  coordinationShadowReconcileMailbox(store, [mainId], handlers) {
    if (!handlers.coordinationShadowReconcileMailbox(mainId, true)) return done(undefined);
  },
  sessionMailboxDispatchDecision(store, [operation], handlers) {
    const decision = handlers.sessionMailboxDispatchDecision(operation, true);
    if (decision) return done(decision);
  },
  sessionMailboxCanDispatchOperation(store, [operation], handlers) {
    const decision = handlers.sessionMailboxDispatchDecision(operation, true);
    if (decision) return done(decision.allowed);
  },
  sessionMailboxValidateOperation(store, [operation], handlers) {
    if (!operation.source?.mailboxMessageId) return done(undefined);
    const row = store.records.sessionMailbox.byId(operation.source.mailboxMessageId);
    if (!row?.channel_delivery_id) return done(handlers.sessionMailboxValidateOperation(operation));
  },
  markSessionMessagesRead(store, [sessionId, through, reportChange]) {
    const position = store.sessionEventRepository.sessionReadPosition(sessionId, through, true);
    if (position) return done({ lastAgentMessageSequence: position.latest,
      lastReadMessageSequence: position.alreadyRead, ...(reportChange ? { changed: false } : {}) });
  },
  claimDueScheduledSessionTasks(store, [input = {}]) {
    if (!store.automationRepository.dueScheduledSessionTasks({ ...input, limit: 1 }).length) return done([]);
  },
  maintainCleanupClaims(store, [hostId, liveClaims]) {
    if (!needsCleanupMaintenance(store, hostId, liveClaims)) return done(undefined);
  },
  changeWorktreeAutoFollow(store, args) {
    const plan = planWorktreeAutoFollow(store, ...args);
    if (!plan.changed) return done(plan);
  },
  advanceFeishuDeliveryCursor(store, [sessionId, sequence]) {
    const assignment = store.getFeishuAssignmentForSession(sessionId);
    if (!assignment || !store.getFeishuBot(assignment.botId)?.enabled) return done(null);
    if (assignment.lastEventSequence >= (Number(sequence) || 0)) return done(assignment);
  },
  markFeishuItemDelivered(store, [id, item]) {
    if (store.selectOne("SELECT 1 FROM feishu_delivered_items WHERE assignment_id=? AND item_id=?", [id, item])) return done(undefined);
  },
  feishuDeliveredItemIds(store, [id, seeds = []]) {
    const row = store.selectOne("SELECT delivery_initialized FROM feishu_session_assignments WHERE id=?", [id]);
    if (!row) return done([]);
    if (row.delivery_initialized) {
      const ids = [...new Set(seeds.filter(Boolean))];
      return done([...store.feishuRepository.visibleDeliveredItems(id, ids)]);
    }
  },
  recordRuntimeQueueBlock(store, args, handlers) {
    return handlers.probeRuntimeQueueBlock(...args);
  },
  decideRuntimeQueueOperation(store, args, handlers) {
    // Resolving a delegated channel may reserve a shadow or request recovery.
    if (args[0]?.source?.type === "session_channel") return;
    const answer = handlers.probeRuntimeQueueDecision(...args);
    if (answer) return done(answer);
  },
  sessionMailboxReportDispatchBlock(store, [operation]) {
    if (operation?.status !== "failed") return done(undefined);
  },
  releaseLiveQueuedMessage(store, [sessionId, taskId]) {
    const task = store.getAgentTask(taskId);
    if (task?.sessionId !== sessionId || task.status !== "queued" || !task.source.liveDispatchReserved) return done(false);
  },
  claimCoordinationEffect(store, [id], handlers) {
    const effect = handlers.readCoordinationEffect(id);
    if (!effect || effect.status !== "pending" || effect.phase !== "pending"
        || effect.readyAt > new Date().toISOString()) return done(null);
  },
  claimProviderTerminalEffect(store, [id]) {
    if (!store.selectOne(`SELECT 1 FROM provider_terminal_outbox WHERE outbox_id=? AND topic=? AND status='pending'
        AND json_extract(payload_json,'$.phase')='pending'`, [id, PROVIDER_TERMINAL_TOPIC])) return done(null);
  }
});

// Run on the owning connection to preserve per-session queue order. Enforce
// read-only mode in SQLite even if a helper later gains a hidden side effect.
export function probeStoreWrite(store, method, args, handlers, snapshot) {
  if (!Object.hasOwn(writeProbes, method)) return;
  const db = store.db.database;
  db.exec("PRAGMA query_only=ON");
  try { return snapshot(() => writeProbes[method](store, args, handlers)); }
  finally {
    try { db.exec("PRAGMA query_only=OFF"); }
    catch (error) { error.databaseConnectionInvalid = true; throw error; }
  }
}

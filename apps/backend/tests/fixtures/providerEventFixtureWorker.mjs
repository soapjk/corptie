import { parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "../../src/store/corptieStore.mjs";
import { CollaborationCore } from "../../src/collaboration/collaborationCore.mjs";
import { join } from "node:path";
const store = new CorptieStore({ ...workerData.paths, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, performMigrations: workerData.action === "seed", initializeRuntimeIndexes: false });
  let value;
  if (workerData.action === "seed") {
    const core = new CollaborationCore(store);
    const agent = store.createAgent({ id: "agent:events", name: "Events", role: "independentContributor" });
    store.createProject({ id: "work:one", name: "Events", contributorAgentIds: [agent.agentId], primaryAgentId: agent.agentId });
    store.createWorkerSession({ id: "session:one", projectId: "work:one", title: "Events", mainAgentId: agent.agentId });
    store.createSession({ id: "session:one", title: "Events", provider: "test-provider", status: "running", agentId: agent.agentId,
      sessionKind: "worker", projectId: "work:one", logicalSessionId: "session:one", workerSessionId: "session:one" });
    const route = store.createLogicalSessionRoute({ logicalSessionId: "session:one", legacySessionId: "session:one",
      providerId: "test-provider", providerThreadId: "thread:one", providerSessionId: "native:one", bindingId: "binding:one",
      boundCwd: workerData.paths.dataRoot, sessionName: "Events" });
    core.bindSession({ agentId: agent.agentId, sessionId: "session:one" });
    store.createUserMessageDelivery({ deliveryId: "delivery:one", messageId: "message:one", sessionId: "session:one",
      binding: route.activeBinding, agentId: agent.agentId, text: "work", source: { type: "desktop" } });
    store.updateMessageDelivery("delivery:one", { status: "dispatching", incrementAttempt: true });
    store.claimAgentTask("message:one");
    store.updateAgentTask("message:one", { targetTurnId: "turn:one" });
    const timestamp = new Date().toISOString(), root = workerData.paths.dataRoot;
    store.upsertGitWorkspaceSnapshot({ repository: { id: "repository:chat", commonGitDirCanonicalPath: join(root, ".git"),
      discoveredAt: timestamp, lastValidatedAt: timestamp }, inventoryVersion: "fixture:one", observedAt: timestamp,
      worktrees: [{ worktreeId: "worktree:chat", path: root, canonicalPath: root, gitDirCanonicalPath: join(root, ".git"),
        isMain: true, availability: "available", headOid: "a".repeat(40), branchRef: "refs/heads/main", branchName: "main", detached: false }] });
    store.createSession({ id: "session:chat", title: "Discussion", provider: "test-provider", status: "complete",
      agentId: agent.agentId, sessionKind: "projectChat", projectId: "work:one", cwd: root });
    const chat = store.createLogicalSessionRoute({ logicalSessionId: "logical:chat", legacySessionId: "session:chat",
      providerId: "test-provider", providerThreadId: "thread:chat", providerSessionId: "native:chat", bindingId: "binding:chat",
      repositoryId: "repository:chat", worktreeId: "worktree:chat", boundCwd: root, sessionName: "Discussion" });
    store.createWorktreeIntegrationJob({ id: "merge:chat", repositoryId: "repository:chat", status: "paused", phase: "conflict",
      planFingerprint: "fixture", details: { dispatchSafety: { blockedWorktreeIds: ["worktree:chat"] } } });
    value = { binding: { ...route.activeBinding, sessionId: "session:one" },
      chat: { sessionId: "session:chat", logicalSessionId: "logical:chat", bindingId: chat.activeBinding.bindingId,
        routingVersion: chat.routingVersion, providerId: "test-provider", providerSessionId: "native:chat" } };
  } else if (["queue", "queueChat"].includes(workerData.action)) {
    const sessionId = workerData.action === "queueChat" ? "session:chat" : "session:one";
    store.updateAgentTask("message:one", { status: "completed" });
    store.updateMessageDelivery("delivery:one", { status: "completed" });
    store.upsertSession({ ...store.getSession(sessionId), status: "complete", external: {
      ...store.getSession(sessionId).external, activeTurnId: null } });
    const core = new CollaborationCore(store, { initialize: false });
    core.bindSession({ agentId: "agent:events", sessionId });
    const route = store.getLogicalSessionByLegacySessionId(sessionId);
    store.createUserMessageDelivery({ deliveryId: "delivery:queue", messageId: "message:queue", sessionId,
      binding: route.activeBinding, agentId: "agent:events", text: "queued work", source: { type: "desktop" } });
    value = store.getAgentTask("message:queue");
  } else if (["retiredContinuation", "restartRetired", "restartAttempted"].includes(workerData.action)) {
    const messageId = "mailbox:retired", operationId = "work:retired";
    const link = { planId: "plan:replaced", generation: 1, stepIds: ["step:old"] };
    const time = new Date().toISOString();
    store.createUserMessageDelivery({ deliveryId: messageId, messageId: operationId, sessionId: "session:one",
      binding: store.getLogicalSession("session:one").activeBinding, agentId: "agent:events", text: "retired",
      source: { type: "mailbox_event", mailboxMessageId: messageId, checklistContinuation: link } });
    store.db.run(`INSERT INTO session_mailbox_messages(message_id,recipient_session_id,operation_id,source_type,source_id,
      authorization_json,created_at,updated_at) VALUES(?,'session:one',?,'system',?,?,?,?)`,
      [messageId,operationId,operationId,JSON.stringify({purpose:"checklist_continuation",...link}),time,time]);
    store.db.run("UPDATE agent_operations SET priority=1000 WHERE operation_id=?", [operationId]);
    if (workerData.action !== "retiredContinuation") {
      store.claimAgentTask(operationId);
      store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?", [
        JSON.stringify({restartRecovery:{state:"awaiting_provider_receipt"}}),operationId]);
      store.updateMessageDelivery(messageId, {status:"failed",lastError:"PROVIDER_RECEIPT_MISSING",
        attemptCount:workerData.action === "restartAttempted" ? 1 : 0});
    }
    value = store.getAgentTask(operationId);
  } else if (workerData.action === "attachDispatch") {
    const work = store.getAgentTask("message:queue");
    store.updateAgentTask(work.operationId, {source:{...work.source, coordinationDispatchId:"dispatch:test"}});
    const parent = store.createWorkerSession({id:"session:parent", projectId:"work:one", title:"Parent", mainAgentId:"agent:events"});
    store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,
      idempotency_key,request_json,runtime_json,mode_at_admission,target_worker_session_id,operation_id,status,created_at,updated_at)
      VALUES('dispatch:test','session:parent',?,'agent:events','once','{}','{}',0,'session:one',?,'queued',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [parent.id,work.operationId]);
    value = store.getAgentTask(work.operationId);
  } else if (workerData.action === "queueTerminal") {
    store.upsertSessionTurn({ sessionId: "session:one", bindingId: "binding:one", routingVersion: 1,
      turnId: "turn:queue", executionStatus: "completed", startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    store.updateAgentTask("message:queue", { status: "completed", targetTurnId: "turn:queue" });
  } else if (workerData.action === "startMerge") {
    store.updateWorktreeIntegrationJob("merge:chat",{status:"running",phase:"merging"});
  } else if (workerData.action === "queueAutonomous") {
    const task = store.getAgentTask("message:queue");
    value = store.updateAgentTask(task.operationId, { source: { ...task.source, type: "scheduled_session_task" } });
  } else if (workerData.action === "rejectTerminal") {
    store.db.run(`CREATE TRIGGER reject_terminal BEFORE INSERT ON provider_terminal_outbox WHEN NEW.topic='provider-terminal-effects:v1'
      BEGIN SELECT RAISE(ABORT, 'terminal outbox fault'); END;`);
  } else if (workerData.action === "toolStats") {
    value = store.selectOne(`SELECT
      (SELECT COUNT(*) FROM provider_event_inbox WHERE event_type LIKE 'tool.%') AS inbox,
      (SELECT COUNT(*) FROM session_events WHERE type LIKE 'tool.%') AS events,
      (SELECT COUNT(*) FROM session_timeline_change_log WHERE item_id LIKE 'probe-tool:%') AS changes,
      (SELECT COUNT(*) FROM store_write_receipts WHERE method='saveProviderToolResults') AS receipts,
      (SELECT MAX(length(result_json)) FROM store_write_receipts WHERE method='saveProviderToolResults') AS bytes`);
  } else if (workerData.action === "snapshot") {
    value = { task: store.getWorkerSession("session:one"), work: store.getAgentTask("message:one"),
      turn: store.getSessionTurn("session:one", "binding:one", "turn:one"),
      inbox: store.providerInboxEvent("test-provider", "native:one", "terminal:one"),
      effects: store.selectAll("SELECT * FROM event_outbox WHERE topic='provider-terminal-effects:v1'"),
      product: store.selectAll("SELECT * FROM event_outbox WHERE topic='product-events'") };
  } else throw new Error("Unknown fixture action");
  await store.close({ checkpoint: false });
  parentPort.postMessage({ value });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch {}
  parentPort.postMessage({ error: error.stack ?? error.message });
}
parentPort.close();

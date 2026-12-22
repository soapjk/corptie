import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import {
  reconcileAuthoritativeRunState,
  sessionHasActiveRun
} from "../src/utils/sessionPresentation.mjs";
import {
  agentWorkPreDeliveryRetryDecision,
  agentWorkFailureMessage,
  assertAgentWorkSessionReference,
  interruptedAgentWorkRecoveryPatch,
  shouldReportAgentWorkQueued,
  userMessageStatusForAgentWork
} from "../src/utils/agentWorkQueue.mjs";

test("transient pre-delivery failures are retried without resending delivered work", () => {
  assert.deepEqual(agentWorkPreDeliveryRetryDecision({
    errorCode: "WORKSPACE_INSPECTION_TRANSIENT",
    previousRetryCount: 0
  }), {
    retryCount: 1,
    shouldRetry: true
  });
  assert.deepEqual(agentWorkPreDeliveryRetryDecision({
    errorCode: "SESSION_BUSY",
    previousRetryCount: 3
  }), {
    retryCount: 4,
    shouldRetry: false
  });
  assert.deepEqual(agentWorkPreDeliveryRetryDecision({
    errorCode: "WORKSPACE_INSPECTION_TRANSIENT",
    targetTurnId: "turn-already-delivered"
  }), {
    retryCount: 0,
    shouldRetry: false
  });
  assert.deepEqual(agentWorkPreDeliveryRetryDecision({
    errorCode: "WORKSPACE_UNAVAILABLE"
  }), {
    retryCount: 0,
    shouldRetry: false
  });
});

test("Provider failure objects become SQLite-safe Agent work messages", () => {
  assert.equal(agentWorkFailureMessage(null), null);
  assert.equal(agentWorkFailureMessage("Provider stopped."), "Provider stopped.");
  assert.equal(agentWorkFailureMessage({
    code: "CLAUDE_REQUEST_FAILED",
    message: "Claude Provider request failed.",
    retryable: true
  }), "Claude Provider request failed.");
  assert.equal(agentWorkFailureMessage({ code: "UNKNOWN" }), '{"code":"UNKNOWN"}');
});

async function fixture() {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-work-queue-test-"));
  const dbPath = join(directory, "corptie.sqlite");
  const store = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
  await store.initialize();
  const core = new CollaborationCore(store);
  core.registerAgent({ agentId: "agent-b", name: "Agent B" });
  core.bindSession({ agentId: "agent-b", sessionId: "codex:thread-b" });
  core.bindSession({ agentId: "agent-b", sessionId: "codex:thread-c" });
  return { directory, dbPath, store };
}

function enqueue(store, overrides) {
  return store.enqueueAgentTask({
    operationId: overrides.operationId,
    agentId: "agent-b",
    sessionId: overrides.sessionId ?? "codex:thread-b",
    kind: overrides.kind,
    priority: overrides.priority,
    text: overrides.text ?? overrides.operationId,
    source: { type: overrides.kind },
    localVisibility: overrides.kind === "collaboration" ? "status_only" : "normal",
    createdAt: overrides.createdAt
  });
}

test("an idle Agent's first message starts without a queue notice", () => {
  assert.equal(shouldReportAgentWorkQueued({}), false);
});

test("a message reports queued when an Agent is busy or work is ahead", () => {
  assert.equal(shouldReportAgentWorkQueued({ sessionHasActiveRun: true }), true);
  assert.equal(shouldReportAgentWorkQueued({ hasRunningTask: true }), true);
  assert.equal(shouldReportAgentWorkQueued({ queuedTasksAhead: 1 }), true);
});

test("orphaned dispatched work is cancelled while pre-dispatch work is requeued", () => {
  assert.deepEqual(interruptedAgentWorkRecoveryPatch({
    status: "running",
    targetTurnId: "turn-interrupted"
  }), {
    status: "cancelled",
    cancellation: { actor: "runtime_recovery", reason: "PROVIDER_STOPPED_AFTER_DISPATCH" },
    lastError: "Provider stopped after dispatch; message was not resent."
  });
  assert.deepEqual(interruptedAgentWorkRecoveryPatch({
    status: "running",
    targetTurnId: null
  }), {
    status: "queued",
    startedAt: null,
    targetTurnId: null,
    lastError: "Provider stopped before dispatch; work was requeued."
  });
  assert.deepEqual(interruptedAgentWorkRecoveryPatch({
    status: "running",
    targetTurnId: "turn-interrupted",
    source: { type: "workspace-continuation" }
  }), {
    status: "queued",
    startedAt: null,
    targetTurnId: null,
    lastError: "Provider stopped before the workspace continuation settled; it was requeued."
  });
});

test("queued work remains routed to its own Session when the Agent current Session changes", () => {
  const task = {
    sessionId: "codex:task-session",
    source: { type: "desktop" }
  };
  const reference = {
    sessionId: "codex:task-session",
    providerSessionId: "provider:task"
  };

  assert.equal(assertAgentWorkSessionReference(task, reference), reference);
  assert.throws(
    () => assertAgentWorkSessionReference(task, {
      sessionId: "codex:agent-current-session",
      providerSessionId: "provider:other"
    }),
    (error) => error.code === "AGENT_WORK_ROUTE_MISMATCH"
  );
});

test("workspace continuation is locked to the committed Provider binding and routing version", () => {
  const task = {
    sessionId: "codex:stable-work-session",
    source: {
      type: "workspace-continuation",
      productSessionId: "codex:stable-work-session",
      logicalSessionId: "logical:work-session",
      bindingId: "binding:new-worktree",
      providerSessionId: "provider:new-worktree",
      routingVersion: 2
    }
  };
  const reference = {
    sessionId: "codex:stable-work-session",
    logicalSessionId: "logical:work-session",
    bindingId: "binding:new-worktree",
    providerSessionId: "provider:new-worktree",
    routingVersion: 2
  };

  assert.equal(assertAgentWorkSessionReference(task, reference), reference);
  assert.throws(
    () => assertAgentWorkSessionReference(task, { ...reference, routingVersion: 3 }),
    (error) => error.code === "STALE_WORKSPACE_CONTINUATION"
  );
});

test("durable work lifecycle maps to provider-neutral user message status", () => {
  assert.equal(userMessageStatusForAgentWork("queued"), "queued");
  assert.equal(userMessageStatusForAgentWork("running"), "preparing");
  assert.equal(userMessageStatusForAgentWork("completed"), "consumed");
  assert.equal(userMessageStatusForAgentWork("failed"), "failed");
  assert.equal(userMessageStatusForAgentWork("cancelled"), "cancelled");
  assert.equal(userMessageStatusForAgentWork("future-state"), null);

});

test("user instructions are selected before older collaboration work", async () => {
  const { directory, store } = await fixture();
  try {
    enqueue(store, {
      operationId: "collaboration-1",
      kind: "collaboration",
      priority: 50,
      createdAt: "2026-07-17T00:00:00.000Z"
    });
    enqueue(store, {
      operationId: "user-1",
      kind: "user",
      priority: 100,
      createdAt: "2026-07-17T00:00:01.000Z"
    });

    assert.deepEqual(
      store.listQueuedAgentTasks("agent-b").map((item) => item.operationId),
      ["user-1", "collaboration-1"]
    );
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test("one Session stays serial while two Sessions sharing an Agent run concurrently", async () => {
  const { directory, store } = await fixture();
  try {
    enqueue(store, { operationId: "user-1", kind: "user", priority: 100 });
    enqueue(store, { operationId: "user-2", kind: "user", priority: 100 });
    enqueue(store, {
      operationId: "user-3",
      kind: "user",
      priority: 100,
      sessionId: "codex:thread-c"
    });

    assert.equal(store.claimAgentTask("user-1")?.status, "running");
    assert.equal(store.claimAgentTask("user-2"), null);
    store.db.run(`CREATE UNIQUE INDEX idx_agent_operations_one_running
      ON agent_operations(agent_id) WHERE status = 'running'`);
    assert.equal(store.claimAgentTask("user-3")?.status, "running");
    assert.equal(store.selectOne(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_operations_one_running'"
    ), null);
    assert.equal(store.getRunningAgentTaskForSession("codex:thread-b")?.operationId, "user-1");
    assert.equal(store.getRunningAgentTaskForSession("codex:thread-c")?.operationId, "user-3");
    store.updateAgentTask("user-1", { status: "completed" });
    assert.equal(store.claimAgentTask("user-2")?.status, "running");
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a lone running work item remains discoverable for restart recovery", async () => {
  const { directory, store } = await fixture();
  try {
    enqueue(store, {
      operationId: "only-running",
      kind: "user",
      priority: 100,
      createdAt: "2026-07-17T00:00:00.000Z"
    });
    store.claimAgentTask("only-running");

    assert.deepEqual(store.listAgentIdsWithQueuedWork(), []);
    assert.deepEqual(store.listAgentIdsWithUnsettledWork(), ["agent-b"]);
    assert.deepEqual(store.listSessionIdsWithUnsettledAgentWork(), ["codex:thread-b"]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup migrates the legacy Agent-wide running index to a Session-wide index", async () => {
  const { directory, dbPath, store } = await fixture();
  let reopened = null;
  try {
    store.db.run("DROP INDEX IF EXISTS idx_agent_operations_one_running_per_session");
    store.db.run(`CREATE UNIQUE INDEX idx_agent_operations_one_running
      ON agent_operations(agent_id) WHERE status = 'running'`);
    // Reproduce the unversioned schema that owned this Agent-wide index.
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version = 0");
    await store.close();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();

    assert.equal(reopened.selectOne(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_operations_one_running'"
    ), null);
    assert.equal(reopened.selectOne(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_operations_one_running_per_session'"
    )?.name, "idx_agent_operations_one_running_per_session");
  } finally {
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("clearing or deleting a Session cancels every unsettled queued message", async () => {
  const { directory, store } = await fixture();
  try {
    store.upsertSession({
      id: "codex:thread-b",
      title: "Agent B",
      status: "complete",
      progress: 1,
      summary: "Ready",
      updatedAt: "2026-07-17T00:00:00.000Z",
      accent: "cyan"
    });
    enqueue(store, { operationId: "queued-before-clear", kind: "user", priority: 100 });

    store.deleteSession("codex:thread-b");

    const cancelled = store.getAgentTask("queued-before-clear");
    assert.equal(cancelled.status, "cancelled");
    assert.match(cancelled.lastError, /cleared or deleted/);
    assert.equal(store.getSession("codex:thread-b"), null);
    assert.ok(store.selectOne(
      "SELECT deleted_at FROM sessions WHERE id = ?",
      ["codex:thread-b"]
    ).deleted_at);
    assert.ok(store.selectOne(
      `SELECT unbound_at FROM agent_sessions
       WHERE agent_id = ? AND session_id = ?`,
      ["agent-b", "codex:thread-b"]
    ).unbound_at);
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a running work item without dispatch proof stays quarantined after restart", async () => {
  const { directory, dbPath, store } = await fixture();
  let reopened = null;
  try {
    enqueue(store, { operationId: "user-1", kind: "user", priority: 100 });
    store.claimAgentTask("user-1");
    if (store.saveTimer) {
      clearTimeout(store.saveTimer);
      store.saveTimer = null;
    }
    await store.save();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();
    assert.equal(reopened.getAgentTask("user-1").status, "running");
    reopened.reconcileInterruptedSessionExecutionAtStartup("2026-07-18T06:00:00.000Z");
    const recovered = reopened.getAgentTask("user-1");
    assert.equal(recovered.status, "running");
    assert.equal(recovered.executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    if (reopened?.saveTimer) clearTimeout(reopened.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test("restart reconciliation quarantines dispatched collaboration work without requeueing it", async () => {
  const { directory, dbPath, store } = await fixture();
  let reopened = null;
  try {
    enqueue(store, {
      operationId: "collaboration-dispatched",
      kind: "collaboration",
      priority: 50
    });
    store.claimAgentTask("collaboration-dispatched");
    store.updateAgentTask("collaboration-dispatched", { targetTurnId: "turn-interrupted" });
    if (store.saveTimer) {
      clearTimeout(store.saveTimer);
      store.saveTimer = null;
    }
    await store.save();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();
    reopened.reconcileInterruptedSessionExecutionAtStartup("2026-07-18T06:00:00.000Z");

    const recovered = reopened.getAgentTask("collaboration-dispatched");
    assert.equal(recovered.status, "running");
    assert.equal(recovered.executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    if (reopened?.saveTimer) clearTimeout(reopened.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test("restart reconciliation does not resend user work that reached a Provider turn", async () => {
  const { directory, dbPath, store } = await fixture();
  let reopened = null;
  try {
    store.upsertSession({
      id: "codex:thread-b",
      title: "Agent B",
      agent: "Codex",
      status: "running",
      progress: 0.5,
      summary: "Installing browser",
      updatedAt: "2026-07-18T05:35:59.000Z",
      external: {
        provider: "codex-app-server",
        threadId: "thread-b",
        sessionId: "thread-b",
        activeTurnId: "interrupted-turn"
      }
    });
    enqueue(store, { operationId: "install-browser", kind: "user", priority: 100 });
    store.claimAgentTask("install-browser");
    store.updateAgentTask("install-browser", { targetTurnId: "interrupted-turn" });
    if (store.saveTimer) {
      clearTimeout(store.saveTimer);
      store.saveTimer = null;
    }
    await store.save();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();
    reopened.reconcileInterruptedSessionExecutionAtStartup("2026-07-18T06:00:00.000Z");

    const recoveredProject = reopened.getAgentTask("install-browser");
    const staleSession = reopened.getSession("codex:thread-b");
    assert.equal(recoveredProject.status, "running");
    assert.equal(recoveredProject.executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
    assert.equal(sessionHasActiveRun(staleSession), true);
    assert.equal(staleSession.status, "running");

    const reconciledSession = reconcileAuthoritativeRunState(
      { ...staleSession, status: "complete" },
      "complete"
    );
    assert.equal(sessionHasActiveRun(reconciledSession), false);
    assert.equal(reopened.claimAgentTask(recoveredProject.operationId), null);
  } finally {
    if (store.saveTimer) clearTimeout(store.saveTimer);
    if (reopened?.saveTimer) clearTimeout(reopened.saveTimer);
    await rm(directory, { recursive: true, force: true });
  }
});

test('claimed work stays preparing until an actual provider Turn exists', () => {
  assert.equal(userMessageStatusForAgentWork('running', null), 'preparing');
  assert.equal(userMessageStatusForAgentWork('running', 'turn:accepted'), 'processing');
  assert.equal(userMessageStatusForAgentWork('queued', null), 'queued');
});

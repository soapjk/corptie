import { SessionBindingReadinessProbe } from "../src/application/sessionBindingReadinessProbe.mjs";
import test from "node:test";
import { messageDomainTestAdapter } from "./helpers/messageDomainTestAdapter.mjs";
import assert from "node:assert/strict";
import { createSessionMessageOperation } from "../src/application/sessionMessageOperation.mjs";
import { OrdinarySendPolicy } from "../src/store/ordinarySendPolicy.mjs";
import { CODEX_ACP_PROVIDER_ID } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { CLAUDE_ACP_PROVIDER_ID } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { OPENCLACKY_PROVIDER_ID } from "../src/agent-provider/providers/openClackyProvider.mjs";

function activeRoute(bindingId = "binding", transitionState = null) {
  return { legacySessionId: "session", transitionState, activeBinding: { bindingId, state: "active" } };
}

function fixture(overrides = {}) {
  const calls = [];
  const session = { id: "session", status: "complete" };
  const reference = { sessionId: "session", logicalSessionId: "logical",
    providerId: "provider", metadata: { session } };
  const options = {
    store: {
      getLogicalSession: () => activeRoute(),
      getLogicalSessionByLegacySessionId: () => activeRoute(),
      getRunningAgentTaskForSession: () => null,
      createUserMessageDelivery: (input) => {
        calls.push(["persist", input]);
        return { task: { operationId: "task" }, outbox: { id: "outbox" } };
      }
    },
    sessionApplicationService: {},
    agentProviderRegistry: { supports: () => true },
    requireSessionReference: () => reference,
    sessionBindingReadinessProbe: {
      verify: async (...args) => { calls.push(["verify", ...args]); return { ready: true }; }
    },
    decorateSessionForClient: () => ({ readiness: "ready" }),
    collaborationCore: { getAgentForSession: () => ({ agentId: "agent" }) },
    registerRuntimeQueuedWork: (...args) => calls.push(["register", ...args]),
    runtimeQueuePosition: () => 1,
    publishProviderEventOutbox: (...args) => calls.push(["outbox", ...args]),
    emitEvent: (...args) => calls.push(["event", ...args]),
    scheduleAgentWorkDrain: (...args) => calls.push(["drain", ...args]),
    now: () => "2026-09-27T00:00:00Z",
    ...overrides
  };
  const getReference = options.requireSessionReference;
  const fake = options.store;
  const readDelivery = fake.getMessageDelivery;
  const updateDelivery = fake.updateMessageDelivery;
  const completeDelivery = value => value ? {
    sessionId: getReference().sessionId, bindingId: getReference().bindingId,
    routingVersion: getReference().routingVersion, ...value
  } : null;
  options.store = messageDomainTestAdapter({
    getSession: () => getReference().metadata.session,
    getLogicalSessionByLegacySessionId: () => {
      const ref = getReference();
      return { legacySessionId: ref.sessionId, activeBinding: {
        bindingId: ref.bindingId ?? "binding", routingVersion: ref.routingVersion, state: "active"
      } };
    },
    hasUnsettledSessionTurn: () => false, getSessionTurn: () => null,
    getAgentSessionBinding: () => null, selectOne: () => null,
    ...fake,
    getMessageDelivery: id => completeDelivery(readDelivery?.(id)),
    updateMessageDelivery: (id, patch) => {
      const previous = completeDelivery(readDelivery?.(id));
      const updated = updateDelivery?.(id, patch);
      return updated && typeof updated === "object" ? completeDelivery(updated) : { ...previous, ...patch };
    }
  });
  const operation = createSessionMessageOperation(options);
  return { operation, calls };

}

for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
  test(providerId + " marks database admission timeout before dispatch as unsent", async () => {
    const failure = Object.assign(new Error("queue timeout"), { code: "STORE_QUEUE_TIMEOUT", outcome: "not_submitted" });
    const { operation } = fixture({ requireSessionReference: () => ({ sessionId: "session", providerId, metadata: { session: {} } }),
      sessionBindingReadinessProbe: { verify: async () => { throw failure; } } });
    await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { type: "desktop" },
      { fromAgentWorkQueue: true }), { code: "STORE_QUEUE_TIMEOUT", dispatchState: "not_sent" });
  });
}

test("queued user ability mentions reach the Provider once and respect revocation and provenance", async () => {
  const message = { text: "status", mentions: [{ targetType: "mcp", targetId: "mcp:one", displayName: "Computer Use" }] };
  for (const type of ["desktop", "remote-client"]) {
    const source = { type, messageId: "message" };
    const task = { sessionId: "session", operationId: "message", kind: "user", source };
    let disabled = false;
    const sent = [];
    const { operation } = fixture({
      store: { getLogicalSession: () => activeRoute(), getAgentTask: id => id === task.operationId ? task : null },
      sessionAbilityPreferences: { inspect: async id => {
        assert.equal(id, "logical");
        return { abilities: [{ kind: "mcp", id: "mcp:one", available: true, disabled }] };
      } },
      sessionApplicationService: { sendMessage: async (id, input) => {
        sent.push([id, input.mentions]);
        return { delivery: "accepted", turnId: "turn" };
      } },
      providerTurnResponseWatchdog: { watch() {} }
    });
    const dispatch = agentTask => operation.sendUnifiedSessionMessage("session", message, source,
      { fromAgentWorkQueue: true, agentTask });
    assert.equal((await dispatch(task)).accepted, true);
    disabled = true;
    await assert.rejects(dispatch(task), { code: "CAPABILITY_NOT_AVAILABLE", dispatchState: "not_sent" });
    disabled = false;
    for (const forbidden of [undefined, { ...task, kind: "system" },
      { ...task, source: { ...source, automationId: "scheduled" } },
      { ...task, source: { ...source, mailboxMessageId: "external" } }]) {
      await assert.rejects(dispatch(forbidden), { code: "CAPABILITY_ACTIVATION_FORBIDDEN", dispatchState: "not_sent" });
    }
    assert.deepEqual(sent, [["session", message.mentions]]);
  }
});

test("file-only delivery re-resolves the Session reference and never submits a missing attachment", async () => {
  const file = { fileName: "report.md", sha256: "a".repeat(64), byteLength: 4 };
  const { operation, calls } = fixture();
  await operation.sendUnifiedSessionMessage("session", { files: [{ ...file, path: "/ignored" }] });
  const message = calls.find(([name]) => name === "persist")[1].source.messageContent;
  assert.deepEqual(message, { text: "📎 report.md", files: [file], images: [] });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", { ...message, text: "/clear" }),
    { code: "INVALID_COMMAND_ARGUMENTS" });
  let sent;
  const resolvedFiles = [{ fileName: file.fileName, path: "/host/managed.md" }];
  const queue = fixture({
    store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false },
    chatResourceService: { resolveFiles: async (ref, files) => {
      assert.equal(ref.logicalSessionId, "logical");
      if (files.some(item => item.fileName !== file.fileName)) throw Object.assign(new Error("Missing"), { code: "INVALID_FILE_ATTACHMENT" });
      return resolvedFiles;
    } },
    sessionApplicationService: { sendMessage: async (_id, input) => {
      sent = input; return { turnId: "turn:files", delivery: "accepted" };
    } },
    providerTurnResponseWatchdog: { watch() {} }
  });
  const run = input => queue.operation.sendUnifiedSessionMessage("session", input, {}, { fromAgentWorkQueue: true });
  await assert.rejects(run({ text: "test", files: [file, { ...file, fileName: "missing" }] }),
    { code: "INVALID_FILE_ATTACHMENT" });
  assert.equal(sent, undefined);
  await run(message);
  assert.deepEqual(sent.resolvedFiles, resolvedFiles);
});

test("voice admission keeps only a durable reference and rechecks provider support on dispatch", async () => {
  const audio = { model: "voice", sha256: "a".repeat(64), sampleCount: 24000 };
  const { operation, calls } = fixture();
  await operation.sendUnifiedSessionMessage("session", { audio: { ...audio, absolutePath: "/untrusted" } });
  const message = calls.find(([name]) => name === "persist")[1].source.messageContent;
  assert.deepEqual(message, { text: "🎙 0:01", images: [], audio: [audio] });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", { text: "/clear", audio: [audio] }),
    { code: "INVALID_COMMAND_ARGUMENTS" });
  const unsupported = fixture({ agentProviderRegistry: { supports: () => false } });
  await assert.rejects(unsupported.operation.sendUnifiedSessionMessage("session", message, { type: "desktop" },
    { fromAgentWorkQueue: true }), { code: "AUDIO_INPUT_UNSUPPORTED", dispatchState: "not_sent" });
  assert.deepEqual(unsupported.calls, []);
});

test("local context failures settle unsent deliveries without invalidating healthy Provider bindings", async () => {
  for (const stage of ["context_assembly", "context_delivery", "provider_dispatch"]) {
    const updates = [];
    let invalidations = 0;
    const failure = Object.assign(new Error("Message was not sent to the model: context limit"), {
      code: "CONTEXT_ASSEMBLY_FAILED", dispatchState: "not_sent", stage
    });
    const { operation, calls } = fixture({
      store: {
        getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false,
        getMessageDelivery: () => ({ status: "queued", attemptCount: 0 }),
        updateMessageDelivery: (id, patch) => updates.push({ id, ...patch })
      },
      sessionBindingReadinessProbe: {
        verify: async () => ({ ready: true }),
        invalidateBinding: () => { invalidations += 1; }
      },
      sessionApplicationService: { sendMessage: async () => { throw failure; } }
    });
    await assert.rejects(operation.sendUnifiedSessionMessage("session", "?",
      { type: "desktop", deliveryId: "delivery" }, { fromAgentWorkQueue: true }), error => error === failure);
    assert.equal(invalidations, 0);
    assert.equal(updates.at(-1).status, "failed");
    assert.match(updates.at(-1).lastError, /not sent to the model/);
    assert.equal(calls.length, 0); // No SessionRunStarted or response watchdog.
  }
});

test("dispatching admitted chat text cannot approve a pending channel request", async () => {
  const messages = [];
  const { operation } = fixture({
    sessionChannelService: { pendingRequestForSession: () => assert.fail("admitted chat cannot authorize a channel") },
    sessionApplicationService: { sendMessage: async (_session, message) => {
      messages.push(message.text);
      return { turnId: "turn", delivery: "accepted" };
    } },
    store: { getLogicalSession: () => ({}), getAgentTask: () => null }
  });
  await operation.sendUnifiedSessionMessage("session", "确认", { type: "remote-client" },
    { fromAgentWorkQueue: true });
  assert.deepEqual(messages, ["确认"]);
});

test("frozen sessions reject desktop, queued and paired-device sends before side effects", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID, "antigravity"]) {
    for (const cached of [true, false]) {
      const reference = { sessionId:"session", logicalSessionId:"logical", providerId,
        metadata:{session:{id:"session",status:"complete",deleting:cached},logicalRoute:{...activeRoute(),deleting:!cached}} };
      const {operation, calls} = fixture({
        requireSessionReference: () => reference,
        sessionBindingReadinessProbe: { activeReference: () => cached ? reference : null, verify: assert.fail },
        admitActiveUserMessage:assert.fail, resolveSessionChannelRequest:assert.fail
      });
      const rejected = { code:"SESSION_NOT_AVAILABLE", dispatchState:"not_sent" };
      await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", {type:"desktop"}), rejected);
      await assert.rejects(operation.sendUnifiedSessionMessage("session", "/clear", {type:"desktop"}), rejected);
      await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", {type:"desktop"}, {fromAgentWorkQueue:true}), rejected);
      await assert.rejects(operation.admitReliableMessage("session", "确认", {type:"remote-client"}), rejected);
      assert.deepEqual(calls, []);
    }
  }
});

test("ordinary user text is durably admitted without waiting for a Provider probe", async () => {
  const { operation, calls } = fixture();
  assert.deepEqual(await operation.sendUnifiedSessionMessage("session", "hello"), {
    accepted: true, queued: false, queuePosition: 0, sessionId: "session", task: { operationId: "task" }
  });
  assert.deepEqual(calls.map(([name]) => name), ["persist", "register", "outbox", "event", "drain"]);
  assert.equal(calls[0][1].text, "hello");
});

test("queue reporting reads running work only when Session activity is inconclusive", async () => {
  for (const [status, runningWorkerSession, position, expectedReads, expectedPosition] of [
    ["running", null, 1, 0, 1],
    ["complete", { operationId: "previous" }, 1, 1, 1],
    ["complete", null, 1, 1, 0],
    ["complete", null, 2, 1, 2]
  ]) {
    let reads = 0;
    const session = { id: "session", status };
    const { operation } = fixture({
      requireSessionReference: () => ({ sessionId: session.id, bindingId: "binding", metadata: { session } }),
      store: {
        getRunningAgentTaskForSession: () => { reads += 1; return runningWorkerSession; },
        createUserMessageDelivery: () => ({ task: { operationId: "new" } })
      },
      runtimeQueuePosition: () => position
    });
    const result = await operation.sendUnifiedSessionMessage(session.id, "hello");
    assert.equal(reads, expectedReads);
    assert.equal(result.queued, expectedPosition > 0);
    assert.equal(result.queuePosition, expectedPosition);
  }
});

test("authenticated parent stop bypasses the planner and ordinary work queue on desktop and paired clients", async () => {
  for (const type of ["desktop", "remote-client"]) {
    const session = { id: "session", status: "running", workerSessionId: "parent" };
    const reference = { sessionId: session.id, logicalSessionId: "logical", bindingId: "binding", metadata: { session } };
    const source = { type };
    const persisted = { sessionId: session.id, deliveryId: "delivery", operationId: "stop-op", kind: "user", source };
    let resultItem;
    const { operation, calls } = fixture({
      requireSessionReference: () => reference,
      store: {
        getWorkerSession: () => ({ legacy_session_id: session.id }),
        getLogicalSession: () => activeRoute(),
        getLogicalSessionByLegacySessionId: () => activeRoute(),
        getRunningAgentTaskForSession: () => ({ operationId: "other-running-op" }),
        createUserMessageDelivery: () => ({ task: persisted, outbox: { id: "outbox" } }),
        getAgentTask: () => persisted,
        getSessionItem: () => null,
        runInTransaction: callback => callback(),
        upsertTimelineItemProjection: (_session, item) => { resultItem = item; },
        updateAgentTask: () => {},
        updateMessageDelivery: () => {},
        getMessageDelivery: () => ({ status: "completed" })
      },
      stopChildren: async (target, op, command) => {
        assert.equal(target, reference);
        assert.equal(op, persisted);
        assert.deepEqual(command, { selector: "Integration" });
        return { results: [], message: "Integration：当前回合已停止。" };
      }
    });
    const text = "停止子任务：Integration";
    const result = type === "desktop"
      ? await operation.sendUnifiedSessionMessage(session.id, text, source)
      : await operation.admitReliableMessage(session.id, text, source);
    assert.equal(result.queued, false);
    assert.equal(resultItem.text, "Integration：当前回合已停止。");
    assert.equal(calls.some(([name]) => ["verify", "register", "drain"].includes(name)), false);
  }
});

test("reliable admission without a pending card remains Provider-neutral and never waits for startup", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
    const session = { id: "session", status: "complete" };
    const { operation, calls } = fixture({
      requireSessionReference: () => ({ sessionId: "session", logicalSessionId: "logical", providerId, metadata: { session } }),
      agentProviderRegistry: { supports: () => true },
      sessionBindingReadinessProbe: { verify: () => { throw new Error("Must not start Provider during admission"); } }
    });
    assert.equal((await operation.admitReliableMessage("session", { text: "确认" }, { type: "remote-client" })).accepted, true);
    assert.deepEqual(calls.map(([name]) => name), ["persist", "register", "outbox", "event", "drain"]);
    await assert.rejects(() => operation.admitReliableMessage("session", { text: "/clear" }, { type: "remote-client" }), { code: "INVALID_MESSAGE" });
  }
});

test("desktop and reliable sends queue behind an outstanding policy write without bypassing archive", async () => {
  const policy = new OrdinarySendPolicy();
  const reference = { sessionId: "session", logicalSessionId: "logical", providerId: "provider",
    bindingId: "binding", ordinaryDispatch: {epoch: 1}, metadata: {
      session: { id: "session", agentId: "role" },
      logicalRoute: { activeBinding: { bindingId: "binding", state: "active" } }
    } };
  const admissions = [], registered = [], drains = [];
  const operation = createSessionMessageOperation({
    store: {
      assertOrdinarySendAllowed: ref => policy.assertAllowed(ref),
      admitUserMessage: async input => {
        admissions.push(input);
        return {inserted:true, task:{operationId:input.messageId, status:"queued"}};
      }
    },
    sessionBindingReadinessProbe: { activeReference: () => reference },
    sessionApplicationService: { publishedContexts: { current: () => reference } },
    admitActiveUserMessage: () => assert.fail("cannot dispatch during the write"),
    agentProviderRegistry: {supports: () => true}, now: () => "2026-12-12T12:00:00Z",
    registerRuntimeQueuedWork: (_, id) => registered.push(id),
    scheduleAgentWorkDrain: (_, trace, id) => drains.push(id),
    runtimeQueuePosition: () => 1, emitEvent: () => {}
  });
  const finish = policy.begin("coordinationRequestSettleNativeTurn", ["logical"]);
  const desktop = await operation.sendUnifiedSessionMessage("session", "Review你的方案");
  assert.equal(desktop.queued, true);
  const reliable = await operation.admitReliableMessage("session", "second", {
    type: "remote-client", messageId: "client:second", clientReceipt: {requestId: "second"}
  }, null, undefined, true);
  assert.equal(reliable.accepted, true);
  assert.equal(reliable.task.status, "queued");
  assert.deepEqual(registered, [desktop.task.operationId, "client:second"]);
  assert.deepEqual(drains, registered);
  assert.equal(admissions[1].deliveryId, "delivery:client:second");
  finish();
  const unarchive = policy.begin("archiveSession", ["session"]);
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "closed"), {code: "SESSION_NOT_AVAILABLE"});
  assert.equal(admissions.length, 2);
  unarchive();
});

test("a busy readiness result never writes a failed user delivery before the queue can wait", async () => {
  const updates = [];
  const {operation} = fixture({
    store: {
      getLogicalSession: () => ({}),
      getMessageDelivery: () => ({status: "queued", attemptCount: 0}),
      updateMessageDelivery: (id, patch) => updates.push(patch)
    },
    sessionBindingReadinessProbe: { verify: async () => ({
      ready:false, readiness:{reasonCode:"SESSION_BUSY", message:"Session policy is changing."}
    }) }
  });
  const source = {type:"remote-client", deliveryId:"delivery:m"};
  const agentTask = {kind:"user", operationId:"m", sessionId:"session", source};
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "Review你的方案", source,
    {fromAgentWorkQueue:true, agentTask}), {code:"SESSION_NOT_READY", reason:"SESSION_BUSY", dispatchState:"not_sent"});
  assert.deepEqual(updates, []);
});

test("recovery holds autonomous messages before readiness probes and queue writes", async () => {
  const { operation, calls } = fixture({
    store: { getLogicalSession: () => ({ transitionState: "sessionRecovery" }) }
  });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { type: "scheduled_session_task" }), {
    code: "SESSION_BUSY", reason: "sessionRecovery"
  });
  assert.equal(calls.length, 0);
});

test("failed binding verification prevents autonomous execution", async () => {
  const { operation, calls } = fixture({
    sessionBindingReadinessProbe: {
      verify: async () => ({ ready: false, readiness: { message: "not ready", reasonCode: "missing" } })
    }
  });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { type: "scheduled_session_task" }), {
    code: "SESSION_NOT_READY", reason: "missing"
  });
  assert.equal(calls.length, 0);
});

test("pre-dispatch readiness failure settles the queued Delivery for every Provider", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
    const updates = [];
    const { operation } = fixture({
      requireSessionReference: () => ({ sessionId: "session", logicalSessionId: "logical", providerId, metadata: { session: { id: "session" } } }),
      store: {
        getLogicalSession: () => ({ transitionState: null }),
        getMessageDelivery: () => ({ status: "queued" }),
        updateMessageDelivery: (id, patch) => updates.push({ id, ...patch })
      },
      sessionBindingReadinessProbe: {
        verify: async () => ({ ready: false, readiness: { reasonCode: "PROVIDER_SESSION_UNAVAILABLE", message: "binding unavailable" } })
      }
    });
    await assert.rejects(operation.sendUnifiedSessionMessage("session", "resolve", {
      deliveryId: "delivery:initial"
    }, { fromAgentWorkQueue: true }), { code: "SESSION_NOT_READY", deliveryStatus: "failed" });
    assert.deepEqual(updates, [{ id: "delivery:initial", status: "failed", lastError: "binding unavailable" }]);
  }
});

test("dispatch acceptance arms both monitors without native events for every Provider", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
    for (const settled of [false, true]) {
      const monitored = [];
      let turn;
      const binding = { sessionId: "session", logicalSessionId: "logical", providerId,
        providerSessionId: "native", bindingId: "binding", routingVersion: 2 };
      const { operation } = fixture({
        requireSessionReference: () => ({ ...binding, metadata: { session: { id: "session", status: "complete" } } }),
        store: {
          getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false,
          getAgentSessionBinding: () => binding,
          getSessionTurn: () => turn,
          upsertSessionTurn: input => { turn = { execution_status: input.executionStatus }; }
        },
        sessionApplicationService: { sendMessage: async () => {
          if (settled) turn = { execution_status: "completed" };
          return { turnId: "turn", delivery: "accepted" };
        } },
        providerTurnResponseWatchdog: { watch: entry => monitored.push(["watch", entry]) },
        onTurnAccepted: entry => {
          assert.equal(turn.execution_status, "running", "persist before scheduling probes");
          monitored.push(["probe", entry]);
        }
      });
      const result = await operation.sendUnifiedSessionMessage("session", "hello", { type: "desktop" }, { fromAgentWorkQueue: true });
      assert.equal(result.accepted, true);
      assert.deepEqual(monitored.map(([name]) => name), settled ? [] : ["watch", "probe"]);
      if (!settled) {
        assert.deepEqual(monitored[0][1], monitored[1][1]);
        assert.equal(monitored[1][1].turnId, "turn");
        assert.equal(monitored[1][1].routingVersion, 2);
      }
    }
  }
});

test("an unknown send receipt keeps delivery uncertain without inventing a running Turn or starting monitors", async () => {
  let delivery = { deliveryId: "delivery", bindingId: "binding", attemptCount: 0, status: "queued" };
  const binding = { sessionId: "session", logicalSessionId: "logical", providerId: OPENCLACKY_PROVIDER_ID,
    providerSessionId: "native", bindingId: "binding", routingVersion: 2 };
  const { operation, calls } = fixture({
    requireSessionReference: () => ({ ...binding, metadata: { session: { id: "session", status: "complete" } } }),
    store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false,
      getMessageDelivery: () => delivery, getAgentSessionBinding: () => binding, getSessionTurn: () => null,
      upsertSessionTurn: () => assert.fail("unknown admission cannot prove execution"),
      updateMessageDelivery: (_id, patch) => { delivery = { ...delivery, ...patch }; },
      settleMessageDeliveryFromTurn: () => delivery },
    sessionApplicationService: { sendMessage: async () => ({ turnId: "turn:uncertain", delivery: "unknown" }) },
    providerTurnResponseWatchdog: { watch: () => assert.fail("unknown Turn cannot be watched") },
    onTurnAccepted: () => assert.fail("unknown Turn cannot be probed")
  });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { deliveryId: "delivery" }, { fromAgentWorkQueue: true }), {
    code: "PROVIDER_RECEIPT_MISSING", dispatchState: "unknown", deliveryStatus: "failed"
  });
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.providerTurnId, "turn:uncertain");
  assert.equal(delivery.providerAcknowledgedAt, null);
  assert.equal(calls.some(([name, type]) => name === "event" && type === "SessionRunStarted"), false);
});

test("a confirmed receipt rollback retries only the local write and never sends the prompt twice", async () => {
  let calls = 0, rollbacks = 0;
  let delivery = {deliveryId: "delivery", status: "queued", attemptCount: 0};
  const {operation} = fixture({
    store: {
      getLogicalSession: () => ({}),
      getMessageDelivery() {
        if (calls && !rollbacks) {
          rollbacks++;
          throw Object.assign(new Error("rolled back"), {code: "STORE_WRITE_NOT_COMMITTED", retryable: true});
        }
        return delivery;
      },
      updateMessageDelivery: (_id, patch) => delivery = {...delivery, ...patch},
      settleMessageDeliveryFromTurn: () => delivery
    },
    sessionApplicationService: {sendMessage: async () => {
      calls++;
      return {turnId: "accepted-turn", delivery: "accepted"};
    }}
  });
  const result = await operation.sendUnifiedSessionMessage("session", "hello", {type: "desktop", deliveryId: "delivery"},
    {fromAgentWorkQueue: true});
  assert.ok(result.accepted);
  assert.equal(calls, 1);
  assert.equal(rollbacks, 1);
  assert.equal(delivery.providerTurnId, "accepted-turn");
});

test("a busy error recording a Provider receipt cannot turn an accepted message back into queued work", async () => {
  const source = {type:"desktop", deliveryId:"delivery:accepted"};
  const agentTask = {kind:"user", operationId:"accepted", sessionId:"session", source};
  let submitted = false;
  const {operation} = fixture({
    store: {
      getLogicalSession: () => ({}),
      getMessageDelivery: () => {
        if (submitted) throw Object.assign(new Error("busy"), {code:"SESSION_BUSY"});
        return {deliveryId:source.deliveryId, status:"queued", attemptCount:0};
      }
    },
    sessionApplicationService: {sendMessage: async () => {
      submitted = true;
      return {turnId:"accepted-turn", delivery:"accepted"};
    }}
  });
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", source,
    {fromAgentWorkQueue:true, agentTask}), {stage:"message_dispatch_receipt", providerTurnId:"accepted-turn", dispatchState:"unknown"});
});

test("invalid or conflicting receipts preserve an execution already proven by Provider events", async () => {
  for (const receipt of [{}, { turnId: "wrong", delivery: "accepted" },
    { turnId: "turn", delivery: "accepted", bindingId: "old-binding" }]) {
    let delivery = { deliveryId: "delivery", bindingId: "binding", attemptCount: 0, status: "queued" };
    let turn;
    const { operation } = fixture({
      store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false,
        getMessageDelivery: () => delivery, getSessionTurn: () => turn,
        updateMessageDelivery: (_id, patch) => { delivery = { ...delivery, ...patch }; },
        settleMessageDeliveryFromTurn: () => delivery },
      sessionApplicationService: { sendMessage: async () => {
        delivery = { ...delivery, providerTurnId: "turn", status: "processing" };
        turn = { execution_status: "running" };
        return receipt;
      } },
      sessionBindingReadinessProbe: { verify: async () => ({ ready: true }), invalidateBinding: () => {} }
    });
    await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { deliveryId: "delivery" },
      { fromAgentWorkQueue: true }), error => error.dispatchState === "unknown" && error.deliveryStatus === "processing");
    assert.equal(delivery.providerTurnId, "turn");
    assert.equal(delivery.status, "processing");
  }
});


test("a late dispatch acknowledgement settles against the durable Turn for every Provider", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
    for (const status of ["completed", "failed", "cancelled"]) {
      let turn;
      let delivery = {deliveryId:"delivery",bindingId:"binding",attemptCount:0,status:"queued"};
      let settlements = 0;
      const binding = {sessionId:"session",logicalSessionId:"logical",providerId,
        providerSessionId:"native",bindingId:"binding",routingVersion:2};
      const {operation} = fixture({
        requireSessionReference:()=>({...binding,metadata:{session:{id:"session",status:"complete"}}}),
        store:{getLogicalSession:()=>({}),hasUnsettledSessionTurn:()=>false,
          getMessageDelivery:()=>delivery,getAgentSessionBinding:()=>binding,
          getSessionTurn:()=>turn,upsertSessionTurn:()=>assert.fail("terminal Turn already exists"),
          updateMessageDelivery:(_id,patch)=>{delivery={...delivery,...patch};},
          settleMessageDeliveryFromTurn:id=>{
            assert.equal(id,"delivery");
            assert.equal(delivery.providerTurnId,"turn");
            assert.equal(delivery.bindingId,binding.bindingId);
            settlements++;
            delivery={...delivery,status:turn.execution_status,lastError:status==="failed" ? "original failure" : null};
            return delivery;
          }},
        sessionApplicationService:{sendMessage:async()=>{turn={execution_status:status};return {turnId:"turn",delivery:"accepted"};}},
        providerTurnResponseWatchdog:{watch:()=>assert.fail("terminal Turn must not be watched")}
      });
      await operation.sendUnifiedSessionMessage("session","hello",{type:"desktop",deliveryId:"delivery"},{fromAgentWorkQueue:true});
      assert.equal(settlements,1);
      assert.equal(delivery.status,status);
      assert.equal(delivery.lastError,status==="failed" ? "original failure" : null);
    }
  }
});

test("local preparation and post-receipt work do not consume the acknowledgement budget", async () => {
  const delay = () => new Promise(resolve => setTimeout(resolve, 30));
  const { operation } = fixture({
    providerDispatchTimeoutMs: 10,
    store: { getLogicalSession: () => ({}) },
    sessionBindingReadinessProbe: { verify: async () => { await delay(); return { ready: true }; } },
    sessionApplicationService: { sendMessage: async (_id, _message, context) => {
      const receipt = await context.waitForProviderAcknowledgement(Promise.resolve({ turnId: "ready", delivery: "accepted" }));
      await delay();
      return receipt;
    } },
    providerTurnResponseWatchdog: { watch() {} }
  });
  await operation.sendUnifiedSessionMessage("session", "hello", {}, { fromAgentWorkQueue: true });
});

test('attachment reads are bounded and parallel, retain order and finish before Provider submission', async () => {
  const gates = [];
  let active = 0, maximum = 0, sentImages;
  const { operation } = fixture({
    store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false }, agentProviderRegistry: { supports: () => true },
    chatResourceService: { readImage: async (_reference, managedPath) => {
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => gates.push(resolve));
      active--; return { path: managedPath, mimeType: 'image/png', byteLength: 1 };
    } },
    sessionApplicationService: { sendMessage: async (_id, message) => {
      sentImages = message.images; return { turnId: "turn:images", delivery: "accepted" };
    } },
    providerTurnResponseWatchdog: { watch: () => {} }
  });
  const images = Array.from({ length: 6 }, (_, i) => ({ managedPath: `chat-resources/${i}.png` }));
  const pending = operation.sendUnifiedSessionMessage('session', { text: 'Images', images }, {}, { fromAgentWorkQueue: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active, 4);
  assert.equal(sentImages, undefined);
  gates.slice().reverse().forEach(release => release());
  await new Promise(resolve => setImmediate(resolve));
  gates.slice(4).forEach(release => release());
  await pending;
  assert.equal(maximum, 4);
  assert.deepEqual(sentImages.map(image => image.absolutePath), images.map(image => image.managedPath));
});

test('a missing required image settles outstanding reads and never dispatches a partial message', async () => {
  let release, settled = false, sends = 0;
  const { operation } = fixture({
    store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false }, agentProviderRegistry: { supports: () => true },
    chatResourceService: { readImage: async (_reference, path) => {
      if (path.endsWith('missing.png')) throw Object.assign(new Error('Missing image'), { code: 'ENOENT' });
      await new Promise(resolve => { release = resolve; });
      return { path, mimeType: 'image/png', byteLength: 1 };
    } },
    sessionApplicationService: { sendMessage: async () => { sends++; return {}; } }
  });
  const pending = operation.sendUnifiedSessionMessage('session', { text: 'Images', images: [
    { managedPath: 'chat-resources/missing.png' }, { managedPath: 'chat-resources/present.png' }
  ] }, {}, { fromAgentWorkQueue: true });
  const checked = assert.rejects(pending, { code: 'ENOENT' }).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  release(); await checked;
  assert.equal(sends, 0);
});


test("coordinated input hands off without registering or draining the main queue", async () => {
  const accepted=[];
  const {operation,calls}=fixture({
    store:{
      getRunningAgentTaskForSession:()=>null,
      getLogicalSession: () => activeRoute(),
      getLogicalSessionByLegacySessionId: () => activeRoute(),
      createUserMessageDelivery:()=>({task:{operationId:"operation"},outbox:{id:"outbox"}}),
      getMessageDelivery:()=>({deliveryId:"delivery"}),getAgentTask:()=>({operationId:"operation",status:"completed"})
    },
    sessionApplicationService:{coordinationRequests:{accepts:()=>true,admit:(...args)=>{accepted.push(args);return {request_id:"request"};}}}
  });
  const result=await operation.sendUnifiedSessionMessage("session","question",{type:"desktop",messageId:"message",deliveryId:"delivery"});
  assert.equal(result.requestId,"request");assert.equal(result.queued,false);assert.equal(accepted.length,1);
  assert.equal(calls.some(([name])=>["register","drain"].includes(name)),false);
});

test("queue claim rechecks coordination before a busy main Session can reject the input", async () => {
  const claims = [];
  const { operation } = fixture({ store: { getLogicalSession: () => ({}), getMessageDelivery: () => ({ deliveryId: "delivery" }),
    hasUnsettledSessionTurn: () => assert.fail("main execution cannot block request handoff") },
    sessionApplicationService: { coordinationRequests: { accepts: () => true,
      admit: (...args) => { claims.push(args); return { request_id: "request:existing" }; } } } });
  const result = await operation.sendUnifiedSessionMessage("session", "old queued input", { type: "desktop", messageId: "same" },
    { fromAgentWorkQueue: true, agentTask: { operationId: "operation", sessionId: "session", source: { deliveryId: "delivery" } } });
  assert.equal(result.requestId, "request:existing"); assert.equal(claims[0][4].operationId, "operation");
});

test("background coordination does not resume an empty native thread for any Provider", async () => {
  for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
    let admitted = false;
    const {operation,calls} = fixture({
      requireSessionReference: () => ({sessionId:"session",logicalSessionId:"logical",providerId,metadata:{session:{id:"session",status:"complete"}}}),
      sessionApplicationService: {coordinationTurns:{enabled:()=>true,supported:()=>true},
        coordinationRequests:{accepts:()=>true,admit:()=>{admitted=true;return {request_id:"request"};}}},
      sessionBindingReadinessProbe:{verify:()=>assert.fail("must not resume native thread")},
      store:{getLogicalSession:()=>({}),getMessageDelivery:()=>null}
    });
    await operation.sendUnifiedSessionMessage("session","instruction",{type:"desktop"},{fromAgentWorkQueue:true,agentTask:{sessionId:"session"}});
    assert.equal(admitted,true);assert.equal(calls.length,0);
  }
});

test("unsupported coordination fails without falling back to native execution", async () => {
  const {operation}=fixture({sessionApplicationService:{coordinationTurns:{enabled:()=>true,supported:()=>false}},
    sessionBindingReadinessProbe:{verify:()=>assert.fail("no fallback")}});
  await assert.rejects(operation.sendUnifiedSessionMessage("session","instruction",{type:"desktop"},{fromAgentWorkQueue:true}),{code:"PROVIDER_CAPABILITY_UNSUPPORTED"});
});

test("an epoch change after context selection does not reject ordinary message admission", async () => {
  const prepared = { epoch: 1 };
  const reference = {
    sessionId: "session", ordinaryDispatch: prepared,
    metadata: { session: { id: "session", agentId: "agent" },
      logicalRoute: { activeBinding: { bindingId: "binding", state: "active" } } }
  };
  let epoch = 1;
  let admissions = 0;
  let bindingChecks = 0;
  const operation = createSessionMessageOperation({
    store: { ordinaryMessageEpoch: () => epoch, ordinaryDispatchEpoch: () => epoch },
    sessionBindingReadinessProbe: {
      activeReference: () => reference,
      dispatchGuard: () => () => { bindingChecks++; }
    },
    sessionApplicationService: {},
    agentProviderRegistry: { supports: () => true },
    now: () => "2026-09-27T00:00:00Z",
    admitActiveUserMessage: async (_input, _ref, guard, _mode, _scheduled, context) => {
      assert.equal(context, prepared);
      epoch++;
      guard();
      admissions++;
      return { memoryAccepted: true, inserted: true, task: { operationId: "task" } };
    }
  });
  const result = await operation.sendUnifiedSessionMessage("session", "hello");
  assert.equal(result.accepted, true);
  assert.equal(admissions, 1);
  assert.equal(bindingChecks, 1);
});

test("a published context admits a fresh send without rebuilding after an unrelated write", async () => {
  const prepared = { epoch: 1 };
  const reference = {
    sessionId: "session", ordinaryScopeEpoch: 1, ordinaryDispatch: prepared,
    metadata: { session: { id: "session", agentId: "agent" },
      logicalRoute: { activeBinding: { bindingId: "binding", state: "active" } } }
  };
  let epoch = 2;
  let admissions = 0;
  let bindingChecks = 0;
  const operation = createSessionMessageOperation({
    store: { ordinaryMessageEpoch: () => epoch, ordinaryDispatchEpoch: () => epoch },
    sessionBindingReadinessProbe: {
      activeReference: () => reference,
      prepareForDispatch: () => assert.fail("the sender must not rebuild published context"),
      dispatchGuard: () => () => { bindingChecks++; }
    },
    sessionApplicationService: { publishedContexts: { current: () => reference } },
    agentProviderRegistry: { supports: () => true },
    now: () => "2026-09-27T00:00:00Z",
    admitActiveUserMessage: async (_input, _ref, guard, _mode, _scheduled, context) => {
      assert.equal(context, null, "a stale busy hint cannot authorize the fast admission path");
      epoch++;
      guard();
      admissions++;
      return { memoryAccepted: true, inserted: true, task: { operationId: "task" } };
    }
  });
  const result = await operation.sendUnifiedSessionMessage("session", "hello");
  assert.equal(result.accepted, true);
  assert.equal(admissions, 1);
  assert.equal(bindingChecks, 1);
});

test("active client admission reuses its verified route and skips the running-task presentation read", async () => {
  const route = activeRoute();
  const reference = { sessionId: "session", logicalSessionId: "logical", bindingId: "binding", providerId: "provider",
    metadata: { session: { id: "session" }, logicalRoute: route } };
  let referenceReads = 0;
  const { operation, calls } = fixture({
    runtimeQueuePosition() { assert.fail("reliable receipt does not include queue position"); },
    requireSessionReference() { referenceReads++; return reference; },
    sessionBindingReadinessProbe: { activeReference: id => id === "logical" ? reference : null },
    store: { getRunningAgentTaskForSession: () => assert.fail("unneeded running task read"),
      selectOne: sql => sql.includes("AS busy") ? { busy: 0, position: 1 } : null,
      getLogicalSessionByLegacySessionId: () => route,
      createUserMessageDelivery: () => ({ inserted: true, task: { operationId: "task" } }) }
  });
  const result = await operation.admitReliableMessage("logical", "hello", {
    type: "remote-client", clientReceipt: { deviceId: "device", requestId: "request", payloadHash: "hash" }
  });
  assert.ok(result.accepted);
  // The fixture's transaction reads its own authoritative Session.
  assert.equal(referenceReads, 1);
  assert.equal(calls.filter(([kind]) => kind === "drain").length, 1);
});

test("reliable admission persists during recovery without probing or dispatching", async () => {
  const calls = [];
  const { operation } = fixture({ store: {
    getLogicalSession: () => activeRoute("b", "sessionRecovery"),
    getLogicalSessionByLegacySessionId: () => activeRoute("b", "sessionRecovery"),
    selectOne: () => null,
    getRunningAgentTaskForSession: () => null,
    createUserMessageDelivery: input => { calls.push(input); return { task: { operationId: "task" }, outbox: {} }; }
  }, agentProviderRegistry: { supports: () => true } });
  const result = await operation.admitReliableMessage("session", { text: "next" }, { type: "remote-client", clientReceipt: { deviceId: "device", requestId: "request", payloadHash: "hash" } });
  assert.equal(result.accepted, true);
  assert.equal(calls.length, 1);
});

test("a missing thread and an uncertain outcome each result in one send attempt", async () => {
  for (const disposition of ["not_sent", "unknown"]) {
    let sends = 0, probes = 0;
    let delivery = { status: "queued", attemptCount: 0 };
    const { operation } = fixture({
      store: { getLogicalSession: () => ({}), hasUnsettledSessionTurn: () => false,
        getMessageDelivery: () => delivery,
        updateMessageDelivery: (_id, patch) => { delivery = { ...delivery, ...patch }; } },
      sessionBindingReadinessProbe: { verify: async () => { probes += 1; return { ready: true }; }, invalidateBinding() {} },
      sessionApplicationService: { sendMessage: async () => { sends += 1; throw Object.assign(new Error("missing"), {
        code: "PROVIDER_SESSION_UNAVAILABLE", safeToRetry: true, dispatchState: disposition }); } }
    });
    await assert.rejects(operation.sendUnifiedSessionMessage("session", "hello", { type: "desktop", deliveryId: "d" },
      { fromAgentWorkQueue: true }), { code: "PROVIDER_SESSION_UNAVAILABLE" });
    assert.equal(sends, 1);
    assert.equal(probes, sends);
  }
});

test('desktop and paired user admission remains available during recovery and workspace transitions', async () => {
  for (const transitionState of ['sessionRecovery', 'forking', 'committingRoute']) {
    for (const type of ['desktop', 'remote-client']) {
      const logical = activeRoute("binding", transitionState);
      const { operation, calls } = fixture({ store: {
        getLogicalSession: () => logical, getLogicalSessionByLegacySessionId: () => logical,
        getRunningAgentTaskForSession: () => null,
        createUserMessageDelivery: input => ({ task: { operationId: input.messageId }, outbox: null })
      }, sessionBindingReadinessProbe: { verify: () => assert.fail('admission must not probe Provider') } });
      const response = await operation.sendUnifiedSessionMessage('session', 'next step', { type });
      assert.equal(response.accepted, true);
      assert.equal(calls.some(([name]) => name === 'verify'), false);
    }
  }
});

test('questions about a merge follow the ordinary Provider readiness and send path', async () => {
  const calls = [];
  const {operation} = fixture({
    sessionApplicationService: {sendMessage:async () => {calls.push("send");return {turnId:"native:turn",delivery:"accepted"};}},
    sessionBindingReadinessProbe: {verify:async () => {calls.push("verify");return {ready:true};}},
    providerTurnResponseWatchdog: {watch() {}}
  });
  await operation.sendUnifiedSessionMessage("session","explain the conflict",{type:"desktop"},{fromAgentWorkQueue:true});
  assert.deepEqual(calls,["verify","send"]);
});

test("an ambiguous history delivery recovers for a new message and never replays the original", async () => {
  const ref = { sessionId: "session", logicalSessionId: "logical", bindingId: "binding",
    providerId: "provider", metadata: { session: {}, providerMetadata: { historyHandoff: { delivery: "prior" } } } };
  const calls = [];
  const { operation } = fixture({
    requireSessionReference: () => ref,
    store: { getLogicalSession: () => ({}), getMessageDelivery: () => ({ status: "failed" }) },
    sessionApplicationService: {
      recoverUnavailableSession: input => {
        calls.push(input);
        return { reference: { ...ref, bindingId: "replacement", metadata: { session: {} } } };
      }
    },
    sessionBindingReadinessProbe: { verify: () => { throw new Error("reached replacement probe"); } }
  });
  const queued = { fromAgentWorkQueue: true };
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "again", { deliveryId: "prior" }, queued),
    { code: "MESSAGE_DELIVERY_ALREADY_CLAIMED", dispatchState: "unknown" });
  assert.equal(calls.length, 0);
  await assert.rejects(operation.sendUnifiedSessionMessage("session", "next", { deliveryId: "next" }, queued),
    /reached replacement probe/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context.idempotencyKey, "next");
});

test("revoking a device while a turn is preparing prevents submission after reauthorization", async () => {
  const preparing = Promise.withResolvers(), resume = Promise.withResolvers();
  let revision = 3, submissions = 0;
  const { operation } = fixture({
    readDeviceMessageGrant: () => revision,
    sessionApplicationService: { sendMessage: async (_sessionId, _message, context) => {
      preparing.resolve();
      await resume.promise;
      context.assertDispatchCurrent();
      submissions++;
    } }
  });
  const send = operation.sendUnifiedSessionMessage("session", "hello", {
    type: "remote-client", deviceId: "device", messageGrantRevision: revision
  }, { fromAgentWorkQueue: true });
  await preparing.promise;
  revision++;
  resume.resolve();
  await assert.rejects(send, { code: "DEVICE_REVOKED", dispatchState: "not_sent" });
  assert.equal(submissions, 0);
});

test("conflict instructions retain their prompt in reliable delivery before tool preparation", async () => {
  const { operation, calls } = fixture({
    sessionBindingReadinessProbe: { verify: () => assert.fail("admission must not probe tools") }
  });
  const source = { type: "worktree-integration", messageId: "integration-conflict:step",
    deliveryId: "delivery:integration-conflict:step", localVisibility: "normal" };
  const result = await operation.admitReliableMessage("session", "Merge source-head into target-head", source);
  assert.equal(result.accepted, true);
  assert.equal(calls[0][0], "persist");
  assert.equal(calls[0][1].text, "Merge source-head into target-head");
  assert.equal(calls[0][1].deliveryId, source.deliveryId);
  assert.ok(calls.some(([kind]) => kind === "drain"));
});

for (const providerId of [CODEX_ACP_PROVIDER_ID, CLAUDE_ACP_PROVIDER_ID, OPENCLACKY_PROVIDER_ID]) {
  test(providerId + " dispatch joins the open page preparation before calling the adapter", async () => {
    const reference = { sessionId: "session", logicalSessionId: "logical", bindingId: "binding", providerId,
      metadata: { session: { id: "session", status: "complete" } } };
    let release, entered;
    const blocked = new Promise(resolve => { release = resolve; });
    const probing = new Promise(resolve => { entered = resolve; });
    let probes = 0, sends = 0;
    const readiness = new SessionBindingReadinessProbe({ resolveReference: async () => reference,
      probe: async () => { probes++; entered(); await blocked; return { ready: true }; } });
    const { operation } = fixture({ requireSessionReference: () => reference, sessionBindingReadinessProbe: readiness,
      store: { getLogicalSession: () => ({}), upsertSessionTurn: () => {}, getAgentTask: () => null },
      sessionApplicationService: { sendMessage: async () => { sends++; return { turnId: "turn", delivery: "accepted" }; } } });
    const page = readiness.warmForOpen("logical");
    await probing;
    const sending = operation.sendUnifiedSessionMessage("session", "hello", { type: "desktop" }, { fromAgentWorkQueue: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sends, 0);
    release();
    assert.equal((await page).ready, true);
    await sending;
    assert.equal(probes, 1);
    assert.equal(sends, 1);
  });
}


test("a manual retry of reliable confirmation keeps the original card after it leaves memory", async () => {
  let pending = "B";
  const decisions = [];
  const { operation, calls } = fixture({
    sessionChannelService: { pendingRequestForSession: () => ({ requestId: pending }) },
    resolveSessionChannelRequest: async (requestId, approved) => {
      decisions.push([requestId, approved]);
      if (decisions.length === 1) { pending = "A"; throw new Error("result unavailable"); }
      return { requestId, status: "confirmed" };
    }
  });
  const source = { type: "remote-client", clientReceipt: { deviceId: "device",
    requestId: "retry-card-B", payloadHash: "same", expiresAt: new Date(Date.now() + 10000).toISOString() } };
  await assert.rejects(operation.admitReliableMessage("session", "确认", source), /result unavailable/);
  assert.equal((await operation.admitReliableMessage("session", "确认", source)).channelRequest.requestId, "B");
  assert.deepEqual(decisions, [["B", true], ["B", true]]);
  assert.deepEqual(calls, []);
});

test("a queued remote Goal cannot outlive the device's message grant",async()=>{
  const {operation}=fixture({readDeviceMessageGrant:()=>4,sessionApplicationService:{sendMessage:assert.fail}});
  const source={type:"mailbox_event",coordinationPurpose:"checklist_continuation",
    checklistContinuation:{deviceGrant:{deviceId:"device",messageGrantRevision:3}}};
  await assert.rejects(operation.sendUnifiedSessionMessage("session","继续原目标",source,{fromAgentWorkQueue:true}),
    {code:"DEVICE_REVOKED",dispatchState:"not_sent"});
});

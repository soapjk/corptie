import { withSubmittedUserInputAnswers } from "../src/application/interactionInput.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSessionInteractionCommands } from "../src/application/sessionInteractionCommands.mjs";

function fixture(options = {}) {
  const calls = [];
  const session = { id: "stored", external: { activeTurnId: "turn" } };
  let item = { id: "question", type: "userInput", status: "pending", bindingId: "binding",
    userInput: { canCancel: true, questions: [] } };
  const service = {
    interrupt: async () => session,
    respondToUserInput: async () => session
  };
  const commands = createSessionInteractionCommands({
    store: {
      readSessionInterruptTarget: async () => ({ sessionId: "stored", logicalSessionId: "logical",
        bindingId: "binding", providerSessionId: "native", providerId: "test", routingVersion: 1,
        turnId: session.external.activeTurnId }),
      claimSessionUserInput: async ({ input }) => {
        const previous = item;
        item = { ...item, status: "dispatching" };
        calls.push(["item", "dispatching"]);
        return { item: previous, cancelling: input.action === "cancel", claimId: "claim:one" };
      },
      settleSessionUserInput: async ({ status, answers }) => {
        item = { ...(status === "submitted" ? withSubmittedUserInputAnswers(item, answers) : item), status };
        calls.push(["item", status]);
        return item;
      },
      getSession: () => session,
      getLogicalSession: () => ({ logicalSessionId: "logical" }),
      getSessionItem: () => item,
      upsertTimelineItemProjection: (_id, next) => { item = next; calls.push(["item", next.status]); }
    },
    requireSessionReference: () => ({
      sessionId: "stored", logicalSessionId: "logical", bindingId: "binding",
      providerId: "test", providerSessionId: "native", routingVersion: 1, metadata: { session }
    }),
    pauseForUserInterrupt: async () => ({schemaVersion: 1, paused: true, count: 0, generation: 1, revision: 1}),
    sessionApplicationService: service,
    providerEventIngestion: { ingestObservation: (_, event) => {
      calls.push(["ingest", event]);
      return { status: "applied", event, projection: { session }, logicalRoute: { logicalSessionId: "logical" }, session };
    } },
    handleCommittedProviderTerminalLifecycle: () => calls.push(["terminal"]),
    sendUnifiedSessionMessage: async () => {},
    emitEvent: (...args) => calls.push(["event", ...args]),
    now: () => "2026-01-01T00:00:00Z",
    ...options
  });
  return { commands, calls, service, session, setItem: (next) => { item = next; }, getItem: () => item };
}

test("unavailable provider runs are durably cancelled before publishing interruption", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("gone"), { code: "PROVIDER_SESSION_UNAVAILABLE" }); };
  assert.equal(await f.commands.interruptUnifiedSession("public"), f.session);
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest", "terminal", "event"]);
  assert.equal(f.calls[0][1].type, "turn.cancelled");
  assert.equal(f.calls[0][1].turnId, "turn");
  assert.equal(f.calls[2][1], "SessionRunInterrupted");
});

test("unrelated interrupt failures are propagated without fabricating cancellation", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("transport"), { code: "TRANSPORT_FAILED" }); };
  await assert.rejects(f.commands.interruptUnifiedSession("public"), { code: "TRANSPORT_FAILED" });
  assert.deepEqual(f.calls, []);
});

test("confirmed absent Provider turn reconciles the exact persisted turn", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("inactive"), {
    code: "PROVIDER_TURN_NOT_ACTIVE", turnId: "turn", providerSessionId: "native"
  }); };
  await f.commands.interruptUnifiedSession("public");
  const event = f.calls.find(([name]) => name === "ingest")[1];
  assert.equal(event.bindingId, "binding");
  assert.equal(event.turnId, "turn");
  assert.equal(event.payload.error.code, "PROVIDER_TURN_NOT_ACTIVE");
});

test("absence evidence from a different turn still reconciles the persisted turn", async () => {
  // "No active turn" is a statement about the whole Provider Session, not about
  // one turn id. An Adapter that outlived a restarted turn reports whichever id
  // it remembers, so the persisted running turn is still the one to settle.
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("inactive"), {
    code: "PROVIDER_TURN_NOT_ACTIVE", turnId: "other", providerSessionId: "native"
  }); };
  await f.commands.interruptUnifiedSession("public");
  const event = f.calls.find(([name]) => name === "ingest")[1];
  assert.equal(event.turnId, "turn");
  assert.equal(event.payload.error.code, "PROVIDER_TURN_NOT_ACTIVE");
});

test("rebuilt Adapter without an in-memory turn id still reconciles the persisted turn", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("inactive"), {
    code: "PROVIDER_TURN_NOT_ACTIVE", turnId: null, providerSessionId: "native"
  }); };
  await f.commands.interruptUnifiedSession("public");
  const event = f.calls.find(([name]) => name === "ingest")[1];
  assert.equal(event.turnId, "turn");
});

test("absence evidence from a different Provider Session cannot cancel this turn", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw Object.assign(new Error("inactive"), {
    code: "PROVIDER_TURN_NOT_ACTIVE", turnId: "turn", providerSessionId: "another"
  }); };
  await assert.rejects(f.commands.interruptUnifiedSession("public"), { code: "PROVIDER_TURN_NOT_ACTIVE" });
  assert.deepEqual(f.calls, []);
});

test("stop timeout is bounded and late acknowledgement cannot fabricate cancellation", async () => {
  const f = fixture({ interruptTimeoutMs: 10 });
  let finish;
  f.service.interrupt = () => new Promise(resolve => { finish = resolve; });
  await assert.rejects(f.commands.interruptUnifiedSession("public"), error =>
    error.code === "SESSION_INTERRUPT_TIMEOUT" && error.messageQueue?.paused === true);
  finish(f.session);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, []);
});

test("cancellable user input transitions through dispatching to cancelled", async () => {
  const f = fixture();
  await f.commands.respondUnifiedSessionUserInput("public", { itemId: "question", action: "cancel" });
  assert.deepEqual(f.calls.filter(([name]) => name === "item"), [["item", "dispatching"], ["item", "cancelled"]]);
  assert.equal(f.calls.at(-1)[1], "SessionUserInputResponded");
});

test("desktop input retains selected options and typed answers on the original card", async () => {
  const f = fixture();
  const userInput = { schemaVersion: 1, isBlocking: true, questions: [
    { id: "route", question: "Choose route", isSecret: false, isOther: false,
      options: [{ label: "A", description: "Fast" }] },
    { id: "token", question: "Token", isSecret: true, isOther: false, options: null }
  ] };
  f.setItem({ id: "question", type: "userInput", status: "pending", bindingId: "binding",
    userInput, rawMetadataJSON: JSON.stringify({ userInput }) });
  await f.commands.respondUnifiedSessionUserInput("public", {
    itemId: "question", answers: { route: ["A"], token: ["secret-value"] }
  });
  assert.equal(f.getItem().status, "submitted");
  assert.deepEqual(JSON.parse(f.getItem().rawMetadataJSON).userInput.selectedOptions, { route: ["A"] });
  assert.deepEqual(JSON.parse(f.getItem().rawMetadataJSON).userInput.submittedAnswers,
    { route: ["A"], token: ["secret-value"] });
});

test("submitting a coordination decision card routes directly by item ID", async () => {
  const source = { type: "desktop" };
  const answers = { choice: ["Use existing configuration"] };
  const receipt = { messageId: "decision-answer" };
  const f = fixture({
    coordinationDecisions: () => ({
      answer: async (...args) => {
        assert.deepEqual(args, ["stored", "decision:exact", answers, source]);
        return receipt;
      }
    }),
    sendUnifiedSessionMessage: async () => assert.fail("Card answers must not enter chat")
  });
  f.service.respondToUserInput = async () => assert.fail("Card answers must not go to the Provider");
  f.setItem({ ...f.getItem(), id: "decision:exact", userInput: {
    schemaVersion: 1, kind: "coordination_decision", responseMode: "answers",
    questions: [{ id: "choice", question: "Choose configuration", isOther: true }]
  } });
  assert.equal(await f.commands.respondUnifiedSessionUserInput("public", {
    itemId: "decision:exact", answers
  }, source), receipt);
  assert.equal(f.getItem().status, "submitted");
});

test("invalid-answer failures restore pending status and release the dispatch guard", async () => {
  const f = fixture();
  f.service.respondToUserInput = async () => { throw Object.assign(new Error("answer"), { code: "INVALID_USER_INPUT_ANSWER" }); };
  await assert.rejects(f.commands.respondUnifiedSessionUserInput("public", { itemId: "question", action: "cancel" }), {
    code: "INVALID_USER_INPUT_ANSWER"
  });
  assert.deepEqual(f.calls.filter(([name]) => name === "item"), [["item", "dispatching"], ["item", "pending"]]);
  f.service.respondToUserInput = async () => f.session;
  await f.commands.respondUnifiedSessionUserInput("public", { itemId: "question", action: "cancel" });
  assert.equal(f.calls.at(-1)[2].status, "cancelled");
});

test("async answer stops the active branch before sending instead of waiting behind it", async () => {
  const order = [];
  const f = fixture({ sendUnifiedSessionMessage: async (_, text, source) => {
    assert.deepEqual(source, { type: "desktop", userInputItemId: "question", userInputTurnId: "turn" });
    order.push("send");
  } });
  f.setItem({ ...f.getItem(), turnId: "turn", userInput: { schemaVersion: 1, responseMode: "message", canCancel: true, questions: [{ id: "q", question: "Choose", options: null }] } });
  let stopped;
  f.service.interrupt = () => new Promise(resolve => { stopped = () => { order.push("stop"); resolve(f.session); }; });
  const answer = f.commands.respondUnifiedSessionUserInput("public", { itemId: "question", answers: { q: ["B"] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, []);
  stopped();
  await answer;
  assert.deepEqual(order, ["stop", "send"]);
  assert.equal(f.getItem().status, "submitted");
});

test("failed stop cannot submit or queue an async answer", async () => {
  let sent = false;
  const f = fixture({ sendUnifiedSessionMessage: async () => { sent = true; } });
  f.setItem({ ...f.getItem(), userInput: { schemaVersion: 1, responseMode: "message", canCancel: true, questions: [{ id: "q", question: "Choose", options: null }] } });
  f.service.interrupt = async () => { throw Object.assign(new Error("unknown"), { code: "TRANSPORT_FAILED" }); };
  await assert.rejects(f.commands.respondUnifiedSessionUserInput("public", { itemId: "question", answers: { q: ["B"] } }), { code: "TRANSPORT_FAILED" });
  assert.equal(sent, false);
  assert.notEqual(f.getItem().status, "submitted");
});


test("desktop and paired child discard decisions bypass Provider approval and preserve user source", async () => {
  const calls = [];
  const f = fixture({ childTaskDiscard: () => ({ owns: id => id === "child-discard:one",
    respond: async (reference, input, source) => { calls.push({ reference, input, source }); return { id: "stored" }; } }) });
  f.service.respondToApproval = () => assert.fail("host choice must not reach Provider");
  await f.commands.respondUnifiedSessionApproval("public", { choiceId: "child-discard:one", optionId: "reject", approved: true }, { type: "desktop" });
  await f.commands.respondUnifiedSessionApproval("public", { itemId: "child-discard:one", optionId: "approve", approved: true }, { type: "remote-client", deviceId: "phone" });
  assert.equal(calls[0].input.itemId, "child-discard:one");
  assert.equal(calls[1].source.deviceId, "phone");
});

test("failed pause and stale targets never issue a stop, internal interrupts never pause the user queue", async () => {
  const calls = [];
  const f = fixture({
    pauseForUserInterrupt: async () => { calls.push("pause"); throw new Error("write failed"); },
    onInterruptRequested: ({reason}) => calls.push(reason),
    sessionApplicationService: {interrupt: async () => { calls.push("interrupt"); return {}; }}
  });
  const stop = options => f.commands.interruptUnifiedSession("public", {type:"desktop"}, options);
  await assert.rejects(stop({expectedBindingId:"stale"}), {code:"SESSION_INTERRUPT_TARGET_CHANGED"});
  await assert.rejects(stop({expectedTurnId:"stale"}), {code:"SESSION_INTERRUPT_TARGET_CHANGED"});
  assert.deepEqual(calls, []);
  await assert.rejects(stop({expectedTurnId:"turn"}), {code:"QUEUE_PAUSE_UNCONFIRMED"});
  assert.deepEqual(calls, ["pause"]);
  for (const reason of ["child_instruction_replaced", "verification_budget_exhausted", "user_input_answer", "parent_user_interrupt"]) {
    calls.length = 0;
    await stop({reason});
    assert.deepEqual(calls.sort(), [reason,"interrupt"].sort());
  }
  f.session.external.activeTurnId = null;
  await assert.rejects(stop({}), {code:"NO_ACTIVE_RUN"});
});

test("50 concurrent stops share one durable pause and one native interrupt without awaiting unrelated cleanup", async () => {
  const target = { sessionId: "stored", logicalSessionId: "logical", providerSessionId: "native",
    providerId: "test", bindingId: "b", turnId: "t", routingVersion: 1 };
  let sent = 0, pauses = 0, release;
  const pause = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = fixture({
    pauseForUserInterrupt: async observed => { assert.equal(observed,target); pauses++; return pause.promise; },
    liveInterruptTarget: () => target, store: {}, onInterruptRequested: () => new Promise(() => {}),
    sessionApplicationService: { interrupt: async (_id, context) => {
      assert.equal(context.expectedExecution, target);
      sent++;
      entered.resolve();
      return new Promise(resolve => { release = resolve; });
    } }
  });
  const options = { expectedBindingId: "b", expectedTurnId: "t", ackOnly: true };
  const stops = Array.from({length: 50}, () => f.commands.interruptUnifiedSession("logical", {}, options));
  assert.equal(pauses, 1);
  assert.equal(sent, 0);
  pause.resolve({paused:true});
  await entered.promise;
  assert.equal(sent, 1);
  release(null);
  await Promise.all(stops);
  await assert.rejects(f.commands.interruptUnifiedSession("logical", {}, { ...options, expectedTurnId: "old" }),
    {code: "SESSION_INTERRUPT_TARGET_CHANGED"});
  assert.equal(sent, 1);
});

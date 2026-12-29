import test from "node:test";
import assert from "node:assert/strict";
import { CoordinationTurnService } from "../src/application/coordinationTurnService.mjs";
import { CoordinationRequestService } from "../src/application/coordinationRequestService.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";

test("native request shadow keeps prior instructions and excludes only the current message ID", async () => {
  const message = { text: "同样的操作流程，我希望在移动端上去做一遍适配", images: [] };
  const previous = { id: "desktop", text: "按更优的流程重新设计，然后给我开发完成" };
  const repeated = { id: "earlier", text: message.text };
  const row = {
    attempt: 1, message_id: "mobile", message_json: JSON.stringify(message), source_json: "{}",
    context_json: JSON.stringify({ messages: [previous, repeated, { id: "mobile", text: message.text }] })
  };
  let sent;
  const concurrentRequests = [{ requestId: "request:desktop", messageId: previous.id, status: "running", phase: "native_turn" }];
  class NativeRequestFixture extends CoordinationRequestService {
    prepareRun() { return { row }; }
    prepareSessionCreation() { return { exists: true }; }
    beginExecution(id, options) {
      assert.equal(options.includeConcurrent, true);
      return { row, reference: { sessionId: "shadow" }, concurrentRequests };
    }
    recordNativeReceipt() {}
    get() { return row; }
  }
  const requests = new NativeRequestFixture({
    store: { query: assert.fail, command: assert.fail },
    nativeSession: { async sendMessage(id, input) {
      assert.equal(id, "shadow");
      sent = input;
      return { turnId: "turn", bindingId: "binding" };
    } }
  });
  await requests.run("request:mobile");
  assert.deepEqual(sent, { ...message,
    text: `原会话历史（供参考）\n${JSON.stringify([previous, repeated])}\n\n此前仍在处理的请求（按 messageId 对照历史，仅供参考）\n${JSON.stringify(concurrentRequests)}\n\n当前请求\n${message.text}` });
  concurrentRequests.length = 0;
  await requests.run("request:mobile");
  assert.doesNotMatch(sent.text, /此前仍在处理的请求/);
});

test("a shadow native request records the exact timed-out Turn for terminal reconciliation", async () => {
  const row = {attempt: 1, message_id: "message", message_json: '{"text":"hello","images":[]}',
    source_json: "{}", context_json: "{}"};
  const receipts = [];
  class NativeRequestFixture extends CoordinationRequestService {
    prepareRun() { return {row}; }
    prepareSessionCreation() { return {exists: true}; }
    beginExecution() { return {row, reference: {sessionId: "shadow", bindingId: "binding"}, concurrentRequests: []}; }
    recordNativeReceipt(...args) { receipts.push(args); }
    get() { return row; }
  }
  const requests = new NativeRequestFixture({store: {query: assert.fail, command: assert.fail},
    nativeSession: {async sendMessage() {
      throw Object.assign(new Error("timeout"), {code: "PROVIDER_DISPATCH_TIMEOUT", providerTurnId: "turn", outcome: "unknown"});
    }}});
  await requests.run("request");
  assert.deepEqual(receipts, [["request", 1, "shadow", "binding", "turn"]]);
});

test("ready Sessions select their mode while saving; routing never queries the store", async () => {
  let finishSave;
  const store = {
    query() { assert.fail("ready routing read the database"); },
    command() { assert.fail("ready routing wrote to the database"); },
    projectTaskUpdateWorkerSession: () => new Promise(resolve => { finishSave = resolve; })
  };
  const turns = new CoordinationTurnService({ store, dispatch: {} });
  const requests = new CoordinationRequestService({ store, turns });
  const tasks = new ProjectApplicationService({ store });
  tasks.setSessionMode = (...args) => turns.setSessionMode(...args);
  const ref = { sessionId: "session:owner", metadata: {session: {
    superAgentRole: "ordinary", superAgentEnabled: true, workerSessionId: "session:1", modeOwnerSessionId: "session:owner"
  }} };
  const other = { ...ref, sessionId: "session:other", metadata: { session: {
    ...ref.metadata.session, superAgentEnabled: false, modeOwnerSessionId: "session:other", workerSessionId: "session:other"
  }} };
  const selected = turns.enabled(ref);
  const saving = tasks.updateWorkerSession("session:1", {coordinationEnabled: false}, {id: "session:1", legacy_session_id: ref.sessionId});
  assert.equal(turns.enabled(ref), false);
  assert.equal((await turns.admitMessage(ref, {}, selected)).coordinated, true);
  assert.equal(requests.accepts(ref, {}, selected), true);
  assert.equal(requests.accepts(ref), false);
  assert.equal(turns.enabled(other), false);
  finishSave({ value: {id: "session:1"} });
  await saving;
});

test("owner mode selection overrides a stale runtime, rolls back a rejected route and isolates runtime bindings", async () => {
  const owner = { logicalSessionId: "session:one", workerSessionId: "session:one", historicalSessionId: "runtime:one",
    isCurrentWorker: true, sessionKind: "worker", routingVersion: 7, coordinationEnabled: true };
  const ref = {sessionId: owner.historicalSessionId, metadata: {session: {
    superAgentEnabled: true, workerSessionId: owner.workerSessionId, superAgentRole: "ordinary"
  }}};
  let reject;
  const store = {
    query() { assert.fail("ready routing queried the database"); },
    command() { assert.fail("ready routing wrote to the database"); },
    patchOwnedSessionMetadata(id, patch, version) {
      assert.equal(id, owner.logicalSessionId);
      assert.equal(patch.coordinationEnabled, false);
      assert.equal(version, owner.routingVersion);
      return new Promise((_, fail) => { reject = fail; });
    }
  };
  const turns = new CoordinationTurnService({store, dispatch: {}});
  const tasks = new ProjectApplicationService({store});
  tasks.setSessionMode = (...args) => turns.setSessionMode(...args);
  const saving = tasks.patchOwnedSessionMode(owner, {coordinationEnabled: false});
  assert.equal(turns.enabled(ref), false);
  reject(new Error("binding changed"));
  await assert.rejects(saving, /binding changed/);
  assert.equal(turns.enabled(ref), true);
  store.patchOwnedSessionMetadata = async () => ({coordinationEnabled: false});
  await tasks.patchOwnedSessionMode(owner, {coordinationEnabled: false});
  assert.equal(turns.enabled(ref), false);
  assert.equal(turns.enabled({...ref, sessionId: "runtime:other"}), true);
  assert.throws(() => tasks.patchOwnedSessionMode({...owner, isCurrentWorker:false}, {coordinationEnabled:true}),
    {code:"COORDINATION_SESSION_REQUIRED"});
});

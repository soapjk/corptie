import assert from "node:assert/strict";
import test from "node:test";
import { TaskSummaryService, SUMMARY_INSTRUCTIONS } from "../src/application/taskSummaryService.mjs";
import { TaskSummaryRepository } from "../src/store/taskSummaryRepository.mjs";

test("attention instructions include unfinished stopped work without requiring authorization", async () => {
  assert.match(SUMMARY_INSTRUCTIONS, /当前目标明确未达成，并且执行已经停住/);
  assert.match(SUMMARY_INSTRUCTIONS, /completed仅表示执行回合结束/);
  assert.match(SUMMARY_INSTRUCTIONS, /不得把模型可以做的工作转嫁/);
  assert.match(SUMMARY_INSTRUCTIONS, /不催促继续已取消的旧目标/);
  assert.doesNotMatch(SUMMARY_INSTRUCTIONS, /required只用于/);
});

test("startup refresh queues outdated and failed summaries, not current or busy jobs", async () => {
  const requested = [];
  const service = new TaskSummaryService({ store: { summaryOutdatedPage: cursor => {
    assert.equal(cursor, "");
    return ["old", "current", "failed"].map(id => ({ id }));
  } }, backgroundAgent: {}, isEnabled: () => true });
  service.repository = {
    basis: () => ({ hash: "new" }),
    get: id => ({ basis_hash: id === "old" ? "old" : "new", status: id === "failed" ? "failed" : "ready" })
  };
  service.request = id => requested.push(id);
  await service.refreshOutdatedSummaries();
  assert.deepEqual(requested, ["old", "failed"]);
  service.close();
});

test("preview never scans or regenerates historical summaries", async () => {
  const service = new TaskSummaryService({ store: new Proxy({}, { get() { assert.fail("preview read"); } }),
    backgroundAgent: {}, isEnabled: () => false });
  await service.refreshOutdatedSummaries();
  service.close();
});

test("attention context isolates recent dialogue and binds the latest agent reply", async () => {
  const service = new TaskSummaryService({ store: {
    getWorkerSession: () => ({ id:"session:worker-1", legacy_session_id:"session:1", title: "任务", description: "描述", user_summary_json: "OLD_SUMMARY" }),
    summaryContextMessages: (sessionID) => {
      assert.equal(sessionID, "session:1");
      return [
        { id: "user:2", type: "userMessage", text: "已经确认", created_at: "3" },
        { id: "agent:1", type: "agentMessage", text: "请确认", created_at: "2" },
        { id: "user:1", type: "userMessage", text: "开始", created_at: "1" }
      ];
    }
  }, backgroundAgent: {}, isEnabled: () => true });
  const context = await service.context({ workerSessionId: "session:worker-1", basis: { workerSessionId:"session:worker-1", sessionID: "session:1", taskRevision: 1 } });
  const prompt = JSON.parse(context.prompt);
  assert.equal(context.targetMessageId, "agent:1");
  assert.equal(prompt.latestUserMessage.id, "user:2");
  assert.equal(prompt.latestAgentMessage.text, "请确认");
  assert.equal(context.incomplete, false);
  assert.equal(context.allowedSources.has("agent:1"), true);
  assert.equal(context.prompt.includes("OLD_SUMMARY"), false);
  service.close();
});

test("pending jobs use stable lazy pages instead of stopping at 64 busy Tasks", async () => {
  const calls = [];
  const first = Array.from({ length: 64 }, (_, index) => ({ worker_session_id: `session:worker-${index}`, requested_at: "same-time" }));
  const repository = new TaskSummaryRepository({ selectAll: (sql, parameters) => {
    calls.push({ sql, parameters });
    return calls.length === 1 ? first : [{ worker_session_id: "session:worker-later", requested_at: "later-time" }];
  } });
  const pending = repository.pending();
  assert.equal(calls.length, 0);
  for (const job of first) assert.deepEqual(pending.next().value, job);
  assert.equal(calls.length, 1);
  assert.equal(pending.next().value.worker_session_id, "session:worker-later");
  assert.deepEqual(calls[1].parameters, ["same-time", "session:worker-63"]);
  assert.match(calls[1].sql, /ORDER BY jobs.requested_at, jobs.worker_session_id/);
  assert.equal(pending.next().done, true);
  assert.equal(calls.length, 2);
});

test("preview rejects summary demands without reading private context", async () => {
  const service = new TaskSummaryService({ store: new Proxy({}, { get() { assert.fail("preview must not read Store"); } }),
    backgroundAgent: {}, isEnabled: () => false });
  await service.start();
  await service.onSessionEvent({ type: "SessionUserMessageCreated", sessionId: "session:1" });
  await service.onCommittedMessageDelivery({ messageId: "message:1", sessionId: "session:1" });
  assert.equal(await service.request("session:worker-1"), false);
  service.close();
});

test("committed delivery requests a summary only for its authoritative Session event", async () => {
  const event = { type: "SessionUserMessageCreated", sessionId: "session:1" };
  const service = new TaskSummaryService({
    store: { getSessionEvent: (id) => id === "user-message:message:1" ? event : null },
    backgroundAgent: {}, isEnabled: () => true
  });
  const observed = [];
  service.onSessionEvent = (value) => observed.push(value);
  await service.onCommittedMessageDelivery({ messageId: "missing", sessionId: "session:1" });
  await service.onCommittedMessageDelivery({ messageId: "message:1", sessionId: "session:other" });
  assert.deepEqual(observed, []);
  await service.onCommittedMessageDelivery({ messageId: "message:1", sessionId: "session:1" });
  assert.deepEqual(observed, [event]);
  service.close();
});

test("streaming updates do not request model summaries", async () => {
  const service = new TaskSummaryService({ store: new Proxy({}, { get() { assert.fail("stream delta read"); } }),
    backgroundAgent: {}, isEnabled: () => true });
  await service.onSessionEvent({ type: "AgentMessageDelta", sessionId: "session:1" });
  assert.equal(service.timer, null);
  service.close();
});

test("eligible Task requests an automatic summary without per-Task authorization", async () => {
  const service = new TaskSummaryService({ store: {}, backgroundAgent: {
    defaultProviderId: "provider:test", selectProvider: (id) => id
  }, isEnabled: () => true });
  const requested = [];
  service.repository = { basis: () => ({ sessionID: "session:1" }), request: (id) => requested.push(id) };
  assert.equal(await service.request("session:worker-1"), true);
  assert.deepEqual(requested, ["session:worker-1"]);
  assert.equal(service.running.size, 0);
  assert.notEqual(service.timer, null);
  service.close();
});

test("unavailable summary capability blocks before queueing or reading transcript", async () => {
  const blocked = [];
  const service = new TaskSummaryService({ store: {}, backgroundAgent: {
    defaultProviderId: "provider:test",
    selectProvider: () => { throw Object.assign(new Error("Unavailable"), { code: "BACKGROUND_AGENT_UNAVAILABLE" }); }
  }, isEnabled: () => true });
  service.repository = {
    basis: () => ({ sessionID: "session:1" }),
    block: (...args) => blocked.push(args),
    request: () => assert.fail("unsupported operation must not queue")
  };
  assert.equal(await service.request("session:worker-1"), false);
  assert.deepEqual(blocked, [["session:worker-1", "BACKGROUND_AGENT_UNAVAILABLE"]]);
  assert.equal(service.timer, null);
  assert.equal(service.running.size, 0);
  service.close();
});

test("Provider change rechecks blocked demands using the new default", async () => {
  const requested = [];
  const service = new TaskSummaryService({
    store: { summaryBlockedJobs: () => [{ worker_session_id: "session:worker-1" }] },
    backgroundAgent: { defaultProviderId: "provider:new", selectProvider: (id) => id },
    isEnabled: () => true
  });
  service.repository = { basis: () => ({}), request: (id) => requested.push(id) };
  await service.onProviderChanged();
  assert.deepEqual(requested, ["session:worker-1"]);
  service.close();
});

test("summary routing uses the current default Provider without fallback or a Task override", async () => {
  const calls = [];
  const backgroundAgent = { defaultProviderId: "default:one", selectProvider: (...args) => {
    calls.push(args); return args[0];
  } };
  const service = new TaskSummaryService({ store: {}, backgroundAgent });
  assert.equal(service.defaultProvider(), "default:one");
  backgroundAgent.defaultProviderId = "default:two";
  assert.equal(service.defaultProvider(), "default:two");
  assert.deepEqual(calls[1], ["default:two", "read-only", { allowFallback: false, executionPolicy: "no-tools" }]);
  service.close();
});

test("shadow events cannot invalidate the main summary or expose a stale transcript", async () => {
  const requested = [];
  const store = {
    getWorkerSession: id=>({id,project_id:"p",legacy_session_id:"public"}),
    getSession: id=>({id,workerSessionId:"session:main",logicalSessionId:id==="shadow"?"session:shadow":"session:main",projectId:"p"}),
    summaryContextMessages: assert.fail
  };
  const service = new TaskSummaryService({store,backgroundAgent:{},isEnabled:()=>true});
  service.request=id=>requested.push(id);
  for (const sessionId of ["shadow","replaced","public"]) await service.onSessionEvent({type:"SessionUserMessageCreated",sessionId});
  assert.deepEqual(requested,["session:main"]);
  await assert.rejects(service.context({workerSessionId:"session:main",
    basis:{workerSessionId:"session:main",sessionID:"replaced",taskRevision:1}}),{code:"TASK_SUMMARY_SUPERSEDED"});
  service.close();
});

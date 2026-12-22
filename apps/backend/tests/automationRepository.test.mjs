import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { parseJson } from "../src/store/storedJson.mjs";
import { scheduledRunRejection } from "../src/store/scheduledSessionEventDomain.mjs";

test("automation authorization is bound to the exact schedule, run and operation", () => {
  const run = { automationId: "automation:one", runId: "run:one", agentOperationId: "operation:one", status: "queued" };
  const source = { automationId: run.automationId, scheduledRunId: run.runId };
  assert.equal(scheduledRunRejection(run, run.agentOperationId, source), null);
  for (const [operationId, descriptor] of [
    [run.automationId, source],
    [run.agentOperationId, { ...source, automationId: "automation:other" }],
    [run.agentOperationId, { ...source, scheduledRunId: "run:other" }]
  ]) {
    assert.equal(scheduledRunRejection(run, operationId, descriptor).code, "MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED");
  }
});

test("stored JSON retains null and uses the caller fallback only for invalid JSON", () => {
  const fallback = {};
  assert.equal(parseJson("null", fallback), null);
  assert.equal(parseJson("invalid", fallback), fallback);
  assert.deepEqual(parseJson('{"count":1}', fallback), { count: 1 });
});

test("Automation writes and lease claims participate in the Store transaction", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-automation-repository-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const input = {
      automationId: "automation:transaction", logicalSessionId: "logical:test",
      message: { text: "check" }, scheduleType: "once", timezone: "UTC",
      missedPolicy: "coalesce_once", sourceType: "session", sourceId: "logical:test",
      environment: "development", createdAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z"
    };
    const failure = new Error("rollback");
    assert.throws(() => store.runInTransaction(() => {
      store.createScheduledSessionTask(input);
      assert.equal(notifications, 0);
      throw failure;
    }), error => error === failure);
    assert.equal(store.getScheduledSessionTask(input.automationId), null);
    assert.equal(notifications, 0);
    store.runInTransaction(() => {
      store.createScheduledSessionTask(input);
      store.updateScheduledSessionTask(input.automationId, { name: "committed" });
      assert.equal(notifications, 0);
    });
    assert.equal(notifications, 1);
    const claim = {
      environment: "development", now: "2026-02-01T00:00:00.000Z",
      leaseUntil: "2026-02-01T00:01:00.000Z", leaseOwner: "worker"
    };
    assert.throws(() => store.runInTransaction(() => {
      assert.equal(store.claimDueScheduledSessionTasks(claim).length, 1);
      throw failure;
    }), error => error === failure);
    assert.equal(store.getScheduledSessionTask(input.automationId).leaseOwner, null);
    assert.equal(store.claimDueScheduledSessionTasks(claim).length, 1);
    assert.equal(store.claimDueScheduledSessionTasks(claim).length, 0);
    const run = { automationId: input.automationId, runId: "run:one", runKey: "run-key:one",
      scheduledFor: input.nextRunAt, triggerKind: "scheduled", triggerReason: "schedule_due" };
    store.createScheduledSessionRun(run);
    store.createScheduledSessionTask({ ...input, automationId: "automation:other" });
    assert.throws(() => store.createScheduledSessionRun({ ...run, runId: "run:two", automationId: "automation:other" }),
      { code: "AUTOMATION_RUN_CONFLICT" });
    assert.equal(store.getScheduledSessionRunByKey(run.runKey).automationId, input.automationId);
    assert.equal(store.getScheduledSessionRun("run:two"), null);
    store.updateScheduledSessionRun(run.runId, { agentOperationId: "operation:one" });
    assert.throws(() => store.updateScheduledSessionRun(run.runId, { agentOperationId: input.automationId }),
      { code: "AUTOMATION_RUN_CONFLICT" });
    assert.equal(store.getScheduledSessionRunForAgentTask("operation:one").runId, run.runId);
    assert.equal(store.getScheduledSessionRunForAgentTask(input.automationId), null);
  } finally {
    await store.close();
  }
});

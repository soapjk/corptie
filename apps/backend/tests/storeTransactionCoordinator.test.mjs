import test from "node:test";
import assert from "node:assert/strict";
import { StoreTransactionCoordinator } from "../src/store/storeTransactionCoordinator.mjs";

function fixture() {
  const events = [];
  const coordinator = new StoreTransactionCoordinator({
    readDatabase: () => ({ run: (sql) => events.push(sql) }),
    sessionTimelineRevision: () => 7
  });
  coordinator.setStateDirtyListener(() => events.push("state"));
  coordinator.setTimelineDirtyListener((value) => events.push(value));
  return { coordinator, events };
}

test("nested writes share one commit and coalesce notifications after commit", () => {
  const { coordinator, events } = fixture();
  assert.equal(coordinator.runInTransaction(() => {
    coordinator.scheduleSave();
    coordinator.notifyTimelineDirty("session");
    return coordinator.runInTransaction(() => {
      coordinator.scheduleSave();
      coordinator.notifyTimelineDirty("session");
      assert.deepEqual(events, ["BEGIN IMMEDIATE"]);
      return 42;
    });
  }), 42);
  assert.deepEqual(events, ["BEGIN IMMEDIATE", "COMMIT", "state", { sessionId: "session", revision: 7 }]);
});

test("rollback discards queued notifications and permits another transaction", () => {
  const { coordinator, events } = fixture();
  assert.throws(() => coordinator.runInTransaction(() => {
    coordinator.scheduleSave();
    coordinator.notifyTimelineDirty("session");
    throw new Error("rollback");
  }), /rollback/);
  coordinator.runInTransaction(() => {});
  assert.deepEqual(events, ["BEGIN IMMEDIATE", "ROLLBACK", "BEGIN IMMEDIATE", "COMMIT"]);
});

for (const failurePhase of ["operation", "commit"]) {
  test(`rollback failure after ${failurePhase} preserves the original error and quarantines the connection`, () => {
    const events = [];
    const original = Object.assign(new Error("original SQLite failure"), { code: "INJECTED_SQLITE_FAILURE" });
    let database = { run(sql) {
      events.push(sql);
      if (sql === "ROLLBACK") throw new Error("rollback failed or transaction already ended");
      if (sql === "COMMIT" && failurePhase === "commit") throw original;
    } };
    const coordinator = new StoreTransactionCoordinator({ readDatabase: () => database, sessionTimelineRevision: () => 1 });
    coordinator.setStateDirtyListener(() => events.push("state"));
    coordinator.setTimelineDirtyListener(() => events.push("timeline"));
    assert.throws(() => coordinator.runInTransaction(() => {
      coordinator.scheduleSave();
      coordinator.notifyTimelineDirty("old", { quickMessagesChanged: true, quickMessagesGlobalChanged: true });
      coordinator.afterCommit(() => events.push("stale callback"));
      if (failurePhase === "operation") throw original;
    }), error => error === original && error.databaseConnectionInvalid === true);
    assert.equal(coordinator.transactionDepth, 0);
    assert.deepEqual(coordinator.commitCallbacks, []);
    assert.equal(coordinator.pendingStateDirty, false);
    for (const key of ["pendingTimelineDirty", "pendingQuickMessagesDirty", "pendingQuickMessagesGlobalDirty"]) {
      assert.equal(coordinator[key].size, 0);
    }
    const beforeRetry = [...events];
    assert.throws(() => coordinator.runInTransaction(() => events.push("unsafe write")), error => error === original);
    assert.deepEqual(events, beforeRetry, "the uncertain connection cannot receive another transaction");
    database = { run(sql) { events.push(`replacement:${sql}`); } };
    assert.equal(coordinator.runInTransaction(() => 42), 42);
    assert.deepEqual(events.slice(beforeRetry.length), ["replacement:BEGIN IMMEDIATE", "replacement:COMMIT"]);
  });
}

test("a post-commit revision read failure preserves the result, other notifications and callbacks", t => {
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const events = [];
  const coordinator = new StoreTransactionCoordinator({
    readDatabase: () => ({ run(sql) { events.push(sql); } }),
    sessionTimelineRevision(sessionId) {
      if (sessionId === "unreadable") throw new Error("revision read failed after COMMIT");
      return 9;
    }
  });
  coordinator.setStateDirtyListener(() => events.push("state"));
  coordinator.setTimelineDirtyListener(change => events.push(change));
  const receipt = { committed: true, id: "stable-intent" };
  assert.equal(coordinator.runInTransaction(() => {
    coordinator.scheduleSave();
    coordinator.notifyTimelineDirty("unreadable");
    coordinator.notifyTimelineDirty("healthy");
    coordinator.afterCommit(() => events.push("after commit"));
    return receipt;
  }), receipt);
  assert.deepEqual(events, ["BEGIN IMMEDIATE", "COMMIT", "state", { sessionId: "healthy", revision: 9 }, "after commit"]);
  assert.equal(errors.length, 1);
  coordinator.runInTransaction(() => {});
  assert.deepEqual(events.slice(-2), ["BEGIN IMMEDIATE", "COMMIT"]);
});

test("listener failure after commit never causes a rollback", () => {
  const { coordinator, events } = fixture();
  coordinator.setStateDirtyListener(() => { throw new Error("listener failed"); });
  assert.doesNotThrow(() => coordinator.runInTransaction(() => {
    coordinator.scheduleSave();
    coordinator.notifyTimelineDirty("session");
  }));
  assert.deepEqual(events, ["BEGIN IMMEDIATE", "COMMIT", { sessionId: "session", revision: 7 }]);
});

test("quick-message invalidation is sticky within a commit and absent after rollback", () => {
  const { coordinator, events } = fixture();
  coordinator.runInTransaction(() => {
    coordinator.notifyTimelineDirty("session", { quickMessagesChanged: true });
    coordinator.notifyTimelineDirty("session");
  });
  assert.deepEqual(events.at(-1), { sessionId: "session", revision: 7, quickMessagesChanged: true });
  assert.throws(() => coordinator.runInTransaction(() => {
    coordinator.notifyTimelineDirty("session", { quickMessagesChanged: true });
    throw new Error("rollback");
  }));
  coordinator.runInTransaction(() => coordinator.notifyTimelineDirty("session"));
  assert.deepEqual(events.at(-1), { sessionId: "session", revision: 7 });
});

test("dispatch wakes run only after commit and are discarded on rollback", () => {
  const { coordinator, events } = fixture();
  coordinator.runInTransaction(() => {
    coordinator.afterCommit(() => events.push('wake'));
    assert.deepEqual(events, ['BEGIN IMMEDIATE']);
  });
  assert.deepEqual(events, ['BEGIN IMMEDIATE', 'COMMIT', 'wake']);
  assert.throws(() => coordinator.runInTransaction(() => {
    coordinator.afterCommit(() => events.push('wrong wake'));
    throw new Error('abort');
  }));
  assert.equal(events.includes('wrong wake'), false);
});

test("async transaction callbacks are rejected before their body executes", () => {
  const { coordinator, events } = fixture();
  let executed = false;
  assert.throws(() => coordinator.runInTransaction(async () => { executed = true; }), /synchronous/);
  assert.equal(executed, false);
  assert.deepEqual(events, []);
});

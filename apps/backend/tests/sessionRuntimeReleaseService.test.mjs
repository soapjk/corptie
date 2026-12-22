import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { SessionRuntimeReleaseService } from "../src/application/sessionRuntimeReleaseService.mjs";

test("archived Session runtime release waits for unsettled work and preserves persistence", async () => {
  let busy = true;
  const scheduled = [];
  const calls = [];
  const session = { id: "session:worker", archived: true, workerSessionId: "session:one" };
  const service = new SessionRuntimeReleaseService({
    store: projectWorkspaceTestStore({
      getSession: () => session,
      listSessions: () => [session],
      hasUnsettledSessionRuntimeWork: () => busy
    }),
    sessionService: {
      disconnectSession: async (...args) => {
        calls.push(args);
        return { status: "disconnected" };
      }
    },
    schedule: (callback, delay) => {
      scheduled.push({ callback, delay });
      return { unref() {} };
    },
    cancel: () => {},
    logger: { warn() {} }
  });

  const release = service.request(session.id, "session-archived");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(scheduled.length, 1);

  busy = false;
  scheduled.shift().callback();
  assert.deepEqual(await release, { status: "released", result: { status: "disconnected" } });
  assert.deepEqual(calls, [[session.id, {
    source: "session-archive-runtime-release",
    reason: "session-archived"
  }]]);
});

test("unarchiving cancels a pending runtime release", async () => {
  const scheduled = [];
  const service = new SessionRuntimeReleaseService({
    store: projectWorkspaceTestStore({
      getSession: () => ({ id: "session:assistant", archived: true }),
      listSessions: () => [],
      hasUnsettledSessionRuntimeWork: () => true
    }),
    sessionService: { disconnectSession: async () => assert.fail("must not disconnect") },
    schedule: (callback) => {
      const timer = { callback, unref() {} };
      scheduled.push(timer);
      return timer;
    },
    cancel: (timer) => scheduled.splice(scheduled.indexOf(timer), 1),
    logger: { warn() {} }
  });

  const release = service.request("session:assistant", "manual-archive");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.cancelPending("session:assistant"), true);
  assert.deepEqual(await release, { status: "cancelled", reason: "session_unarchived" });
  assert.equal(scheduled.length, 0);
});

test("startup reconciliation select only archived Sessions", async () => {
  const requested = [];
  const sessions = [
    { id: "session:worker", archived: true, archiveReason: "system", workerSessionId: "session:one" },
    { id: "session:manual", archived: true, archiveReason: "manual", workerSessionId: null }
  ];
  const service = new SessionRuntimeReleaseService({
    store: projectWorkspaceTestStore({
      getSession: () => null,
      listSessions: () => sessions,
      hasUnsettledSessionRuntimeWork: () => false
    }),
    sessionService: { disconnectSession: async () => ({}) },
    logger: { warn() {} }
  });
  service.request = (id, reason) => { requested.push([id, reason]); return Promise.resolve(); };

  assert.equal((await service.reconcileArchivedSessions()), 2);
  assert.deepEqual(requested, [
    ["session:worker", "system"],
    ["session:manual", "manual"]
  ]);
});

test("startup reconciliation reads only bounded Sessions without a durable release receipt", async () => {
  const requested = [];
  const calls = [];
  const pending = [{ id: "session:pending", archived: true, archiveReason: "manual" }];
  const service = new SessionRuntimeReleaseService({
    store: projectWorkspaceTestStore({
      listArchivedSessionsPendingRuntimeRelease: (options) => {
        calls.push(options);
        return pending;
      },
      getSession: () => null,
      hasUnsettledSessionRuntimeWork: () => false
    }),
    sessionService: { disconnectSession: async () => ({}) }
  });
  service.request = (id, reason) => { requested.push([id, reason]); return Promise.resolve(); };

  assert.equal((await service.reconcileArchivedSessions()), 1);
  assert.deepEqual(calls, [{ limit: 100 }]);
  assert.deepEqual(requested, [["session:pending", "manual"]]);
});

test("restoring an archived Session reconnects its persisted Provider binding", async () => {
  const calls = [];
  const service = new SessionRuntimeReleaseService({
    store: projectWorkspaceTestStore({ listSessions: () => [], getSession: () => null, hasUnsettledSessionRuntimeWork: () => false }),
    sessionService: {
      resumeSession: async (...args) => { calls.push(args); return { id: "session:assistant" }; }
    }
  });

  assert.deepEqual(await service.restore("session:assistant"), { id: "session:assistant" });
  assert.deepEqual(calls, [["session:assistant", {
    source: "session-unarchive-runtime-restore",
    purpose: "session-unarchive"
  }]]);
});

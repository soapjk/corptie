import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { TimelineReadPool } from "../src/store/timelineReadPool.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

test("queued input keeps submission time and exposes its own execution clock across timeline reads", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    for (const provider of ["codex-app-server", "claude-agent-sdk", "openclacky"]) {
      const sessionId = "session:" + provider;
      const createdAt = "2026-11-22T04:21:03.893Z";
      const startedAt = "2026-11-22T04:57:58.578Z";
      store.upsertSession({ id: sessionId, provider, status: "running", title: provider });
      for (const bindingId of ["old", "current"]) {
        store.upsertSessionTurn({ sessionId, bindingId, routingVersion: 1, turnId: "turn",
          executionStatus: "running", startedAt: bindingId === "current" ? startedAt : createdAt });
      }
      store.upsertTimelineItemProjection(sessionId, { id: "input", type: "userMessage", title: "User", text: "hello",
        turnId: "turn", turnStatus: "running", bindingId: "current", createdAt });
      for (const input of [store.getSessionItem(sessionId, "input"),
        store.getLatestTimelineItemWindow(sessionId).items[0], store.getSessionTimelineHistoryPage(sessionId).items[0]]) {
        assert.equal(input.createdAt, createdAt);
        assert.equal(input.processStartedAt, startedAt);
      }
    }
  } finally { await store.close(); }
});

test("persisted approval options and submission status reach the mobile window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-approval-read-pool-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    store.upsertSession({ id: "approval-session", title: "Approval", agent: "Agent", provider: "openclacky", status: "blocked" });
    const item = { id: "approval:one", turnId: "turn:one", turnStatus: "waiting_approval",
      type: "approval", title: "Confirm", text: "Proceed?", status: "pending",
      options: [{ id: "yes", label: "允许", role: "approve" }, { id: "no", label: "拒绝", role: "deny" }] };
    store.upsertTimelineItemProjection("approval-session", item);
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 1 });
    const api = new ClientSessionAPI({ store,
      readWindow: async (sessionId, options) => {
        const result = await pool.readTimelineWindow({ sessionId, ...options, provider: "openclacky" });
        return { ...result.window, revision: result.timelineRevision };
      },
      send: async () => {}, stop: async () => {}, actions: () => ({}) });
    const identity = { deviceId: "device:one" };
    const first = await api.messages(identity, "approval-session", new URLSearchParams());
    assert.deepEqual(first.items[0].options.map(option => [option.id, option.label, option.role]),
      [["yes", "允许", "approve"], ["no", "拒绝", "deny"]]);
    store.upsertTimelineItemProjection("approval-session", { ...item, status: "submitted" });
    const second = await api.messages(identity, "approval-session", new URLSearchParams());
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].status, "submitted");
    assert.ok(second.revision > first.revision);
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("read-only timeline Worker returns the structured plan after an in-place revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-plan-read-pool-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    store.upsertSession({ id: "plan-session", title: "Plan", agent: "Agent", provider: "codex-app-server", status: "running" });
    const write = (revision, status) => store.upsertTimelineItemProjection("plan-session", {
      id: "plan:one", turnId: "turn:one", turnStatus: "inProgress", type: "executionPlan",
      title: "Execution plan", text: `Plan ${status === "completed" ? 1 : 0}/1`,
      rawMetadataJSON: JSON.stringify({ executionPlan: { schemaVersion: 1, planId: "plan:one",
        revision, lifecycle: "active", updatedAt: "2026-09-24T00:00:00Z",
        steps: [{ stepId: "step:1", ordinal: 0, text: "Inspect", status }] } })
    });
    write(1, "pending");
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 1 });
    const first = await pool.readTimelineWindow({ sessionId: "plan-session", limit: 20, provider: "codex-app-server" });
    assert.equal(first.window.items[0].executionPlan.revision, 1);
    write(2, "completed");
    const second = await pool.readTimelineWindow({ sessionId: "plan-session", limit: 20, provider: "codex-app-server" });
    assert.equal(second.window.items.length, 1);
    assert.equal(second.window.items[0].executionPlan.revision, 2);
    assert.equal(second.window.items[0].executionPlan.steps[0].status, "completed");
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Timeline read pool returns a bounded, revision-consistent snapshot from read-only Workers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-timeline-read-pool-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    store.upsertSession({
      id: "timeline-pool-session",
      title: "Timeline Pool",
      agent: "Codex",
      provider: "codex-app-server",
      status: "complete"
    });
    for (let index = 0; index < 260; index += 1) {
      store.upsertTimelineItemProjection("timeline-pool-session", {
        id: `item-${String(index).padStart(3, "0")}`,
        type: "agentMessage",
        text: `message ${index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      });
    }
    const authoritativeRevision = store.sessionTimelineRevision("timeline-pool-session");
    pool = new TimelineReadPool({
      dbPath,
      configPath,
      dataRoot: directory,
      size: 2
    });

    const snapshot = await pool.readStoredTimelineSnapshot({
      sessionId: "timeline-pool-session",
      provider: "codex-app-server",
      limit: 200
    });
    assert.equal(snapshot.timelineRevision, authoritativeRevision);
    assert.equal(snapshot.window.items.length, 200);
    assert.equal(snapshot.window.items[0].id, "item-060");
    assert.equal(snapshot.window.items.at(-1).id, "item-259");
    assert.equal(snapshot.window.hasEarlier, true);
    assert.equal(store.sessionTimelineRevision("timeline-pool-session"), authoritativeRevision);
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Timeline read pool keeps the calling event loop responsive while Workers read wide windows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-timeline-read-responsive-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    for (let sessionIndex = 0; sessionIndex < 8; sessionIndex += 1) {
      const sessionId = `responsive-${sessionIndex}`;
      store.upsertSession({
        id: sessionId,
        title: sessionId,
        agent: "Codex",
        provider: "codex-app-server",
        status: "complete"
      });
      for (let itemIndex = 0; itemIndex < 200; itemIndex += 1) {
        store.upsertTimelineItemProjection(sessionId, {
          id: `${sessionId}-item-${String(itemIndex).padStart(3, "0")}`,
          type: "agentMessage",
          text: "x".repeat(16_384),
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, itemIndex)).toISOString()
        });
      }
    }
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 4 });

    let timerFired = false;
    const timer = new Promise((resolve) => setTimeout(() => {
      timerFired = true;
      resolve();
    }, 5));
    const reads = Promise.all(Array.from({ length: 8 }, (_, sessionIndex) => (
      pool.readStoredTimelineSnapshot({
        sessionId: `responsive-${sessionIndex}`,
        provider: "codex-app-server",
        limit: 200
      })
    )));
    await timer;
    assert.equal(timerFired, true, "Worker reads must not monopolize the HTTP event loop");
    const snapshots = await reads;
    assert.equal(snapshots.length, 8);
    assert.ok(snapshots.every((snapshot) => snapshot.window.items.length === 200));
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Timeline read pool single-flights duplicate snapshots and rejects work after close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-timeline-read-singleflight-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    store.upsertSession({
      id: "singleflight",
      title: "Single Flight",
      agent: "Codex",
      provider: "codex-app-server",
      status: "complete"
    });
    store.upsertTimelineItemProjection("singleflight", {
      id: "message",
      type: "agentMessage",
      text: "ready"
    });
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 1 });
    const input = { sessionId: "singleflight", provider: "codex-app-server", limit: 200 };
    const first = pool.readStoredTimelineSnapshot(input);
    const duplicate = pool.readStoredTimelineSnapshot(input);
    assert.equal(first, duplicate);
    assert.deepEqual((await first).window.items.map((item) => item.id), ["message"]);

    await pool.close();
    await assert.rejects(
      pool.readStoredTimelineSnapshot(input),
      (error) => error.code === "TIMELINE_READ_POOL_CLOSED" && error.statusCode === 503
    );
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a stale final answer follows its own persisted turn on historical reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-final-turn-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    const sessionId = "session:final";
    store.upsertSession({ id: sessionId, title: "Final", provider: "codex-app-server", status: "running" });
    const item = { id: "final", turnId: "turn", bindingId: "binding", turnStatus: "inProgress",
      type: "agentMessage", title: "", text: "done", presentationRole: "final_answer", status: "completed" };
    store.upsertTimelineItemProjection(sessionId, item);
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 1 });
    const read = async () => (await pool.readTimelineWindow({ sessionId, limit: 20 })).window.items[0].turnStatus;
    assert.equal(await read(), "inProgress");
    store.upsertSessionTurn({ sessionId, turnId: "turn", bindingId: "other", routingVersion: 1,
      executionStatus: "completed", finalItemId: item.id });
    assert.equal(await read(), "inProgress");
    store.upsertSessionTurn({ sessionId, turnId: "turn", bindingId: item.bindingId, routingVersion: 1,
      executionStatus: "completed", finalItemId: item.id });
    assert.equal(await read(), "completed");
  } finally {
    await pool?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

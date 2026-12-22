import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUICK_MESSAGE_DEFAULTS, eligibleQuickMessage, rankQuickMessages } from "../src/application/quickMessageRecommendations.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { TimelineReadPool } from "../src/store/timelineReadPool.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

test("defaults are cold-start fallback and all eight slots can be learned", () => {
  assert.deepEqual(QUICK_MESSAGE_DEFAULTS, ["继续", "开始开发", "给我一个完整方案"]);
  const empty = rankQuickMessages([], [], "a");
  assert.deepEqual(empty.items.map(item => item.text), QUICK_MESSAGE_DEFAULTS);
  const rows = Array.from({ length: 8 }, (_, index) => ({ text: `常用指令${index}`, count: 4 }));
  const populated = rankQuickMessages(rows, [], "a");
  assert.equal(populated.items.length, 8);
  assert.ok(populated.items.every(item => item.scope === "workerSession"));
  const repeatedDefault = rankQuickMessages([{ text: "继续", count: 5 }], [], "a");
  assert.equal(repeatedDefault.items.find(item => item.text === "继续").id, empty.items[0].id);
  assert.equal(repeatedDefault.items[0].scope, "workerSession");
  assert.equal(repeatedDefault.items[0].count, 5);
  assert.equal(repeatedDefault.items.filter(item => item.text === "继续").length, 1);
  const partial = rankQuickMessages(rows.slice(0, 6), [], "a");
  assert.equal(partial.items.length, 8);
  assert.equal(partial.items.filter(item => item.scope === "default").length, 2);
  const capped = rankQuickMessages([...rows, { text: "额外指令", count: 2 }], [], null);
  assert.equal(capped.items.length, 8);
  assert.ok(capped.items.every(item => item.scope === "session"));
});

test("question mark widths share frequency and identity while preserving the latest spelling", () => {
  const { items } = rankQuickMessages([
    { text: "?", created_at: "2026-01-01" }, { text: "？", created_at: "2026-01-02" },
    { text: "??", count: 2 }
  ], [], null);
  const single = items.filter(item => ["?", "？"].includes(item.text));
  assert.equal(single.length, 1);
  assert.equal(single[0].text, "？");
  assert.equal(single[0].count, 2);
  assert.equal(single[0].id, rankQuickMessages([{ text: "?", count: 2 }], [], null).items[0].id);
  assert.ok(items.some(item => item.text === "??"));
});

test("short exact repeats rank before common defaults; sensitive/attachment content stays out", () => {
  const row = (text, worker_session_id = "a", extra = {}) => ({ text, worker_session_id, ...extra });
  const result = rankQuickMessages([
    row("检查布局"), row(" 检查布局 "), row("检查布局"),
    row("一次性的消息"), row("secret=private"), row("secret=private"),
    row("图片检查", "a", { raw_metadata_json: '{"images":[{}]}' }),
    row("图片检查", "a", { raw_metadata_json: '{"images":[{}]}' })
  ], [row("继续"), row("继续"), row("继续", "b")], "a");
  assert.equal(result.workerSessionId, "a");
  assert.equal(result.items[0].text, "检查布局");
  assert.equal(result.items[0].count, 3);
  assert.equal(result.items[1].scope, "common");
  assert.equal(new Set(result.items.map(item => item.text)).size, result.items.length);
  assert.ok(result.items.length <= 8);
  assert.ok(!result.items.some(item => /secret|图片|一次性/.test(item.text)));
  for (const text of ["/private/path", "https://example.com", "API_KEY=abc", "密码是 abcdef", "联系 user@example.com", "\n继续", "a".repeat(41)]) {
    assert.equal(eligibleQuickMessage(text), null);
  }
});

test("real SQLite read worker isolates workers across Providers and matches mobile contract", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-quick-messages-"));
  const dbPath = join(directory, "db.sqlite"), configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory });
  let pool;
  try {
    await store.initialize();
    const agent = store.createAgent({ id: "agent:quick", name: "Quick messages" });
    store.createProject({ id: "w", name: "Project", contributorAgentIds: [agent.agentId] });
    for (const id of ["a", "b", "c"]) store.createWorkerSession({ id, projectId: "w", title: id });
    for (const [id, provider, workerSessionId] of [["a1", "codex-app-server", "a"], ["c1", "claude-code", "c"], ["b1", "openclacky", "b"]]) {
      store.upsertSession({ id, title: id, agent: "Agent", provider, status: "complete", sessionKind: "worker", workerSessionId, projectId: "w" });
    }
    let sequence = 0;
    function message(sessionId, text, extra = {}) {
      store.upsertTimelineItemProjection(sessionId, { id: `m${++sequence}`, type: "userMessage", text, ...extra });
    }
    message("a1", "检查布局"); message("a1", "检查布局");
    message("b1", "检查接口"); message("b1", "检查接口");
    message("a1", "继续"); message("a1", "继续"); message("b1", "继续");
    message("a1", "自动化输入", { presentationRole: "automation" });
    message("a1", "自动化输入", { presentationRole: "automation" });
    message("a1", "协作请求", { presentationRole: "collaboration" });
    message("a1", "协作请求", { presentationRole: "collaboration" });
    message("a1", "失败的指令", { status: "failed" }); message("a1", "失败的指令", { status: "failed" });
    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: directory, size: 1 });
    const desktop = await pool.readQuickMessages({ sessionId: "a1" });
    const api = new ClientSessionAPI({ store, readWindow: async () => ({}), actions: () => ({}),
      quickMessages: sessionId => pool.readQuickMessages({ sessionId }) });
    const mobile = await api.quickMessages({ deviceId: "d" }, "a1");
    assert.deepEqual(mobile, desktop);
    const isolated = await pool.readQuickMessages({ sessionId: "c1" });
    assert.ok(!isolated.items.some(item => item.text === "检查布局"));
    assert.ok(desktop.items.some(item => item.text === "检查布局" && item.scope === "workerSession" && item.count === 2));
    assert.ok(!desktop.items.some(item => /检查接口|自动化|协作|失败/.test(item.text)));
    const other = await pool.readQuickMessages({ sessionId: "b1" });
    assert.ok(other.items.some(item => item.text === "检查接口"));
    assert.ok(!other.items.some(item => item.text === "检查布局"));
    message("a1", "检查布局");
    const refreshed = await pool.readQuickMessages({ sessionId: "a1" });
    assert.equal(refreshed.items.find(item => item.text === "检查布局").count, 3,
      "new sends invalidate the bounded recommendation cache immediately");
    store.upsertTimelineItemProjection("a1", { id: "m1", type: "userMessage", text: "检查布局", status: "failed" });
    const afterFailure = await pool.readQuickMessages({ sessionId: "a1" });
    assert.equal(afterFailure.items.find(item => item.text === "检查布局").count, 2,
      "in-place eligibility updates invalidate the read-worker cache without waiting for its TTL");
    store.upsertTimelineItemProjection("a1", { id: "m1", type: "userMessage", text: "检查布局", status: "completed" });
    message("a1", "总结一下"); message("b1", "总结一下"); message("b1", "总结一下");
    // Move the learned commands beyond both former sampling windows. Bulk SQL
    // keeps this fixture cheap and exercises the real read-worker query plan.
    store.db.run(`WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM n WHERE value < 21000)
      INSERT INTO session_items (id, session_id, turn_id, turn_status, title, type, text, created_at, raw_metadata_json)
      SELECT 'tool-' || value, 'b1', 'bulk', 'completed', '', 'commandExecution', '工具输出', '2099-01-01T00:00:00Z', '{}' FROM n`);
    store.db.run(`WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM n WHERE value < 2100)
      INSERT INTO session_items (id, session_id, turn_id, turn_status, title, type, text, created_at, raw_metadata_json)
      SELECT 'one-off-' || value, 'a1', 'bulk', 'completed', '', 'userMessage', '一次消息' || value, '2099-01-01T00:00:00Z', '{}' FROM n`);
    const started = performance.now();
    const historical = await pool.readQuickMessages({ sessionId: "a1" });
    const elapsed = performance.now() - started;
    assert.equal(historical.items.find(item => item.text === "检查布局").count, 3,
      "new one-off messages do not erase a Task's historical repeats");
    assert.ok(historical.items.some(item => item.text === "总结一下" && item.scope === "common"),
      "tool traffic does not erase cross-Task common-message history");
    console.log(`quick-message worker: 23k extra history rows, ${elapsed.toFixed(1)}ms, ${historical.items.length} output items`);
    for (let index = 0; index < 8; index++) {
      message("a1", `常用操作${index}`); message("a1", `常用操作${index}`);
    }
    const full = await api.quickMessages({ deviceId: "d" }, "a1");
    assert.equal(full.items.length, 8);
    assert.ok(full.items.every(item => item.scope !== "default"));
    assert.deepEqual(full, await pool.readQuickMessages({ sessionId: "a1" }));
    await assert.rejects(api.quickMessages({ deviceId: "d" }, "missing"), { code: "SESSION_NOT_AVAILABLE" });
    assert.ok(pool.inFlightByKey.size <= 1);
  } finally {
    await pool?.close(); await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

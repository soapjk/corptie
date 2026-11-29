import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { buildWorkspaceHandoff, workspaceHandoffBudget } from "../src/application/workspaceHandoff.mjs";

const context = { sourceCwd: "/source", targetCwd: "/target", lastCompletedTurnId: "complete" };
const message = (id, text, type = "userMessage") => ({ id, type, text, turnStatus: "completed" });

test("handoff budget uses the target window and reserves space for the next turn", () => {
  assert.equal(workspaceHandoffBudget({ contextWindow: 32_000 }), 3_200);
  assert.equal(workspaceHandoffBudget({ contextWindow: 128_000 }), 8_000);
  assert.equal(workspaceHandoffBudget({ contextWindow: 8_000, existingTokens: 5_500, inputTokens: 300 }), 200);
  assert.equal(workspaceHandoffBudget({}), 2_000);
});

test("completed history moves in chronological order; only older history goes to compression", async () => {
  const history = Array.from({ length: 12 }, (_, i) => message(String(i), `message number ${i}`,
    i % 2 ? "agentMessage" : "userMessage"));
  const failed = { ...message("failed", "failed input"), turnStatus: "failed" };
  const calls = [];
  const prompt = await buildWorkspaceHandoff({
    readPage: async cursor => cursor
      ? { items: history.slice(0, 3).reverse(), cursor: null }
      : { items: [failed, ...history.slice(3).reverse()], cursor: "older" },
    context, contextWindow: 32_000,
    compress: async source => {
      calls.push(source.entries.map(entry => entry.content));
      return { schemaVersion: 1, work: "Preserve the original decision" };
    }
  });
  assert.deepEqual(calls, [["message number 0", "message number 1", "message number 2", "message number 3"]]);
  assert.match(prompt, /Preserve the original decision/);
  assert.match(prompt, /"id":"4".*"text":"message number 4"/);
  assert.ok(prompt.indexOf('"id":"4"') < prompt.indexOf('"id":"11"'));
  assert.doesNotMatch(prompt, /failed input/);
});

test("large multibyte messages respect the serialized budget and keep the latest instruction", async () => {
  const prompt = await buildWorkspaceHandoff({
    readPage: async () => [message("latest", "开始" + "长".repeat(10_000) + "最终指令")],
    context, contextWindow: 32_000
  });
  assert.ok(Buffer.byteLength(prompt) <= 3_200);
  assert.match(prompt, /开始.*omitted.*最终指令/);
});

test("compression failure still gives the new thread the latest original and an extractive handoff", async () => {
  const prompt = await buildWorkspaceHandoff({
    readPage: async () => Array.from({ length: 10 }, (_, i) => message(String(i), `Original constraint ${i}`)),
    context, contextWindow: 32_000,
    compress: async () => { throw new Error("timeout"); }
  });
  assert.match(prompt, /Original constraint 0/);
  assert.match(prompt, /"id":"9".*"text":"Original constraint 9"/);
});

test("an unavailable completed boundary is reported without reading newer entries", async () => {
  await assert.rejects(buildWorkspaceHandoff({
    context, readPage: async () => ({ boundaryUnavailable: true, items: [], cursor: null })
  }), { code: "WORKSPACE_HANDOFF_BOUNDARY_UNAVAILABLE" });
});

test("database handoff pagination is bounded by the completed Turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-handoff-pages-"));
  const dbPath = join(directory, "history.sqlite");
  let store;
  let reader;
  try {
    store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
    await store.initialize({ resolveDataPath: false });
    const sessionId = "session:handoff-pages";
    store.db.run("INSERT INTO sessions (id,title,agent,provider,status,created_at,updated_at) VALUES (?, 'Fixture','test','codex','complete',?,?)",
      [sessionId, "2026-11-27T00:00:00Z", "2026-11-27T00:00:00Z"]);
    for (let i = 0; i < 17; i++) {
      const time = `2026-11-27T00:00:${String(i).padStart(2, "0")}Z`;
      const turn = i === 14 ? "boundary" : "turn:" + i;
      store.db.run(`INSERT INTO session_items (session_id,id,turn_id,turn_status,type,title,text,created_at)
        VALUES (?,?,?,?,'userMessage','User',?,?)`,
      [sessionId, "item:" + i, turn, i === 5 ? "failed" : "completed", "message " + i, time]);
    }
    await store.close();
    store = null;
    reader = new AsyncCorptieStore({ dbPath, readConcurrency: 1 });
    await reader.initialize();
    const input = { sessionId, lastCompletedTurnId: "boundary" };
    const first = await reader.readWorkspaceHandoffPage(input);
    const second = await reader.readWorkspaceHandoffPage({ ...input, cursor: first.cursor });
    assert.equal(first.items.length, 12);
    assert.ok(first.cursor);
    assert.equal(second.cursor, null);
    assert.deepEqual([...first.items, ...second.items].map(item => item.id),
      [14, 13, 12, 11, 10, 9, 8, 7, 6, 4, 3, 2, 1, 0].map(i => "item:" + i));
    assert.equal((await reader.readWorkspaceHandoffPage({ ...input, lastCompletedTurnId: "missing" })).boundaryUnavailable, true);
  } finally {
    await reader?.close();
    await store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

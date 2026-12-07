import test from "node:test";
import assert from "node:assert/strict";
import { FeishuSyncScheduler } from "../src/feishu/feishuSyncScheduler.mjs";

test("concurrent sync requests coalesce into one follow-up pass", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let count = 0;
  const scheduler = new FeishuSyncScheduler({
    store: {}, requestSync: () => {},
    syncBotOnce: async () => { count += 1; if (count === 1) await pending; }
  });
  const first = scheduler.syncBot("bot");
  await Promise.resolve();
  const second = scheduler.syncBot("bot");
  const third = scheduler.syncBot("bot");
  assert.equal(count, 1);
  release();
  await Promise.all([first, second, third]);
  assert.equal(count, 2);
  assert.equal(scheduler.syncRuns.size, 0);
});

test("each destination consumes every update in order while a slow destination is isolated", async () => {
  const scheduler = new FeishuSyncScheduler({});
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const deliveries = [];
  for (const n of [1,2]) {
    scheduler.enqueue("slow", async () => { await gate; deliveries.push("slow"+n); });
    scheduler.enqueue("fast", async () => { deliveries.push("fast"+n); });
  }
  await new Promise(setImmediate);
  assert.deepEqual(deliveries, ["fast1","fast2"]);
  resume();
  await new Promise(setImmediate);
  assert.deepEqual(deliveries, ["fast1","fast2","slow1","slow2"]);
  assert.equal(scheduler.queues.size, 0);
  scheduler.close();
});

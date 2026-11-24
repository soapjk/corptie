import test from "node:test";
import assert from "node:assert/strict";
import { createAdaptivePollTimer } from "../src/application/adaptivePollTimer.mjs";

// Deterministic manual clock: schedule() records callbacks, tick() fires them.
function manualClock() {
  const pending = new Map();
  let nextId = 1;
  let cancelled = new Set();
  return {
    schedule(fn, delay) {
      const id = nextId++;
      pending.set(id, { fn, delay });
      return { id, unref() {} };
    },
    cancel(handle) { cancelled.add(handle.id); pending.delete(handle.id); },
    async fire() {
      const entry = [...pending.entries()].find(([id]) => !cancelled.has(id));
      assert.ok(entry, "expected a scheduled poll");
      pending.delete(entry[0]);
      await entry[1].fn();
    },
    nextDelay() {
      const entry = [...pending.entries()].find(([id]) => !cancelled.has(id));
      return entry?.[1].delay;
    }
  };
}

test("idle and failed drains back off, busy drains return to the minimum interval", async () => {
  const clock = manualClock();
  let mode = "busy";
  let drains = 0;
  const errors = [];
  const timer = createAdaptivePollTimer({
    drain: async () => {
      drains++;
      if (mode === "fail") throw new Error("queue saturated");
      return mode === "busy" ? { processed: 2, hasMore: true } : { processed: 0, hasMore: false };
    },
    onError: error => errors.push(error.message),
    minMs: 250, maxMs: 2000,
    schedule: clock.schedule, cancel: clock.cancel, unref: false
  });

  timer.start();
  assert.equal(clock.nextDelay(), 250, "first poll uses the minimum interval");

  // Busy work keeps the short interval.
  await clock.fire();
  assert.equal(clock.nextDelay(), 250);

  // An idle drain doubles the delay.
  mode = "idle";
  await clock.fire();
  assert.equal(clock.nextDelay(), 500);

  // Consecutive idle drains cap at maxMs.
  await clock.fire();
  assert.equal(clock.nextDelay(), 1000);
  await clock.fire();
  assert.equal(clock.nextDelay(), 2000);
  await clock.fire();
  assert.equal(clock.nextDelay(), 2000, "delay never exceeds maxMs");

  // A failure also backs off and is reported.
  mode = "fail";
  await clock.fire();
  assert.deepEqual(errors, ["queue saturated"]);
  assert.equal(clock.nextDelay(), 2000);

  // Fresh work immediately restores the short interval.
  mode = "busy";
  await clock.fire();
  assert.equal(clock.nextDelay(), 250);
  timer.stop();
  assert.ok(drains >= 7);
});

test("stop cancels the pending poll and prevents rescheduling", async () => {
  const clock = manualClock();
  let drains = 0;
  const timer = createAdaptivePollTimer({
    drain: async () => { drains++; return { processed: 0, hasMore: false }; },
    minMs: 250, maxMs: 2000,
    schedule: clock.schedule, cancel: clock.cancel, unref: false
  });
  timer.start();
  timer.stop();
  assert.equal(clock.nextDelay(), undefined, "no poll remains scheduled");
  await clock.fire().catch(() => {});
  assert.equal(drains, 0, "stopped timer never drains");
});

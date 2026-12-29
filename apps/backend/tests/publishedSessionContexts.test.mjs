import assert from "node:assert/strict";
import test from "node:test";
import { indexMentionTargets } from "../src/application/messageMentionContext.mjs";
import { PublishedSessionContexts } from "../src/application/publishedSessionContexts.mjs";

test("shadow preparation prioritizes cold readers and releases them on cancellation or persistent failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ref = { sessionId: "shadow", bindingId: "b", routingVersion: 1,
    metadata: { session: { sessionPurpose: "coordinationShadow" } } };
  const order = [];
  const contexts = new PublishedSessionContexts({
    inventory: async () => ["ordinary", "shadow"],
    build: async id => {
      order.push(id);
      if (id === "shadow") throw new Error("scope unavailable");
      return { sessionId: id };
    },
    revision: () => 1, report() {}
  });
  t.after(() => contexts.close());
  const controller = new AbortController();
  const cancelled = contexts.read(ref, { signal: controller.signal });
  const pending = contexts.read(ref);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(contexts.waiters.get("shadow").size, 1);
  contexts.started = true;
  await contexts.refresh();
  assert.deepEqual(order, ["shadow", "ordinary"]);
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, { code: "SHADOW_CONTEXT_TIMEOUT", dispatchState: "not_sent" });
  assert.equal(contexts.waiters.size, 0);
});

test("cold readers wait for the producer and refresh retains the last publication", async () => {
  const ref = { sessionId: "s", bindingId: "b", routingVersion: 1 };
  let version = 1, builds = 0;
  let next = Promise.withResolvers();
  const cache = new PublishedSessionContexts({
    inventory: async () => ["s"], build: async () => {
      builds++;
      return { ...ref, value: await next.promise };
    }, revision: () => version, report: assert.fail
  });
  const cold = cache.read(ref);
  assert.equal(builds, 0);
  cache.started = true;
  const initial = cache.refresh();
  next.resolve("one");
  await initial;
  assert.equal((await cold).value, "one");
  await cache.refresh();
  assert.equal(builds, 1);
  version++;
  next = Promise.withResolvers();
  const refresh = cache.refresh();
  assert.equal((await cache.read(ref)).value, "one");
  next.resolve("two");
  await refresh;
  assert.equal((await cache.read(ref)).value, "two");
  assert.equal(cache.current({ ...ref, bindingId: "other" }), null);
  assert.equal(cache.current({ ...ref, routingVersion: 2 }), null);
  cache.close();
});

test("published mention names are shared by logical and legacy IDs and remain message-specific", () => {
  const resolve = indexMentionTargets([
    { targetType: "session", targetId: "logical", legacyId: "legacy", displayName: "Target" },
    { targetType: "skill", targetId: "skill", displayName: "Installed skill" }
  ]);
  const mentions = ["legacy", "logical"].map(targetId => ({ targetType: "session", targetId }));
  assert.deepEqual(resolve("sender", mentions).mentions, [{ targetType: "session", targetId: "logical", displayName: "Target" }]);
  assert.equal(resolve("legacy", mentions), null);
  assert.equal(resolve("sender", []), null);
});

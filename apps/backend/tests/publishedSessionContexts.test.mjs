import assert from "node:assert/strict";
import test from "node:test";
import { indexMentionTargets } from "../src/application/messageMentionContext.mjs";
import { PublishedSessionContexts } from "../src/application/publishedSessionContexts.mjs";

test("cold readers wait for the producer and refresh retains the last publication", async () => {
  const ref = { sessionId: "s", bindingId: "b", routingVersion: 1 };
  let version = 1, auth = 0, builds = 0;
  let next = Promise.withResolvers();
  const cache = new PublishedSessionContexts({
    inventory: async () => ["s"], build: async () => {
      builds++;
      return { ...ref, value: await next.promise };
    }, revision: () => version, authority: () => auth, report: assert.fail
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
  auth++;
  version++;
  assert.equal(cache.current(ref), null);
  const protectedRead = cache.read(ref);
  await cache.refresh();
  assert.equal((await protectedRead).authorityVersion, auth);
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

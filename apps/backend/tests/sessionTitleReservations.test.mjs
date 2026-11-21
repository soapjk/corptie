import assert from "node:assert/strict";
import test from "node:test";
import { createSessionTitleReservations } from "../src/application/sessionTitleReservations.mjs";

function fixture(identities = []) {
  return createSessionTitleReservations({
    store: {
      listSessionTitleIdentities: () => identities,
      getLogicalSession: (id) => id === "logical" ? { legacySessionId: "stored" } : null,
      getLogicalSessionByLegacySessionId: () => null
    }
  });
}

test("pending reservations reject normalized duplicates and release their title", async () => {
  const titles = fixture();
  const release = await titles.reserveSessionTitle("Alpha");
  await assert.rejects(titles.reserveSessionTitle(" alpha "), {
    code: "SESSION_TITLE_CONFLICT", statusCode: 409, suggestedTitle: "alpha_1"
  });
  assert.equal(await titles.availableTitle("Alpha"), "Alpha_1");
  release();
  assert.equal(await titles.availableTitle("Alpha"), "Alpha");
});

test("persisted conflict suggestions also exclude titles held by pending creations", async () => {
  const titles = fixture([{ id: "stored", title: "Alpha" }]);
  await titles.reserveSessionTitle("Alpha_1");
  await assert.rejects(titles.reserveSessionTitle("Alpha"), {
    code: "SESSION_TITLE_CONFLICT", conflictingSessionId: "stored", suggestedTitle: "Alpha_2"
  });
});

test("rename excludes the canonical stored identity of a logical session", async () => {
  const titles = fixture([{ id: "stored", title: "Alpha" }]);
  const release = await titles.reserveSessionTitle("Alpha", "logical");
  assert.equal(typeof release, "function");
  release();
});

test("agent title suggestions see the same pending reservation set", async () => {
  const titles = fixture();
  const release = await titles.reserveSessionTitle("Worker_Session");
  assert.equal(await titles.availableAgentTitle("Worker"), "Worker_Session_1");
  release();
  assert.equal(await titles.availableAgentTitle("Worker"), "Worker_Session");
});

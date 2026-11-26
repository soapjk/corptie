import test from "node:test";
import assert from "node:assert/strict";
import { withDetailScope, currentDetailScope, refreshDetailScope, bindDetailRequest } from "../src/application/detailRequestScope.mjs";

test("concurrent Detail responses retain their own Session and recheck the persisted binding before writing", async () => {
  const values = new Map(["first", "second"].map(id => [id, { session: { id }, logicalSessionId: "logical:" + id,
    routingVersion: 1, task: { id: "task" }, project: { id: "project" } }]));
  const store = { readDetailDocumentScope: async id => structuredClone(values.get(id)) };
  const guards = await Promise.all([...values.keys()].map(id => withDetailScope(store, id, null, () => bindDetailRequest(async () => {
    await refreshDetailScope();
    return currentDetailScope(store, id).session.id;
  }))));
  values.get("first").routingVersion++;
  await assert.rejects(guards[0](), { code: "DETAIL_BINDING_CHANGED" });
  assert.equal(await guards[1](), "second");
  values.get("first").routingVersion--;
  await assert.rejects(guards[0](), { code: "DETAIL_BINDING_CHANGED" });
  assert.throws(() => currentDetailScope(store, "second"), { code: "DETAIL_SCOPE_FORBIDDEN" });
});

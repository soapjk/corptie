import assert from "node:assert/strict";
import test from "node:test";
import { consumeStartupObservation, associateStartupGateway, bindStartupGateway, finishStartupGateway, issueStartupGateway, readStartupGateway, revokeStartupGateway } from "../src/application/startupGatewayAttachment.mjs";
import { CollaborationHttpClient } from "../src/mcp/collaborationHttpClient.mjs";

test("creation attempts expire independently and only their returned Session can claim the binding", () => {
  const first = issueStartupGateway("operation");
  const second = issueStartupGateway("operation");
  associateStartupGateway(first, "retired");
  associateStartupGateway(second, "current");
  revokeStartupGateway("operation", first);
  assert.equal(readStartupGateway(first), undefined);
  assert.equal(readStartupGateway("operation"), undefined);
  assert.equal(readStartupGateway(second), null);
  assert.equal(bindStartupGateway("operation", "retired", "other"), false);
  assert.equal(bindStartupGateway("operation", "current", "binding"), true);
  assert.deepEqual(readStartupGateway(second), { sessionId: "current", providerBindingId: "binding" });
  finishStartupGateway(second, "v1");
  assert.equal(consumeStartupObservation(second, { sessionId: "current", providerBindingId: "other" }), null);
  const evidence = { sessionId: "current", providerBindingId: "binding" };
  assert.equal(consumeStartupObservation(second, evidence), "v1");
  assert.equal(consumeStartupObservation(second, evidence), null);
  assert.equal(readStartupGateway(second), undefined);
});

test("early list returns without waiting, early call is refused, concurrent bound calls share the exchange", async () => {
  let active = false;
  let exchanges = 0;
  const client = new CollaborationHttpClient({ baseUrl: "http://localhost", startupTicket: "secret", fetch(url, init) {
    if (url.pathname.endsWith("/startup")) {
      assert.equal(init.headers["x-corptie-startup-ticket"], "secret");
      exchanges++;
      return Response.json(active ? { route: { sessionId: "s", providerBindingId: "b" } } : { tools: [], revision: "startup" });
    }
    assert.equal(init.headers["x-corptie-startup-ticket"], undefined);
    assert.equal(init.headers["x-corptie-provider-binding-id"], "b");
    return Response.json({ ok: true });
  } });
  assert.equal((await client.get("/internal/session/tool/catalog")).revision, "startup");
  await assert.rejects(client.post("/internal/session/tool", {}), { code: "SESSION_BINDING_PENDING" });
  active = true;
  await Promise.all([client.get("/internal/session/tool/catalog"), client.post("/internal/session/tool", {})]);
  assert.equal(exchanges, 3);
});

import assert from "node:assert/strict";
import test from "node:test";
import { CollaborationHttpClient } from "../src/mcp/collaborationHttpClient.mjs";

import { authenticGatewayBinding, collaborationMcpEnvironment } from "../src/utils/collaborationRuntime.mjs";

test("connection identity is bound to one route and has no one-time exchange or expiry", async () => {
  assert.throws(() => collaborationMcpEnvironment({}), { code: "MCP_GATEWAY_BINDING_REQUIRED" });
  const metadata = { providerBindingId: "binding:reserved" };
  const env = collaborationMcpEnvironment({ metadata });
  assert.equal(env.CORPTIE_SESSION_ID, undefined);
  const proof = env.CORPTIE_MCP_BINDING_PROOF;
  assert.equal(authenticGatewayBinding("binding:other", proof), false);
  assert.equal(authenticGatewayBinding(metadata.providerBindingId, proof.slice(1)), false);
  assert.equal(authenticGatewayBinding(metadata.providerBindingId, null), false);
  let sent = 0;
  const client = new CollaborationHttpClient({
    sessionScope: metadata, bindingProof: proof,
    fetch: async (url, { method, headers, body }) => {
      sent++;
      assert.equal(method, "POST");
      assert.equal(url.pathname, "/internal/session/tool");
      assert.ok(authenticGatewayBinding(headers["x-corptie-provider-binding-id"], headers["x-corptie-mcp-binding-proof"]));
      assert.ok(!body.includes(proof));
      return new Response('{"ok":true}');
    }
  });
  const replies = await Promise.all(Array.from({ length: 100 }, () => client.post("/internal/session/tool", { tool: "corptie_tool_call" })));
  assert.equal(sent, 100);
  assert.ok(replies.every(reply => reply.ok));
});

test("a lost response never silently replays a call", async () => {
  let sent = 0;
  const client = new CollaborationHttpClient({ fetch: async () => { sent++; throw new Error("disconnected"); } });
  await assert.rejects(client.post("/internal/session/tool"), { code: "BACKEND_UNAVAILABLE" });
  assert.equal(sent, 1);
});

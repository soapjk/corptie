import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCollaborationMcpServer } from "../src/mcp/collaborationMcpServer.mjs";

test("collaboration MCP uses the fixed gateway for direct independent creation without a catalog lookup", async () => {
  const calls = [];
  const server = createCollaborationMcpServer({
    client: {
      get: async () => assert.fail("known tools need no discovery request"),
      post: async (path, body) => { calls.push({ path, body }); return { status: "ready" }; }
    }
  });
  const client = new Client({ name: "gateway-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name), [
      "corptie_tool_catalog_search", "corptie_tool_domain_load", "corptie_tool_call"
    ]);
    const request = { tool: "corptie_collaboration_tasks_create", arguments: {
      title: "Review", agent_id: "agent:reviewer", idempotency_key: "review:1"
    } };
    const receipt = await client.callTool({ name: "corptie_tool_call", arguments: request });
    assert.equal(receipt.structuredContent.status, "ready");
    assert.deepEqual(calls, [{
      path: "/internal/session/tool",
      body: { tool: "corptie_tool_call", arguments: request }
    }]);
  } finally {
    await client.close();
    await server.close();
  }
});

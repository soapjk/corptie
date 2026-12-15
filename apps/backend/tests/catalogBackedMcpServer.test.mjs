import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createCatalogBackedMcpServer } from "../src/mcp/catalogBackedMcpServer.mjs";

test("authenticated MCP lists only the latest applied catalog and delegates calls by canonical name", async () => {
  let tools = [{
    name: "corptie_tool_catalog_search", description: "search",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  }];
  const calls = [];
  const observations = [];
  const server = createCatalogBackedMcpServer({
    pollIntervalMs: 0,
    client: {
      get: async (path, search) => {
        assert.equal(path, "/internal/session/tool/catalog");
        assert.match(search.observationId, /^[0-9a-f-]{36}$/);
        observations.push(search.observationId);
        return { tools };
      },
      post: async (path, body) => { calls.push({ path, body }); return { ok: true, canonical: body.tool }; }
    }
  });
  const client = new Client({ name: "catalog-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["corptie_tool_catalog_search"]);
    tools = [{
      name: "corptie_artifact_get", description: "get artifact",
      inputSchema: { type: "object", properties: {}, additionalProperties: false }
    }];
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["corptie_artifact_get"]);
    assert.equal(new Set(observations).size, 2);
    const result = await client.callTool({ name: "corptie_artifact_get", arguments: {} });
    assert.equal(result.structuredContent.canonical, "corptie_artifact_get");
    assert.deepEqual(calls, [{
      path: "/internal/session/tool",
      body: { tool: "corptie_artifact_get", arguments: {} }
    }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("tools/list diagnostics correlate rejection without exposing backend details", async () => {
  const events = [];
  const server = createCatalogBackedMcpServer({
    pollIntervalMs: 0,
    recordDiagnostic: (event) => events.push(event),
    client: { get: async () => { throw Object.assign(new Error("private backend detail"), { code: "SESSION_BINDING_CHANGED" }); } }
  });
  const client = new Client({ name: "catalog-diagnostic-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await assert.rejects(client.listTools());
    assert.deepEqual(events.map((event) => event.status), ["received", "rejected"]);
    assert.equal(events[0].observationId, events[1].observationId);
    assert.equal(events[1].errorCode, "SESSION_BINDING_CHANGED");
    assert.equal(JSON.stringify(events).includes("private backend detail"), false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("only an explicitly retryable list gets one new observation and calls are never replayed", async () => {
  const observations = [];
  const signals = [];
  let posts = 0;
  const stale = () => Object.assign(new Error("plan changed"), {
    code: "PROVIDER_TOOL_OBSERVATION_STALE", details: { retryList: true }
  });
  const server = createCatalogBackedMcpServer({
    pollIntervalMs: 0,
    client: {
      get: async (_, { observationId }, { signal }) => {
        observations.push(observationId);
        signals.push(signal);
        if (observations.length === 2) return { tools: [] };
        throw stale();
      },
      post: async () => { posts++; throw stale(); }
    }
  });
  const client = new Client({ name: "catalog-retry-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    assert.deepEqual((await client.listTools()).tools, []);
    assert.equal(observations.length, 2);
    assert.ok(signals[0] instanceof AbortSignal);
    assert.equal(signals[0], signals[1]);
    await assert.rejects(client.listTools());
    assert.equal(observations.length, 4);
    assert.equal(new Set(observations).size, 4);
    assert.equal((await client.callTool({ name: "corptie_tool_call", arguments: {} })).isError, true);
    assert.equal(posts, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("authenticated MCP announces an assignment-driven catalog revision change", async () => {
  let revision = "catalog:skills:none";
  let changed = 0;
  let announceChange;
  const server = createCatalogBackedMcpServer({
    client: {
      get: async (path) => path.endsWith("/revision")
        ? { revision }
        : { revision, tools: [] },
      post: async () => ({ ok: true }),
      subscribeCatalogChanges: (callback) => {
        announceChange = callback;
        return () => {};
      }
    }
  });
  const client = new Client({ name: "catalog-notification-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client.setNotificationHandler(
    ToolListChangedNotificationSchema,
    async () => { changed += 1; }
  );
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await client.listTools();
    revision = "catalog:skills:assigned";
    await announceChange();
    assert.equal(changed, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test('revision notifications retry boundedly until real tools/list acknowledges the desired generation', async () => {
  let revision = 'old';
  let now = 0;
  let check;
  let notices = 0;
  const server = createCatalogBackedMcpServer({ clock: () => now, client: {
    get: async () => ({ revision, tools: [] }),
    subscribeCatalogChanges: callback => { check = callback; return () => {}; }
  } });
  const client = new Client({ name: 'bounded-notices', version: '1' });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notices++; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    await client.listTools();
    revision = 'pending';
    for (let i = 0; i < 6; i++) { now += 5000; await check(); }
    assert.equal(notices, 3);
    await client.listTools();
    now += 5000;
    await check();
    assert.equal(notices, 3);
    revision = 'next';
    await check();
    assert.equal(notices, 4);
  } finally { await client.close(); await server.close(); }
});

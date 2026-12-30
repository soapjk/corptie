import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCatalogBackedMcpServer } from "../src/mcp/catalogBackedMcpServer.mjs";

async function linked(t, post) {
  const server = createCatalogBackedMcpServer({ client: {
    get: () => assert.fail("list must not read a remote catalog"),
    subscribeCatalogChanges: () => assert.fail("a static list has no subscription"),
    post
  } });
  const client = new Client({ name: "catalog-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right), client.connect(left)]);
  t.after(() => Promise.all([client.close(), server.close()]));
  return client;
}

test("SDK handshakes and concurrent lists do not depend on a committed route or version", async t => {
  const calls = [];
  const client = await linked(t, async (path, body) => { calls.push({ path, body }); return { ok: true }; });
  const lists = await Promise.all(Array.from({ length: 100 }, () => client.listTools()));
  for (const { tools } of lists) {
    assert.deepEqual(tools.map(tool => tool.name), ["corptie_tool_catalog_search", "corptie_tool_domain_load", "corptie_tool_call"]);
    assert.deepEqual(tools[1].inputSchema.required, ["domain_id"]);
  }
  assert.equal(calls.length, 0);
  assert.ok(!client.getServerCapabilities().tools.listChanged);
  const request = { name: "corptie_tool_domain_load", arguments: { domain_id: "artifacts" } };
  const loaded = await client.callTool(request);
  assert.ok(!loaded.isError);
  await client.listTools();
  assert.deepEqual(calls, [{ path: "/internal/session/tool", body: { tool: request.name, arguments: request.arguments } }]);
});

test("only gateway names may cross the connection and failed calls are never repeated", async t => {
  let sent = 0;
  const client = await linked(t, async () => {
    sent++;
    throw Object.assign(new Error("retired route"), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  });
  const direct = await client.callTool({ name: "corptie_artifact_get", arguments: {} });
  assert.equal(direct.isError, true);
  assert.equal(sent, 0);
  const result = await client.callTool({ name: "corptie_tool_call", arguments: { tool: "corptie_artifact_get", arguments: {} } });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, "SESSION_TOOL_SCOPE_REQUIRED");
  assert.equal(sent, 1);
});

test("only checklist writes receive a host identity and a lost response stops after one dispatch", async t=>{
  const calls=[];
  const client=await linked(t,async (_,body)=>{
    calls.push(body);
    if(body.invocationId) throw Object.assign(new Error("lost receipt"),{code:"BACKEND_UNAVAILABLE"});
    return {};
  });
  const request=args=>client.callTool({name:"corptie_tool_call",
    arguments:{tool:"corptie_execution_checklist_manage",arguments:args}});
  await request({action:"get"});
  assert.ok(!Object.hasOwn(calls[0],"invocationId"));
  const change={action:"add",planId:"p",steps:[{text:"one"}]};
  const response=await request(change);
  assert.equal(JSON.parse(response.content[0].text).code,"CHECKLIST_RESPONSE_LOST");
  assert.equal(calls.length,2);
  assert.ok(calls[1].invocationId);
  await request(change);
  assert.equal(calls.length,3);
  assert.notEqual(calls[1].invocationId,calls[2].invocationId);
});

test("empty HTTP success cannot confirm a checklist write, and business denials remain explicit",async t=>{
  const responses=[{}, {error:"Invalid response"}, {effect:"applied",checklist:{planId:"p"}}];
  const client=await linked(t,async ()=>{
    if(responses.length) return responses.shift();
    throw Object.assign(new Error("missing"),{code:"CHECKLIST_ITEM_NOT_FOUND"});
  });
  const request=()=>client.callTool({name:"corptie_tool_call",arguments:{
    tool:"corptie_execution_checklist_manage",arguments:{action:"close",planId:"p"}
  }});
  for (let i=0;i<2;i++) assert.equal(JSON.parse((await request()).content[0].text).code,"CHECKLIST_RESPONSE_LOST");
  assert.equal((await request()).structuredContent.checklist.planId,"p");
  assert.equal(JSON.parse((await request()).content[0].text).code,"CHECKLIST_ITEM_NOT_FOUND");
});

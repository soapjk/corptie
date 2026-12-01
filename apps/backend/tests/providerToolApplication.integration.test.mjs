import assert from "node:assert/strict";
import test from "node:test";
import { OpenClackyManager } from "../src/adapters/openClackyManager.mjs";

const toolDefinitions = [{
  name: "corptie_tool_call",
  description: "Restricted Tool Host gateway",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
}];

test("OpenClacky gateway requires an explicit applied generation from the bridge", async () => {
  const requests = [];
  const manager = new OpenClackyManager({
    baseURL: "http://127.0.0.1:7070",
    ensureRuntime: async () => {},
    issueToolHostToken: async () => ({ token: "bound-session-token" }),
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        tool_host_receipt: { applied: true, generation: 7, receipt_id: "bridge-receipt:7" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  const confirmation = await manager.applyConfirmedToolHost("provider-session", {
    actorId: "agent:one",
    metadata: { logicalSessionId: "logical:one", providerBindingId: "binding:one" },
    providerAttachment: { kind: "corptie_call", tools: toolDefinitions }
  });
  assert.deepEqual(confirmation, { providerRevision: "7", receiptId: "bridge-receipt:7" });
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/api\/sessions\/provider-session\/corptie\/tool-host$/);
  assert.equal(JSON.parse(requests[0].init.body).token, "bound-session-token");
});

test("OpenClacky gateway fails closed when the bridge only acknowledges registration", async () => {
  const manager = new OpenClackyManager({
    issueToolHostToken: async () => "bound-session-token",
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  });
  await assert.rejects(() => manager.applyConfirmedToolHost("provider-session", {
    actorId: "agent:one",
    metadata: { logicalSessionId: "logical:one", providerBindingId: "binding:one" },
    providerAttachment: { kind: "corptie_call", tools: toolDefinitions }
  }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
  assert.equal(manager.toolHosts.has("provider-session"), false);
});

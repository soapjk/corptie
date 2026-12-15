import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createSessionToolContextResolver } from "../src/application/sessionToolScope.mjs";
import { handleSessionToolHttpRequest } from "../src/application/sessionToolHttpApi.mjs";
import { associateStartupGateway, bindStartupGateway, issueStartupGateway, revokeStartupGateway } from "../src/application/startupGatewayAttachment.mjs";

function fixture() {
  const calls = [];
  const session = { id: "session", agentId: "agent", sessionKind: "projectChat", projectId: "project" };
  const evidence = { kind: "session-binding", sessionId: "session", providerBindingId: "binding" };
  const resolve = createSessionToolContextResolver({
    store: {
      getSession: id => id === session.id ? session : null,
      getLogicalSessionByLegacySessionId: id => id === session.id ? {
        logicalSessionId: "logical", legacySessionId: session.id, activeBinding: { bindingId: "binding" }
      } : null
    },
    collaborationCore: { getAgentForSession: () => ({ agentId: "agent" }) },
    resolveToolHostBinding: () => ({ providerBindingId: "binding", state: "active", isCurrent: true })
  });
  const record = input => { resolve(input); calls.push(input); };
  const dependencies = {
    store: { getSession: (id) => id === session.id ? session : null, listSessionsByAgent: () => [session] },
    collaborationCore: { getAgentForSession: () => ({ agentId: "agent" }) },
    toolHostService: {
      execute: async (input) => { record(input); return { ok: true }; },
      catalogRevision: (input) => { record(input); return "revision"; },
      observeGeneratedMcpToolsList: async (input) => { record(input); return { tools: [] }; }
    },
    readJson: async (request) => {
      if (request.bodyError) throw request.bodyError;
      return request.body ?? {};
    },
    sendJson: (response, status, body) => response.resolve({ status, body }),
    errorStatus: (error, fallback) => Number.isInteger(error?.statusCode) ? error.statusCode : fallback
  };
  function dispatch(path, { method = "POST", headers = {}, body, bodyError } = {}) {
    let resolve;
    const result = new Promise((done) => { resolve = done; });
    const handled = handleSessionToolHttpRequest({
      ...dependencies,
      request: { method, headers: {
        "x-corptie-agent-id": " agent ", "x-corptie-session-id": " session ",
        "x-corptie-provider-binding-id": " binding ", ...headers
      }, body, bodyError },
      response: { resolve, setHeader() {} }, url: new URL(path, "http://localhost")
    });
    return { handled, result };
  }
  return { calls, session, evidence, dependencies, dispatch };
}

test("Session tool dispatch keeps trimmed credentials and metadata", async () => {
  const f = fixture();
  const response = f.dispatch("/internal/session/tool", { body: { tool: "test.tool" } });
  assert.equal(response.handled, true);
  assert.deepEqual(await response.result, { status: 200, body: { ok: true } });
  assert.deepEqual(f.calls, [{ tool: "test.tool", arguments: {}, evidence: f.evidence }]);
});

test("Session tool requests reject stale bindings and untrusted header shapes before execution", async () => {
  for (const headers of [
    { "x-corptie-provider-binding-id": "stale" },
    { "x-corptie-session-id": "missing" },
    { "x-corptie-session-id": ["session"] }
  ]) {
    for (const [path, method] of [["/internal/session/tool", "POST"], ["/internal/session/tool/catalog", "GET"]]) {
      const f = fixture();
      const result = await f.dispatch(path, { method, headers }).result;
      assert.equal(result.status, 403);
      assert.equal(result.body.code, "SESSION_TOOL_SCOPE_REQUIRED");
      assert.deepEqual(f.calls, []);
    }
  }
});

test("catalog revision and generated list preserve distinct response contracts", async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch("/internal/session/tool/catalog/revision", { method: "GET" }).result,
    { status: 200, body: { revision: "revision" } });
  assert.deepEqual(await f.dispatch("/internal/session/tool/catalog?desiredVersion=v2&observationId=probe", { method: "GET" }).result,
    { status: 200, body: { tools: [] } });
  assert.deepEqual(f.calls[1], { evidence: f.evidence, desiredVersion: "v2", observationId: "probe" });
});

test("startup pins stay server-side and a consumed ticket cannot dispatch a second call", async t => {
  const f = fixture();
  const ticket = issueStartupGateway("test-operation");
  t.after(() => revokeStartupGateway("test-operation", ticket));
  associateStartupGateway(ticket, "session");
  assert.equal(bindStartupGateway("test-operation", "session", "binding"), true);
  const generation = { desiredVersion: "internal", attempt: 2 };
  f.dependencies.toolHostService.prepareGatewayHandoff = async () => generation;
  const setup = await f.dispatch("/internal/session/tool/startup", {
    method: "GET", headers: { "x-corptie-startup-ticket": ticket }
  }).result;
  assert.deepEqual(setup.body, { route: { sessionId: "session", providerBindingId: "binding" }, observeBootstrap: true });
  const invoke = binding => f.dispatch("/internal/session/tool", {
    headers: { "x-corptie-bootstrap-call": ticket, "x-corptie-provider-binding-id": binding },
    body: { tool: "corptie_tool_call", bootstrapGeneration: { attempt: 777 } }
  }).result;
  assert.equal((await invoke("wrong")).status, 403);
  assert.equal((await invoke("binding")).status, 200);
  assert.equal((await invoke("binding")).body.code, "STARTUP_GATEWAY_EXPIRED");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].bootstrapGeneration, generation);
});

test("a retry hint is limited to an unpinned tools/list that raced a catalog change", async () => {
  const f = fixture();
  const reject = async () => { throw Object.assign(new Error("stale"), {
    code: "PROVIDER_TOOL_OBSERVATION_STALE", observationReason: "preparation_changed", statusCode: 409
  }); };
  f.dependencies.toolHostService.observeGeneratedMcpToolsList = reject;
  f.dependencies.toolHostService.execute = reject;
  const list = "/internal/session/tool/catalog?observationId=id";
  assert.deepEqual((await f.dispatch(list, { method: "GET" }).result).body.details, { retryList: true });
  assert.equal((await f.dispatch(list + "&desiredVersion=old", { method: "GET" }).result).body.details, undefined);
  assert.equal((await f.dispatch("/internal/session/tool").result).body.details, undefined);
});

test("tool body and execution failures preserve status and fallback error codes", async () => {
  const f = fixture();
  const invalid = await f.dispatch("/internal/session/tool", { bodyError: new SyntaxError("invalid JSON") }).result;
  assert.equal(invalid.status, 403);
  assert.equal(invalid.body.code, "SESSION_TOOL_FAILED");
  f.dependencies.toolHostService.execute = async () => { throw Object.assign(new Error("conflict"), { statusCode: 409, code: "CONFLICT" }); };
  assert.deepEqual(await f.dispatch("/internal/session/tool").result,
    { status: 409, body: { error: "conflict", code: "CONFLICT" } });
  f.dependencies.toolHostService.observeGeneratedMcpToolsList = async () => { throw new Error("catalog failed"); };
  assert.equal((await f.dispatch("/internal/session/tool/catalog", { method: "GET" }).result).body.code, "SESSION_TOOL_CATALOG_FAILED");
  f.dependencies.toolHostService.catalogRevision = () => { throw new Error("revision failed"); };
  assert.equal((await f.dispatch("/internal/session/tool/catalog/revision", { method: "GET" }).result).body.code, "SESSION_TOOL_CATALOG_FAILED");
});

test("Project Chat uses exact binding and checks matching Project", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/internal/project-chat/tool", { body: { projectId: "project", tool: "test.tool" } }).result).status, 200);
  assert.equal(f.calls.length, 1);
  for (const input of [
    { body: { projectId: "other" } },
    { body: { projectId: "project" }, headers: { "x-corptie-provider-binding-id": "other" } }
  ]) {
    const result = await f.dispatch("/internal/project-chat/tool", input).result;
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "SESSION_TOOL_SCOPE_REQUIRED");
  }
  assert.equal(f.calls.length, 1);
});

test("unmatched routes and methods fall through without response or execution", () => {
  const f = fixture();
  for (const [path, method] of [["/other", "POST"], ["/internal/session/tool", "GET"], ["/internal/session/tool/catalog", "DELETE"]]) {
    assert.equal(f.dispatch(path, { method }).handled, false);
  }
  assert.deepEqual(f.calls, []);
});

test("server mounts tool routes after the existing preview, readiness and maintenance guards", async () => {
  const source = await readFile(new URL("../src/application/backendHttpRouter.mjs", import.meta.url), "utf8");
  const route = source.slice(source.indexOf("function routeBackendHttpRequest(request, response, ports)"));
  const mount = route.indexOf("if (handleSessionToolHttpRequest({");
  assert.ok(mount > 0);
  for (const code of ["if (rejectDevelopmentPreviewWrite(", "if (rejectUnavailableStoreRequest("]) {
    assert.ok(route.indexOf(code) >= 0 && route.indexOf(code) < mount, code);
  }
});

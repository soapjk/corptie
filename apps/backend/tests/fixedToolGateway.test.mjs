import assert from "node:assert/strict";
import test from "node:test";
import { HostToolCatalog, TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS } from "../src/application/hostToolCatalog.mjs";
import { createHostToolCatalog } from "../src/application/hostToolCatalogComposition.mjs";
import { ToolHostMaterializationCoordinator } from "../src/application/toolHostMaterializationCoordinator.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { createSessionToolContextResolver } from "../src/application/sessionToolScope.mjs";
import { CODEX_TOOL_SCHEMA_CAPABILITIES } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { CLAUDE_TOOL_SCHEMA_CAPABILITIES } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createAntigravityProvider } from "../src/agent-provider/providers/antigravityProvider.mjs";
import { openClackyToolSchemaCapabilities } from "../src/agent-provider/providers/openClackyProvider.mjs";

const providers = {
  "codex-app-server": CODEX_TOOL_SCHEMA_CAPABILITIES,
  "claude-sdk": CLAUDE_TOOL_SCHEMA_CAPABILITIES,
  antigravity: createAntigravityProvider({ attachTools: async value => value }).descriptor.metadata.toolSchemaCapabilities,
  openclacky: openClackyToolSchemaCapabilities({ probe: { capabilities: { toolHost: true } } })
};

function fixture(providerId, capabilities, registeredCatalog = null) {
  const routes = new Map();
  let reads = 0, executions = 0;
  function activate(id, sessionKind = "worker") {
    routes.set(id, { id, sessionId: id, sessionKind, agentId: "same-role", projectId: "project",
      workerSessionId: sessionKind === "worker" ? id : null });
  }
  const store = {
    getAgentSessionBinding: id => routes.has(id) ? { logicalSessionId: id, state: "active" } : null,
    getLogicalSession: id => ({ logicalSessionId: id, legacySessionId: id, routingVersion: 1,
      activeBinding: { bindingId: id, providerId, providerMetadata: { toolDelivery: "restricted_gateway" } } }),
    getSession: id => routes.get(id)
  };
  const resolveInvocation = createSessionToolContextResolver({ store, projectToolHostBinding: ({ logicalSessionId: id }) => ({
    providerId, logicalSessionId: id, providerBindingId: id, agentId: "same-role",
    state: "active", isCurrent: true, taskSessionAuthorization: "current", routingVersion: 1, ...routes.get(id)
  }) });
  const authorized = ({ metadata }) => metadata?.sessionKind === "worker";
  const catalog = registeredCatalog ?? new HostToolCatalog([{ id: "tasks", authorizeDiscover: authorized, authorizeExecute: authorized,
    tools: [{ name: "corptie_task_status", inputSchema: { type: "object", additionalProperties: false, properties: {} } }],
    execute: ({ metadata }) => { executions++; return metadata.workerSessionId; } }]);
  const forbidden = () => { reads++; assert.fail("legacy catalog operation"); };
  const coordinator = new ToolHostMaterializationCoordinator({ catalog, store: new Proxy({}, { get: () => forbidden }),
    providerPort: {}, resolveBinding: forbidden });
  const registry = { get: () => ({ descriptor: { metadata: { toolSchemaCapabilities: capabilities } } }),
    supports: () => capabilities.restrictedGateway, invoke: async (_id, _operation, input) => input };
  const host = new ToolHostService({ catalog, registry, coordinator, resolveInvocation });
  const request = (id, tool, args) => ({ evidence: { kind: "provider-binding", providerBindingId: id },
    metadata: { workerSessionId: "forged", sessionKind: "worker" }, tool, arguments: args });
  const call = (id, args = {}) => host.execute(request(id, "corptie_tool_call", {
    tool: "corptie_task_status", arguments: args, expected_catalog_version: "obsolete" }));
  return { host, catalog, routes, activate, request, call, counts: () => ({ reads, executions }) };
}

for (const [id, capabilities] of Object.entries(providers)) {
  test(id + " rejects retired completion calls for both worker and chat sessions", async () => {
    const catalog = createHostToolCatalog({
      getProjectCodeApplicationService: () => null,
      completeWorkerSessionForSession: (actorId, args, metadata) => ({ actorId, args, workerSessionId: metadata.workerSessionId })
    });
    const f = fixture(id, capabilities, catalog);
    f.activate("worker");
    f.activate("chat", "assistantChat");
    const args = { targetWorkerSessionId: "task:worker", projectId: "project", requestId: "finish", idempotencyKey: "finish:worker" };
    const call = route => f.host.execute(f.request(route, "corptie_tool_call", {
      tool: "corptie_task_complete", arguments: args
    }));
    await assert.rejects(call("worker"), { code: "SESSION_TOOL_FORBIDDEN" });
    await assert.rejects(call("chat"), { code: "SESSION_TOOL_FORBIDDEN" });
  });

  test(id + " uses one fixed interface across 100 concurrent routes with live authorization", async () => {
    const f = fixture(id, capabilities);
    const ids = Array.from({ length: 100 }, (_, i) => "binding:" + i);
    const prepared = await Promise.all(ids.map(providerBindingId => f.host.prepareSession(id,
      { actorId: "same-role", providerBindingId })));
    for (const entry of prepared) {
      assert.equal(entry.providerAttachment.tools, TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS);
      assert.equal(entry.materialization, null);
    }
    await Promise.all(ids.map(bindingId => assert.rejects(f.call(bindingId), { code: "SESSION_TOOL_SCOPE_REQUIRED" })));
    ids.forEach(bindingId => f.activate(bindingId));
    f.catalog.register({ id: "later", tools: [{ name: "corptie_added", inputSchema: { type: "object" } }], execute: () => 1 });
    const search = f.request(ids[0], "corptie_tool_catalog_search", { intent: "corptie_added" });
    const found = await f.host.execute(search);
    assert.equal(found.domains[0].recommendedTool, "corptie_added");
    const loaded = await f.host.execute(f.request(ids[0], "corptie_tool_domain_load", {
      domain_id: "tasks", expected_catalog_version: "old" }));
    assert.equal(loaded.contract.invocation.expectedCatalogVersion, undefined);
    assert.equal(loaded.status, "available");
    assert.deepEqual(await Promise.all(ids.map(bindingId => f.call(bindingId))), ids);
    await assert.rejects(f.call(ids[0], { workerSessionId: "other" }), { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
    await assert.rejects(f.host.execute(f.request(ids[0], "corptie_task_status", {})), { code: "GATEWAY_MCP_REQUIRED" });
    f.activate(ids[0], "assistantChat");
    const hidden = await f.host.execute(f.request(ids[0], "corptie_tool_catalog_search", { intent: "corptie_task_status" }));
    assert.ok(hidden.domains.every(domain => domain.domainId !== "tasks"
      && !domain.tools.some(tool => tool.canonicalName === "corptie_task_status")));
    assert.doesNotMatch(JSON.stringify(hidden.domains), /corptie_task_status/);
    await assert.rejects(f.host.execute(f.request(ids[0], "corptie_tool_domain_load", { domain_id: "tasks" })),
      { code: "TOOL_DOMAIN_NOT_FOUND" });
    await assert.rejects(f.call(ids[0]), { code: "SESSION_TOOL_FORBIDDEN" });
    f.routes.clear();
    await Promise.all(ids.map(bindingId => assert.rejects(f.call(bindingId), { code: "SESSION_TOOL_SCOPE_REQUIRED" })));
    assert.deepEqual(f.counts(), { reads: 0, executions: 100 });
  });
}

test("known independent creation needs no evidence lookup or prior catalog search", async () => {
  const { collaborationDynamicTools } = await import("../src/collaboration/collaborationDynamicTools.mjs");
  const catalog = new HostToolCatalog([{ id: "collaboration", tools: collaborationDynamicTools,
    execute: ({ arguments: args }) => args }], { requireSession: true });
  const args = { title: "Independent", agent_id: "agent:one", idempotency_key: "create:one" };
  for (const [providerId, capabilities] of Object.entries(providers)) {
    const f = fixture(providerId, capabilities, catalog);
    f.activate("worker");
    f.host.readCurrentEvidence = () => assert.fail("should not search for evidence");
    assert.deepEqual(await f.host.execute(f.request("worker", "corptie_tool_call", {
      tool: "corptie_collaboration_tasks_create", arguments: args
    })), args);
    assert.equal(f.counts().reads, 0);
  }
});

test("production gateway filters task operations and child creation before returning contracts", async () => {
  const catalog = createHostToolCatalog({ sessionCollaborationV2Enabled: true, verificationBudgetService: {},
    getProjectCodeApplicationService: () => null, getPlatformOperationService: () => null });
  const f = fixture("codex-app-server", providers["codex-app-server"], catalog);
  const search = async (id, intent) => (await f.host.execute(f.request(id, "corptie_tool_catalog_search", { intent })))
    .domains.flatMap(domain => domain.tools.map(tool => tool.canonicalName));
  const load = async (id, domain_id) => (await f.host.execute(f.request(id, "corptie_tool_domain_load", { domain_id })))
    .contract.tools.map(tool => tool.canonicalName);
  const call = (id, tool) => f.host.execute(f.request(id, "corptie_tool_call", { tool, arguments: {} }));
  f.activate("chat", "assistantChat");
  f.activate("root");
  f.activate("child");
  f.routes.get("child").parentWorkerSessionId = "root";
  for (const [domain, tool] of [["verification", "corptie_verification"],
    ["execution-checklist", "corptie_execution_checklist_manage"], ["task-acceptance", "corptie_session_get_bound"]]) {
    assert.ok((await search("root", tool)).includes(tool));
    assert.ok((await load("child", domain)).includes(tool));
    assert.ok(!(await search("chat", tool)).includes(tool));
    await assert.rejects(load("chat", domain), { code: "TOOL_DOMAIN_NOT_FOUND" });
    await assert.rejects(call("chat", tool), { code: "SESSION_TOOL_FORBIDDEN" });
  }
  assert.deepEqual(await load("chat", "project-code"), ["corptie_project_code_read"]);
  assert.ok((await load("root", "project-code")).includes("corptie_project_code_search"));
  assert.ok((await search("root", "corptie_child_create")).includes("corptie_child_create"));
  assert.ok(!(await search("child", "corptie_child_create")).includes("corptie_child_create"));
  assert.ok((await load("child", "collaboration")).includes("corptie_collaboration_tasks_create"));
  assert.ok(!(await load("child", "collaboration")).includes("corptie_child_create"));
  assert.ok((await load("child", "collaboration")).includes("corptie_collaboration_channel_open"));
  await assert.rejects(call("child", "corptie_child_create"), { code: "SESSION_TOOL_FORBIDDEN" });
  assert.equal(f.counts().reads, 0);
});

test("revocation while searching assigned tools suppresses the stale response", async () => {
  const f = fixture("codex-app-server", providers["codex-app-server"]);
  f.activate("a");
  const pending = Promise.withResolvers(), entered = Promise.withResolvers();
  f.host.skillMcpGateway = { search() { entered.resolve(); return pending.promise; } };
  const request = f.host.execute(f.request("a", "corptie_tool_catalog_search", { intent: "search assigned" }));
  await entered.promise;
  f.routes.clear();
  pending.resolve({ domains: [] });
  await assert.rejects(request, { code: "SESSION_TOOL_SCOPE_REQUIRED" });
});

test("no OpenClacky attachment before bridge support and no assumed native replacement", async () => {
  const f = fixture("openclacky", openClackyToolSchemaCapabilities({}));
  assert.equal(f.host.usesFixedGateway("openclacky"), false);
  f.activate("unavailable");
  await assert.rejects(f.call("unavailable"), { code: "SESSION_TOOL_FORBIDDEN" });
  assert.equal(await f.host.prepareSession("openclacky", { actorId: "same-role" }), null);
  assert.equal(fixture("native", { restrictedGateway: true, bindingReplacement: true }).host.usesFixedGateway("native"), false);
});

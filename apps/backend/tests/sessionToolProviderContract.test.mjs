import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { HostToolCatalog, TOOL_RESTRICTED_GATEWAY } from "../src/application/hostToolCatalog.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { createProjectCodeHostNamespace } from "../src/project-code/projectCodeDynamicTools.mjs";
import { createWorkspaceSessionToolAuthority } from "../src/application/workspaceSessionToolAuthority.mjs";
import { workspaceDynamicTools } from "../src/runtime/workspaceDynamicTools.mjs";
import { executionChecklistDynamicTools, callExecutionChecklistTool } from "../src/application/executionChecklistDynamicTools.mjs";
import { handleSessionToolHttpRequest } from "../src/application/sessionToolHttpApi.mjs";
import { sessionToolTestAuthority } from "./helpers/sessionToolTestAuthority.mjs";
import { migrateWorkerFixture, retireWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import { createSessionToolBindingProjection } from "../src/application/sessionToolBindingProjection.mjs";
import { createSessionToolContextResolver } from "../src/application/sessionToolScope.mjs";
import { collaborationMcpEnvironment } from "../src/utils/collaborationRuntime.mjs";

async function fixture(t, providerId) {
  const dir = await mkdtemp(join(tmpdir(), "session-tool-contract-"));
  const store = new CorptieStore({ dataRoot: dir, dbPath: join(dir, "test.sqlite"), configPath: join(dir, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  const sessionId = "session:contract";
  const { agent, task } = migrateWorkerFixture(store, { sessionId, provider: providerId, turnId: "turn:contract" });
  store.createLogicalSessionRoute({ logicalSessionId: task.id, legacySessionId: sessionId,
    providerThreadId: "thread:contract", providerSessionId: "native:contract", providerId, boundCwd: "/tmp", sessionName: "Contract" });
  const logical = store.getLogicalSession(task.id);
  const bindingId = logical.activeBinding.bindingId;
  const checklist = { store: projectWorkspaceTestStore(store) };
  const workspace = createWorkspaceSessionToolAuthority({ store, collaborationCore: {}, getSessionWorkspaceOperations: () => ({
    listWorkspaces: metadata => ({ logicalSessionId: metadata.logicalSessionId, workerSessionId: metadata.workerSessionId })
  }) });
  let domainCalls = 0;
  const catalog = new HostToolCatalog([
    createProjectCodeHostNamespace({ getService: () => ({ createSnapshot: ({ logicalSessionId, signal }) => {
      domainCalls++; return { logicalSessionId, cancelled: signal?.aborted ?? false };
    } }) }),
    { id: "workspace", tools: workspaceDynamicTools, execute: workspace.callWorkspaceDynamicTool },
    { id: "execution-checklist", tools: executionChecklistDynamicTools, execute: input => callExecutionChecklistTool(checklist, input) }
  ]);
  const applied = {
    logicalSessionId: logical.logicalSessionId, providerBindingId: bindingId, resourceVersion: 3, status: "applied",
    appliedVersion: "v1", desiredVersion: "v1", exposurePlan: { exposurePlanHash: "plan", ownership: {} },
    appliedCatalogVersion: catalog.snapshot().catalogVersion, desiredCatalogVersion: catalog.snapshot().catalogVersion
  };
  const host = new ToolHostService({ registry: {}, catalog, resolveInvocation: sessionToolTestAuthority(store),
    coordinator: {
      assertCanonicalToolApplied: () => ({ record: { appliedCatalogVersion: catalog.snapshot().catalogVersion } }),
      store: { getSessionToolCatalogMaterialization: () => applied },
      observeGeneratedMcpToolsList: async () => applied
    }
  });
  const evidence = providerId === "codex-app-server"
    ? { kind: "provider-thread", providerId, threadId: "thread:contract" }
    : { kind: "provider-session", providerId, providerSessionId: "native:contract" };
  async function invoke(tool, args = {}, overrides = {}) {
    if (providerId !== "claude-sdk") return host.execute({ actorId: agent.agentId, evidence, tool, arguments: args, ...overrides });
    return new Promise((resolve, reject) => {
      handleSessionToolHttpRequest({
        request: { method: "POST", headers: {
          "x-corptie-agent-id": overrides.actorId ?? agent.agentId, "x-corptie-session-id": sessionId,
          "x-corptie-mcp-binding-proof": collaborationMcpEnvironment({ metadata: { providerBindingId: bindingId } }).CORPTIE_MCP_BINDING_PROOF,
          "x-corptie-provider-binding-id": overrides.bindingId ?? bindingId
        } }, response: {}, url: new URL("http://localhost/internal/session/tool"), toolHostService: host,
        readJson: async () => ({ tool, arguments: args, invocationId: overrides.invocationId, metadata: { logicalSessionId: "forged" } }),
        sendJson: (_, status, result) => status === 200 ? resolve(result) : reject(Object.assign(new Error(result.error), { code: result.code })),
        errorStatus: error => error.statusCode ?? 403
      });
    });
  }
  return { store, task, sessionId, logical, bindingId, agent, host, catalog, evidence, invoke, domainCalls: () => domainCalls };
}

test("fixed gateway scope reads current SQLite rows once per resolution and never touches the catalog table", async t => {
  const { store, bindingId } = await fixture(t, "codex-app-server");
  const input = { evidence: { kind: "provider-binding", providerBindingId: bindingId } };
  const projection = createSessionToolBindingProjection({ store });
  // Reproduce the previous second lookup, holding the transport and policy checks constant.
  const reload = createSessionToolContextResolver({ store,
    projectToolHostBinding: route => projection.resolveToolHostBinding(route.logicalSessionId, route.activeBinding.bindingId) });
  const reuse = sessionToolTestAuthority(store);
  assert.deepEqual(reuse(input).metadata, reload(input).metadata);
  const observer = store.db.observability;
  const record = observer.record.bind(observer);
  let counters;
  t.mock.method(observer, "record", sample => {
    if (counters) {
      if (/^\s*(SELECT|WITH)\b/i.test(sample.sql)) counters.reads++;
      if (/^\s*(INSERT|REPLACE|UPDATE|DELETE)\b/i.test(sample.sql)) counters.writes++;
      if (/session_tool_catalog_materializations/i.test(sample.sql)) counters.catalog++;
    }
    record(sample);
  });
  const measurements = [reload, reuse].map(resolve => ({ resolve, reads: 0, writes: 0, catalog: 0, ms: [] }));
  for (let i = 0; i < 100; i++) {
    for (const sample of i % 2 ? [...measurements].reverse() : measurements) {
      counters = sample;
      const start = performance.now();
      const result = sample.resolve(input);
      sample.ms.push(performance.now() - start);
      counters = null;
      assert.equal(result.metadata.providerBindingId, bindingId);
    }
  }
  for (const sample of measurements) {
    const { reads, writes, catalog, ms } = sample;
    ms.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ reuse: sample.resolve === reuse, reads, writes, catalog, p50ms: ms[49], p95ms: ms[94] }));
    assert.equal(writes, 0);
    assert.equal(catalog, 0);
  }
  assert.ok(measurements[1].reads > 0 && measurements[1].reads < measurements[0].reads);
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky", "antigravity"]) {
  test(`Provider evidence → authority → catalog → domain contract (${provider})`, async t => {
    const f = await fixture(t, provider);
    assert.notEqual(f.sessionId, f.task.id);
    assert.deepEqual(await f.invoke("corptie_project_code_snapshot"), { logicalSessionId: f.task.id, cancelled: false });
    assert.deepEqual(await f.invoke("corptie_list_workspaces"), { logicalSessionId: f.task.id, workerSessionId: f.task.id });
    const effects = [];
    f.host.assertExecutionAllowed = ({executionEffect}) => effects.push(executionEffect);
    const plan = await f.invoke("corptie_execution_checklist_manage", { action: "get" });
    assert.equal(plan.checklist.lifecycle, "not_created");
    const checklist = (args,invocationId) => f.invoke(TOOL_RESTRICTED_GATEWAY,
      {tool:"corptie_execution_checklist_manage",arguments:args},{invocationId});
    await checklist({action:"get"});
    await assert.rejects(checklist({action:"invalid"}),{code:"TOOL_ARGUMENT_SCHEMA_INVALID"});
    assert.deepEqual(effects,["read","read","write"]);
    const create = { action:"create", fixed:true };
    await assert.rejects(checklist({...create,steps:[{text:"Old"}],expectedRevision:0,operationId:"old"}),
      {code:"TOOL_ARGUMENT_SCHEMA_INVALID"});
    await assert.rejects(checklist({...create,steps:[{text:"Check",phase:"verification"}]}), {code:"TOOL_ARGUMENT_SCHEMA_INVALID"});
    const creation = {...create, steps:[{text:"目检设计稿"}]};
    const { checklist: created } = await checklist(creation,"first-dispatch");
    const duplicate = await checklist(creation,"first-dispatch");
    assert.equal(duplicate.checklist.planId,created.planId);
    assert.equal(duplicate.replayed,true);
    assert.equal(effects.at(-1),"write");
    assert.equal(Object.hasOwn(created.steps[0], "phase"), false);
    assert.equal(created.revision, undefined);
    const update = { action:"status", itemId:created.steps[0].itemId, status:"completed" };
    await assert.rejects(checklist(update), { code:"TOOL_ARGUMENT_SCHEMA_INVALID" });
    assert.equal((await checklist({...update,planId:created.planId})).checklist.completedCount, 1);
    const gateway = await f.invoke(TOOL_RESTRICTED_GATEWAY, {
      tool: "corptie_project_code_snapshot", arguments: {}
    });
    assert.equal(gateway.logicalSessionId, f.task.id);
    assert.equal(f.domainCalls(), 2);
    await assert.rejects(f.invoke("corptie_project_code_search", { query: 42 }), { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
    assert.equal((await f.invoke("corptie_project_code_snapshot", {}, { actorId: "foreign" })).logicalSessionId, f.task.id);
    assert.equal(f.domainCalls(), 3);
    retireWorkerFixture(f.store, f.sessionId);
    await assert.rejects(f.invoke("corptie_project_code_snapshot"), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    await assert.rejects(checklist({action:"get",planId:created.planId}), { code:"SESSION_TOOL_SCOPE_REQUIRED" });
    assert.equal(f.domainCalls(), 3);
  });

  for (const boundary of ["Provider observation", "Skill definitions", "catalog revision"]) {
    test(`catalog reauthorizes after asynchronous ${boundary} (${provider})`, async t => {
      const f = await fixture(t, provider);
      const revoke = () => retireWorkerFixture(f.store, f.sessionId);
      let skillCalls = 0;
      f.host.coordinator.observeGeneratedMcpToolsList = async () => {
        await Promise.resolve();
        if (boundary === "Provider observation") revoke();
        return f.host.coordinator.store.getSessionToolCatalogMaterialization();
      };
      f.host.skillMcpGateway = {
        revision: async () => {
          if (boundary === "catalog revision") revoke();
          return "skill:v1";
        },
        definitions: async () => {
          skillCalls++;
          await Promise.resolve();
          if (boundary === "Skill definitions") revoke();
          return [{ name: "skill_contract_tool" }];
        }
      };
      await assert.rejects(f.host.observeGeneratedMcpToolsList({ actorId: f.agent.agentId, evidence: f.evidence }),
        { code: "SESSION_TOOL_SCOPE_REQUIRED" });
      assert.equal(skillCalls, boundary === "Provider observation" ? 0 : 1);
    });
  }

  test(`catalog and dispatch reject retired binding and forged metadata (${provider})`, async t => {
    const f = await fixture(t, provider);
    const input = { actorId: f.agent.agentId, evidence: {
      kind: "session-binding", sessionId: f.sessionId, providerBindingId: f.bindingId
    }, metadata: { logicalSessionId: "forged", providerBindingId: f.bindingId } };
    assert.equal(typeof (await f.host.catalogRevision(input)), "string");
    f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE binding_id=?", [f.bindingId]);
    await assert.rejects(f.host.catalogRevision(input), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    await assert.rejects(f.host.appliedDefinitions(input), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    await assert.rejects(f.host.observeGeneratedMcpToolsList(input), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    await assert.rejects(f.invoke("corptie_project_code_snapshot"), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    assert.equal(f.domainCalls(), 0);
  });
}

test("common boundary preserves cancellation and reauthorizes after asynchronous policy checks", async t => {
  const f = await fixture(t, "codex-app-server");
  const controller = new AbortController();
  controller.abort(Object.assign(new Error("cancelled"), { code: "CALL_CANCELLED" }));
  await assert.rejects(f.invoke("corptie_project_code_snapshot", {}, { signal: controller.signal }), { code: "CALL_CANCELLED" });
  assert.equal(f.domainCalls(), 0);
  f.host.assertExecutionAllowed = async () => {
    f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE binding_id=?", [f.bindingId]);
  };
  await assert.rejects(f.invoke("corptie_project_code_snapshot"), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  assert.equal(f.domainCalls(), 0);
});

test("Tool Host has no unauthenticated execution fallback", async () => {
  const host = new ToolHostService({ registry: {}, catalog: new HostToolCatalog([]) });
  await assert.rejects(host.execute({ tool: "anything", metadata: { logicalSessionId: "forged", providerBindingId: "forged" } }),
    { code: "SESSION_TOOL_SCOPE_REQUIRED" });
});

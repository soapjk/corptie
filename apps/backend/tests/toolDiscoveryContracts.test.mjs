import assert from "node:assert/strict";
import test from "node:test";
import { executionChecklistDynamicTools } from "../src/application/executionChecklistDynamicTools.mjs";
import { contextReadDynamicTools } from "../src/application/contextReadDynamicTools.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { artifactDynamicTools } from "../src/application/artifactDynamicTools.mjs";
import { memoryDynamicTools } from "../src/application/memoryDynamicTools.mjs";
import { skillDynamicTools } from "../src/application/skillDynamicTools.mjs";
import { taskAcceptanceDynamicTools } from "../src/application/taskAcceptanceDynamicTools.mjs";
import { scheduledSessionTaskDynamicTools } from "../src/application/scheduledSessionTaskDynamicTools.mjs";
import { collaborationDynamicTools } from "../src/collaboration/collaborationDynamicTools.mjs";
import { projectCodeDynamicTools } from "../src/project-code/projectCodeDynamicTools.mjs";
import { workspaceDynamicTools } from "../src/runtime/workspaceDynamicTools.mjs";
import { platformDynamicTools } from "../src/application/platformDynamicTools.mjs";
import { projectChatDynamicTools } from "../src/application/projectChatDynamicTools.mjs";
import { buildCapabilityMap, parseDiscoveryIntent, rankDiscoveryCandidates } from "../src/application/toolDiscoveryContracts.mjs";

test("discovery intent distinguishes negated scheduling and bounds capability text", () => {
  assert.equal(parseDiscoveryIntent("创建独立Task并指定Agent").operation, "task-create");
  assert.equal(parseDiscoveryIntent("新建工作任务 非定时任务").operation, "task-create");
  assert.equal(parseDiscoveryIntent("明天提醒我").operation, "automation");
  assert.equal(parseDiscoveryIntent("给 @automation工具维护 发送协作消息").operation, "channel");
  const map = buildCapabilityMap(Array.from({ length: 200 }, (_, i) => ({ domainId: `domain:${i}<bad>`, aliases: ["x".repeat(200)] })));
  assert.ok(Buffer.byteLength(map) <= 3000);
  assert.doesNotMatch(map, /[<>]/);
});

test("shared ranker keeps exact canonical/alias names above misleading hints", () => {
  const candidates = [
    { name: "tool_one", domainId: "one", definition: { description: "lookup" }, toolAliases: ["old_lookup"] },
    { name: "tool_two", domainId: "two", definition: { description: "lookup" } }
  ];
  assert.equal(rankDiscoveryCandidates(candidates, { intent: "tool_one", domainHint: "two" })[0].name, "tool_one");
  assert.equal(rankDiscoveryCandidates(candidates, { intent: "old_lookup", domainHint: "two" })[0].name, "tool_one");
  assert.deepEqual(rankDiscoveryCandidates(candidates, { intent: "unrelated", domainHint: "one" }), []);
});

test("Role management discovers the existing canonical tool without adding another write entry", () => {
  const candidates = platformDynamicTools.map(definition => ({ name: definition.name, definition,
    domainId: "platform", aliases: ["role", "roles", "角色", "角色管理"], preferred: definition.name === "corptie_platform_capabilities" }));
  for (const intent of ["创建角色", "Role management", "agent management", "编辑角色技能"]) {
    assert.equal(rankDiscoveryCandidates(candidates, { intent })[0].name, "corptie_platform_agents_manage");
  }
});

const domains = {
  "execution-checklist": executionChecklistDynamicTools,
  "context-read": contextReadDynamicTools,
  artifacts: artifactDynamicTools,
  collaboration: collaborationDynamicTools,
  "task-acceptance": taskAcceptanceDynamicTools,
  "project-code": projectCodeDynamicTools,
  workspace: workspaceDynamicTools,
  memory: memoryDynamicTools,
  skills: skillDynamicTools,
  "scheduled-tasks": scheduledSessionTaskDynamicTools,
  platform: platformDynamicTools,
  "project-chat": projectChatDynamicTools
};

function catalogFixture() {
  return new HostToolCatalog(Object.entries(domains).map(([id, tools]) => ({
    id,
    tools,
    execute: ({ arguments: args }) => args
  })));
}

test("local file delivery discovers staging and shows file references for both writes", () => {
  const candidates = artifactDynamicTools.map(definition => ({ name: definition.name, definition, domainId: "artifacts" }));
  for (const intent of ["暂存文件", "大文件交付", "deliver a local file"]) {
    assert.equal(rankDiscoveryCandidates(candidates, { intent })[0].name, "corptie_artifact_stage");
  }
  const { tools } = catalogFixture().domainContract({}, "artifacts");
  for (const action of ["create", "publish_version"]) {
    const { minimalExample } = tools.find(tool => tool.canonicalName === "corptie_artifact_" + action);
    assert.equal(minimalExample.source.type, "file");
    assert.match(minimalExample.source.file_id, /^staging:/);
    assert.ok(minimalExample.idempotency_key);
  }
});

test("batch Task creation intent recommends the real batch contract", () => {
  const candidates = collaborationDynamicTools.map(definition => ({ name: definition.name, definition, domainId: "collaboration" }));
  for (const intent of ["批量创建多个子任务", "create a batch of child tasks"]) {
    assert.equal(rankDiscoveryCandidates(candidates, { intent })[0].name, "corptie_child_create");
  }
  const definition = collaborationDynamicTools.find(tool => tool.name === "corptie_child_create");
  assert.equal(definition.inputSchema.properties.items.maxItems, 100);
  assert.equal(definition.inputSchema.properties.items.minItems, 1);
});

test("all required deferred domains expose one recommended tool and self-contained machine contracts", async () => {
  const catalog = catalogFixture();
  const context = { actorId: "agent:test", metadata: { sessionKind: "worker", projectId: "work:test", sessionId: "session:test" } };
  for (const [domainId, definitions] of Object.entries(domains)) {
    const contract = catalog.domainContract(context, domainId, {
      surface: "restricted_gateway",
      catalogVersion: catalog.snapshot().catalogVersion
    });
    assert.ok(contract, domainId);
    assert.equal(contract.tools.length, definitions.length, domainId);
    assert.equal(contract.tools.filter((tool) => tool.recommended).length, 1, domainId);
    assert.equal(contract.invocation.mode, "restricted_gateway", domainId);
    for (const tool of contract.tools) {
      assert.ok(tool.inputSchema && tool.fieldDescriptions && tool.constraints, tool.canonicalName);
      assert.ok(tool.minimalExample && typeof tool.minimalExample === "object", tool.canonicalName);
      await assert.doesNotReject(() => catalog.execute({ ...context, tool: tool.canonicalName,
        arguments: tool.minimalExample }), tool.canonicalName);
    }
  }
});

test("compatibility entry and field mappings are explicit while canonical Automation entry stays recommended", () => {
  const catalog = catalogFixture();
  const contract = catalog.domainContract({}, "scheduled-tasks");
  assert.equal(contract.recommendedTool, "corptie_automations_create");
  const legacy = contract.tools.find((tool) => tool.canonicalName === "corptie_scheduled_tasks_manage");
  assert.equal(legacy.stability, "compatibility");
  assert.equal(legacy.compatibility.fieldMappings.worker_session_id, undefined);
  assert.equal(legacy.compatibility.fieldMappings.task_id, undefined);
  assert.match(legacy.compatibility.resultNormalization, /automationId/);
});

test("collaboration discovery recommends direct Channel open for an explicit Session alias", () => {
  const catalog = catalogFixture();
  const contract = catalog.domainContract({}, "collaboration");
  assert.equal(contract.recommendedTool, "corptie_collaboration_channel_open");
  assert.equal(contract.tools[0].canonicalName, "corptie_collaboration_channel_open");
  const open = contract.tools[0];
  assert.match(open.description, /without pre-discovery/);
  assert.match(open.inputSchema.properties.recipient_session_name.description, /optionally prefixed with @/);
  const agents = contract.tools.find((tool) => tool.canonicalName === "corptie_agents_discover");
  assert.match(agents.description, /Do not use this tool to resolve an @Session name/);
});

test("Automation discovery contract explains long-process wakeup without foreground polling", () => {
  const catalog = catalogFixture();
  const contract = catalog.domainContract({}, "scheduled-tasks");
  const create = contract.tools.find((tool) => tool.canonicalName === "corptie_automations_create");
  assert.match(create.description, /background/);
  assert.match(create.description, /processExit or condition/);
  assert.match(create.description, /never starts or restarts/);
  assert.match(create.description, /Pass message only/);
  assert.deepEqual(create.inputSchema.properties.actions.items.oneOf
    .map((item) => item.properties.type.const), ["activateSession", "localNotification"]);
  assert.match(create.inputSchema.properties.process.properties.expected_start_time.description, /PID reuse/);
  assert.match(create.description, /repeats indefinitely/);
  assert.match(create.inputSchema.properties.expires_after_seconds.description, /Optional/);
});

test("Automation creation examples can be submitted without an expiration", async () => {
  const catalog = catalogFixture();
  const contract = catalog.domainContract({}, "scheduled-tasks");
  for (const name of ["corptie_automations_create", "corptie_scheduled_tasks_manage"]) {
    const { minimalExample } = contract.tools.find(tool => tool.canonicalName === name);
    assert.equal(Object.hasOwn(minimalExample, "expires_at"), false);
    assert.equal(Object.hasOwn(minimalExample, "expires_after_seconds"), false);
    await catalog.execute({ tool: name, arguments: minimalExample });
  }
});

test("discovery contracts distinguish read-only context from mutating operations", () => {
  const catalog = catalogFixture();
  assert.equal(catalog.domainContract({}, "project-chat").tools
    .find((tool) => tool.canonicalName === "corptie_project_context").sideEffect, false);
  assert.equal(catalog.domainContract({}, "workspace").tools
    .find((tool) => tool.canonicalName === "corptie_create_worktree").sideEffect, true);
  assert.equal(catalog.domainContract({}, "task-acceptance").recommendedTool, "corptie_session_get_bound");
  assert.equal(catalog.domainContract({}, "task-acceptance").tools
    .find((tool) => tool.canonicalName === "corptie_session_get_bound").sideEffect, false);
});

test("schema validation aggregates missing, enum, range, combination, and unknown-field issues", async () => {
  const catalog = catalogFixture();
  await assert.rejects(() => catalog.execute({
    tool: "corptie_automations_create",
    arguments: {
      name: "",
      schedule_type: "unsupported",
      expires_at: "2099-01-01T00:00:00.000Z",
      expires_after_seconds: 0,
      unexpected: true
    }
  }), (error) => {
    assert.equal(error.code, "TOOL_ARGUMENT_SCHEMA_INVALID");
    const keywords = new Set(error.issues.map((issue) => issue.keyword));
    const paths = new Set(error.issues.map((issue) => issue.path));
    assert.ok(keywords.has("minLength"));
    assert.ok(keywords.has("enum"));
    assert.ok(keywords.has("minimum"));
    assert.ok(keywords.has("not"));
    assert.ok(keywords.has("additionalProperties"));
    assert.ok(paths.has("$.name"));
    assert.ok(paths.has("$.schedule_type"));
    assert.ok(paths.has("$.expires_after_seconds"));
    assert.ok(paths.has("$.unexpected"));
    return true;
  });
});

test("checklist discovery starts with a read and outdated argument shapes fail before execution",async () => {
  const catalog = catalogFixture();
  const [tool] = catalog.domainContract({},"execution-checklist").tools;
  assert.deepEqual(tool.minimalExample,{action:"get"});
  assert.doesNotMatch(JSON.stringify(tool),/expectedRevision|operationId/);
  const call = args => catalog.execute({tool:tool.canonicalName,arguments:args});
  for (const args of [{action:"add",planId:"p",text:"bad"}, {action:"get",expectedRevision:12},
    {action:"move",itemId:"a",planId:"p",position:2,operationId:"model"}, {action:"create",steps:[{text:"x"}],planId:"p"}])
    await assert.rejects(call(args),{code:"TOOL_ARGUMENT_SCHEMA_INVALID",message:/Refresh execution-checklist/});
  const action = {action:"status",planId:"p",itemId:"i",status:"completed",requiresUser:false};
  assert.deepEqual(await call(action),action);
  await assert.rejects(catalog.execute({tool:"corptie_automations_get",arguments:{task_id:"wrong"}}),
    {code:"TOOL_ARGUMENT_SCHEMA_INVALID",message:/automation_id/});
  const channel = catalog.domainContract({},"collaboration").tools.find(tool=>tool.canonicalName==="corptie_collaboration_channel_get");
  assert.ok(channel);
  await catalog.execute({tool:channel.canonicalName,arguments:channel.minimalExample});
});

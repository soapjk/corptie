import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createHostToolCatalog as composeCatalog } from "../src/application/hostToolCatalogComposition.mjs";
import { searchableDomainText } from "../src/application/toolDiscoveryContracts.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { McpRegistryService } from "../src/application/mcpRegistryService.mjs";
import { SkillRegistryService } from "../src/application/skillRegistryService.mjs";
import { ToolHostMaterializationCoordinator } from "../src/application/toolHostMaterializationCoordinator.mjs";

const scope = { actorId: "agent:test", metadata: { sessionId: "session:test" } };
const createHostToolCatalog = (options) => composeCatalog({ getProjectCodeApplicationService: () => null,
  ...options });
test("registration domain is discoverable for MCP and Skill and shared across Providers", async () => {
  const catalog = createHostToolCatalog({});
  assert.match(searchableDomainText("integration-registry"), /mcp/i);
  assert.match(searchableDomainText("integration-registry"), /skill/i);
  const binding = { logicalSessionId: "logical:test", providerBindingId: "binding:test",
    sessionId: "session:test", agentId: "agent:test", sessionKind: "chat", state: "active" };
  const coordinator = new ToolHostMaterializationCoordinator({ catalog,
    store: { getSessionToolCatalogMaterialization: async () => null },
    providerPort: { probeToolSchemaCapabilities: async () => ({ restrictedGateway: true, capabilityRevision: "gateway:1" }) },
    resolveBinding: async () => binding });
  for (const domainHint of ["mcp", "skill registration"]) {
    const found = await coordinator.search({ ...binding, domainHint,
      intent: "Register a local MCP server HTTP endpoint or install a Skill in Corptie" });
    assert.ok(found.domains.some((domain) => domain.domainId === "integration-registry"));
  }
  for (const providerId of ["codex-app-server", "claude-code", "openclacky"]) {
    const contract = catalog.domainContract({ ...scope, providerId }, "integration-registry");
    assert.deepEqual(contract.tools.map((tool) => tool.canonicalName).sort(), [
      "corptie_integration_list", "corptie_mcp_register", "corptie_skill_discover",
      "corptie_skill_duplicates_list", "corptie_skill_install_operation_get", "corptie_skill_install_operation_recover", "corptie_skill_install_preview", "corptie_skill_register", "corptie_skill_update"
    ]);
    for (const tool of contract.tools.filter(t => ["corptie_mcp_register", "corptie_skill_register", "corptie_integration_list"].includes(t.canonicalName))) {
      assert.match(tool.description, /Role assignment is not a prerequisite/);
      assert.match(tool.description, /current Session capabilities/);
      assert.doesNotMatch(tool.description, /assign.*any Agent|assign a resource to an Agent/);
    }
    for (const entry of catalog.entries(scope, { domains: ["integration-registry"] })) {
      assert.deepEqual([...entry.eligibleSurfaces].sort(), ["generated_authenticated_mcp", "native_dynamic", "restricted_gateway"]);
    }
  }
  for (const partial of [{}, { actorId: scope.actorId }, { metadata: scope.metadata }]) {
    await assert.rejects(catalog.execute({ ...partial, tool: "corptie_integration_list" }), { code: "SESSION_TOOL_FORBIDDEN" });
  }
});

test("model registration uses real MCP and Skill installers, persists results and emits existing events", async () => {
  const root = await mkdtemp(join(tmpdir(), "corptie-registration-tools-"));
  const store = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json") });
  try {
    await store.initialize();
    const source = join(root, "skill-source");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: test-registration\ndescription: Test registration workflow\n---\nTest instructions\n");
    const events = [];
    const catalog = createHostToolCatalog({
      mcpRegistryService: new McpRegistryService({ store: projectWorkspaceTestStore(store), dataLocation: store }),
      skillRegistryService: new SkillRegistryService({ store: projectWorkspaceTestStore(store), skillsDirs: { test: join(root, "runtime") }, cacheRoot: join(root, "cache") }),
      onIntegrationChanged: (type, payload) => events.push({ type, payload })
    });
    const call = (tool, args) => catalog.execute({ ...scope, tool, arguments: args });
    const input = { name: "test-stdio", transport: "stdio", command: process.execPath,
      cwd: root, args: [fileURLToPath(new URL("./fixtures/standaloneMcpServer.mjs", import.meta.url))], installRequestId: randomUUID() };
    const installed = await call("corptie_mcp_register", input);
    assert.equal(installed.assigned, undefined);
    assert.equal(installed.sessionActivation, "unchanged");
    assert.match(installed.usageGuidance, /Inspect the current Session/);
    assert.ok(installed.server.toolCount > 0);
    assert.equal((await call("corptie_mcp_register", input)).server.serverId, installed.server.serverId);
    await call("corptie_skill_discover", { sourceType: "local", source });
    const skill = await call("corptie_skill_register", { sourceType: "local", source });
    assert.equal(skill.assigned, undefined);
    assert.equal(skill.sessionActivation, "unchanged");
    const listed = await call("corptie_integration_list", {});
    assert.equal(listed.servers[0].serverId, installed.server.serverId);
    assert.equal(listed.skills[0].skillId, skill.skill.skillId);
    assert.deepEqual(events.map((event) => event.type), ["McpServerChanged", "SkillChanged"]);
    const preview = await call("corptie_skill_install_preview", { sourceType: "local", source });
    assert.equal(preview.status, "already_registered");
    assert.deepEqual(preview.existingSkillIds, [skill.skill.skillId]);
    await assert.rejects(call("corptie_skill_register", { sourceType: "local", source }), { code: "SKILL_ALREADY_REGISTERED" });
    assert.equal(events.length, 2);
    assert.deepEqual((await call("corptie_skill_duplicates_list", {})).groups, []);
    const updated = await call("corptie_skill_update", { skillId: skill.skill.skillId, name: "Renamed" });
    assert.equal(updated.skill.skillId, skill.skill.skillId);
    assert.equal(updated.skill.name, "Renamed");
    const pending = await call("corptie_mcp_register", { name: "LLMay", transport: "http",
      url: "https://example.test/mcp", authentication: "bearer", installRequestId: randomUUID() });
    assert.equal(pending.installationStatus, "authentication_required");
    assert.equal(pending.server.toolCount, 0);
    const saved = await call("corptie_integration_list", {});
    assert.ok(saved.skills.some(s => s.skillId === skill.skill.skillId));
    assert.ok(saved.servers.some(s => s.serverId === pending.server.serverId));
    assert.ok(events.some(event => event.payload.action === "updated"));
    await assert.rejects(call("corptie_mcp_register", { ...input, headers: { Authorization: "secret" } }));
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Streamable HTTP spelling is normalized before registration", async () => {
  let received;
  const catalog = createHostToolCatalog({ mcpRegistryService: {
    register: async (input) => { received = input; return { serverId: "mcp:test" }; }
  } });
  await catalog.execute({ ...scope, tool: "corptie_mcp_register", arguments: {
    name: "tradude", transport: "streamable-http", url: "http://127.0.0.1:8878/mcp"
  } });
  assert.equal(received.transport, "http");
});


test("async Skill receipts do not imply installation completion, missing Role assignment or disabled Session", async () => {
  let submissions = 0;
  const catalog = createHostToolCatalog({ skillRegistryService: {
    submitInstallation: async () => { submissions++; return { operationId: "operation:test", status: "queued" }; }
  } });
  const result = await catalog.execute({ ...scope, tool: "corptie_skill_register", arguments: {
    sourceType: "git", source: "https://example.com/skill.git", async: true, requestId: "request:test"
  } });
  assert.equal(submissions, 1);
  assert.equal(result.operation.status, "queued");
  assert.equal(result.skill, undefined);
  assert.equal(result.assigned, undefined);
  assert.equal(result.enabled, undefined);
  assert.equal(result.sessionActivation, "unchanged");
  assert.match(result.usageGuidance, /does not indicate whether activation is needed/);
});

test("authentication-required registration returns a native-form next action without pretending tools are callable", async () => {
  const catalog = createHostToolCatalog({ mcpRegistryService: {
    register: async () => ({ serverId: 'mcp:pending', url: 'https://example.test/mcp',
      enabled: false, toolCount: 0, lastCheckStatus: 'authentication_required' })
  } });
  const result = await catalog.execute({ ...scope, tool: 'corptie_mcp_register', arguments: {
    name: 'auth', transport: 'http', url: 'https://example.test/mcp'
  } });
  assert.equal(result.installationStatus, 'authentication_required');
  assert.equal(result.sessionActivation, 'unchanged');
  assert.equal(result.assigned, undefined);
  assert.match(result.nextAction, /MCP 管理 → 对应服务 → 填写凭证/);
  assert.match(result.nextAction, /不要在聊天中索取 Key/);
});

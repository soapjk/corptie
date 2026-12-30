import { DesktopSettings } from "../src/application/desktopSettings.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SessionAbilityPreferences } from "../src/application/sessionAbilityPreferences.mjs";
import { SkillRegistryService } from "../src/application/skillRegistryService.mjs";
import { callSkillDynamicTool } from "../src/application/skillDynamicTools.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-skill-registry-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  const source = join(directory, "source");
  const runtime = join(directory, "runtime-skills");
  const runtimeSecond = join(directory, "runtime-skills-second");
  const cacheRoot = join(directory, "skill-cache");
  await mkdir(join(source, "skills", "alpha"), { recursive: true });
  await mkdir(join(source, "skills", "investrace"), { recursive: true });
  await writeFile(join(source, "skills", "alpha", "SKILL.md"), [
    "---", "name: alpha", "description: Alpha workflow", "---", "Alpha instructions"
  ].join("\n"));
  await writeFile(join(source, "skills", "investrace", "SKILL.md"), [
    "---", "name: investrace", "description: Record investment decisions", "---", "Investrace instructions"
  ].join("\n"));
  const service = new SkillRegistryService({
    store: projectWorkspaceTestStore(store),
    skillsDirs: { test: runtime, second: runtimeSecond },
    cacheRoot
  });
  return { directory, source, runtime, runtimeSecond, cacheRoot, store, service };
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("asynchronous installation returns a durable receipt before work and converges once", async () => {
  const value = await fixture();
  try {
    let completed;
    const finished = new Promise((resolve) => { completed = resolve; });
    const input = { sourceType: "local", source: join(value.source, "skills", "alpha"), assist: false, requestId: "async-request" };
    const accepted = await value.service.submitInstallation(input, { onCompleted: completed });
    assert.equal(accepted.status, "accepted");
    assert.equal(await value.service.get(accepted.skillId), null);
    const replay = await value.service.submitInstallation(input);
    assert.equal(replay.operationId, accepted.operationId);
    assert.equal(replay.replay, true);
    const skill = await finished;
    assert.equal((await value.service.installationOperation(accepted.operationId)).status, "succeeded");
    assert.equal((await value.service.list()).length, 1);
    assert.equal(skill.installationMode, "managed");
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("startup reconciliation terminates interrupted work without replaying activation", async () => {
  const value = await fixture();
  try {
    const accepted = value.store.createInstallOperation("queued", {});
    const activating = value.store.createInstallOperation("activating", {});
    value.store.advanceInstallOperation(activating.operationId, "preparing");
    value.store.advanceInstallOperation(activating.operationId, "prepared");
    value.store.advanceInstallOperation(activating.operationId, "activating");
    await value.service.reconcileInterruptedInstallations();
    assert.equal((await value.service.installationOperation(accepted.operationId)).status, "failed");
    assert.equal((await value.service.installationOperation(activating.operationId)).status, "repair_required");
    assert.equal((await value.service.installationOperation(activating.operationId)).errorCode, "SKILL_INSTALL_INTERRUPTED");
    assert.deepEqual(await value.service.reconcileInterruptedInstallations(), []);
    assert.equal((await value.service.list()).length, 0);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("explicit recovery restores committed snapshots and preserves identity after source removal", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    const skill = await value.service.register({ source, assist: false });
    const agent = value.store.createAgent({ name: "Recovery" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    await rm(source, { recursive: true });
    const operation = value.store.createInstallOperation("crashed-update", { action: "update" });
    value.store.advanceInstallOperation(operation.operationId, "preparing", { skillId: skill.skillId });
    value.store.advanceInstallOperation(operation.operationId, "prepared", { snapshot: { packageRevision: "uncommitted-version" } });
    value.store.advanceInstallOperation(operation.operationId, "activating");
    await writeFile(join(value.runtime, skill.skillId, "SKILL.md"), "uncommitted content");
    await rm(join(value.runtimeSecond, skill.skillId), { recursive: true });
    await value.service.reconcileInterruptedInstallations();
    const recovered = await value.service.recoverInstallation(operation.operationId);
    assert.equal(recovered.status, "failed");
    assert.equal(recovered.errorCode, "SKILL_INSTALL_ROLLED_BACK");
    for (const runtime of [value.runtime, value.runtimeSecond]) {
      assert.match(await readFile(join(runtime, skill.skillId, "SKILL.md"), "utf8"), /Alpha instructions/);
    }
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [skill.skillId]);
    assert.equal((await value.service.get(skill.skillId)).packageRevision, skill.packageRevision);
    assert.deepEqual(await value.service.recoverInstallation(operation.operationId), recovered);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("explicit legacy migration preserves assignments and complete resources after temporary source deletion", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    await mkdir(join(source, "scripts"));
    await writeFile(join(source, "scripts", "helper.mjs"), "export const value = 42;");
    const legacy = value.store.createRegistrySkill({ name: "alpha", sourceType: "local", source });
    const agent = value.store.createAgent({ name: "Migration" });
    value.store.setAgentRegistrySkills(agent.agentId, [legacy.skillId]);
    assert.equal(legacy.installationMode, "legacy-reference");
    const migrated = await value.service.update(legacy.skillId, { assist: false, requestId: "explicit-migration" });
    assert.equal(migrated.installationMode, "managed");
    assert.equal(migrated.skillId, legacy.skillId);
    assert.equal(migrated.source, legacy.source);
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [legacy.skillId]);
    await rm(source, { recursive: true });
    await value.service.unmaterialize(migrated);
    await value.service.rematerialize(migrated.skillId);
    for (const runtime of [value.runtime, value.runtimeSecond]) {
      assert.equal(await readFile(join(runtime, legacy.skillId, "scripts", "helper.mjs"), "utf8"), "export const value = 42;");
    }
    assert.match((await value.service.loadForAgent(agent.agentId, legacy.skillId)).content, /Alpha instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("URL origin is preserved and credentials rejected before journaling", async () => {
  const value = await fixture();
  try {
    await assert.rejects(value.service.register({ sourceType: "url", source: "https://example.com/skill.zip?token=secret", requestId: "secret-url" }), { code: "SKILL_URL_INVALID" });
    assert.deepEqual(value.store.listPendingInstallOperations(), []);
    // Isolate public download from registration; the archive safety suite tests extraction.
    value.service.packageStorage.acquireSource = async () => {
      const root = join(value.directory, "download", "extracted");
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "SKILL.md"), "---\nname: remote\ndescription: Remote skill\n---\nRemote instructions");
      return { root, cleanupRoot: join(value.directory, "download") };
    };
    const skill = await value.service.register({ sourceType: "url", source: "https://example.com/skill.zip", assist: false });
    assert.equal(skill.sourceType, "url");
    assert.equal(skill.source, "https://example.com/skill.zip");
    assert.equal(skill.cachePath, null);
    assert.equal(await pathExists(join(value.directory, "download")), false);
    await value.service.rematerialize(skill.skillId);
    assert.match(await readFile(join(value.runtime, skill.skillId, "SKILL.md"), "utf8"), /Remote instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("same-source registration is serialized and aliases cannot create duplicate IDs", async () => {
  const value = await fixture();
  try {
    const input = { sourceType: "local", source: value.source, sourceSubpath: "skills/alpha", assist: false };
    assert.equal((await value.service.previewInstall(input)).status, "new_install");
    assert.equal((await value.service.list()).length, 0);
    const second = new SkillRegistryService({ store: projectWorkspaceTestStore(value.store), skillsDirs: { test: value.runtime }, cacheRoot: value.cacheRoot });
    const results = await Promise.allSettled([value.service.register(input), second.register(input)]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.find((result) => result.status === "rejected").reason.code, "SKILL_ALREADY_REGISTERED");
    assert.equal((await value.service.list()).length, 1);
    const alias = join(value.directory, "alias");
    await symlink(join(value.source, "skills", "alpha"), alias);
    await assert.rejects(value.service.register({ source: alias, assist: false }), { code: "SKILL_ALREADY_REGISTERED" });
    const first = (await value.service.list())[0];
    assert.equal((await value.service.previewInstall(input)).versionComparison, "unknown");
    const other = await value.service.register({ ...input, sourceSubpath: "skills/investrace", name: first.name });
    assert.notEqual(other.skillId, first.skillId);
    await assert.rejects(value.service.update(other.skillId, { sourceSubpath: "skills/alpha", assist: false }), { code: "SKILL_ALREADY_REGISTERED" });
    assert.equal((await value.service.get(other.skillId)).sourceSubpath, "skills/investrace");
    const updated = await value.service.update(first.skillId, { name: "renamed", assist: false });
    assert.equal(updated.skillId, first.skillId);
    assert.equal((await value.service.list()).length, 2);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("legacy duplicate groups are reported and preserved without picking a survivor", async () => {
  const value = await fixture();
  try {
    const input = { sourceType: "local", source: value.source, sourceSubpath: "skills/alpha", assist: false };
    const first = await value.service.register(input);
    const second = value.store.createRegistrySkill({ ...first, id: undefined });
    assert.notEqual(first.skillId, second.skillId);
    const preview = await value.service.previewInstall(input);
    assert.equal(preview.status, "duplicate_group");
    assert.deepEqual(new Set(preview.existingSkillIds), new Set([first.skillId, second.skillId]));
    const report = await value.service.duplicates();
    assert.equal(report.groups.length, 1);
    assert.equal(report.automaticMerge, false);
    await assert.rejects(value.service.register(input), { code: "SKILL_DUPLICATE_GROUP" });
    assert.equal((await value.service.list()).length, 2);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("managed installation survives source removal, store reopen and idempotent request replay", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    const input = { sourceType: "local", source, assist: false, requestId: "durable-install-test" };
    const installed = await value.service.register(input);
    assert.equal(installed.installationMode, "managed");
    assert.match(installed.packageHash, /^[a-f0-9]{64}$/);
    const agent = value.store.createAgent({ name: "Managed" });
    value.store.setAgentRegistrySkills(agent.agentId, [installed.skillId]);
    await rm(source, { recursive: true });
    await value.store.close();
    value.store = new CorptieStore({ dbPath: join(value.directory, "corptie.sqlite"), configPath: join(value.directory, "config.json") });
    await value.store.initialize();
    const service = new SkillRegistryService({ store: projectWorkspaceTestStore(value.store), skillsDirs: { test: value.runtime }, cacheRoot: value.cacheRoot });
    const replay = await service.register(input);
    assert.equal(replay.skillId, installed.skillId);
    assert.equal(replay.idempotentReplay, true);
    assert.equal((await service.installationOperation(installed.operationId)).status, "succeeded");
    await assert.rejects(service.register({ ...input, name: "different" }), { code: "IDEMPOTENCY_CONFLICT" });
    await rm(join(value.runtime, installed.skillId), { recursive: true });
    await service.rematerialize(installed.skillId);
    assert.match((await service.loadForAgent(agent.agentId, installed.skillId)).content, /Alpha instructions/);
    assert.match(await readFile(join(value.runtime, installed.skillId, "SKILL.md"), "utf8"), /Alpha instructions/);
    await writeFile(join(installed.managedPackagePath, "SKILL.md"), "tampered");
    await assert.rejects(service.rematerialize(installed.skillId), { code: "MANAGED_PACKAGE_CHANGED" });
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("interrupted durable operation is not blindly replayed after restart", async () => {
  const value = await fixture();
  try {
    const input = { sourceType: "local", source: value.source, sourceSubpath: "skills/alpha", assist: false, requestId: "interrupted" };
    const operation = value.store.createInstallOperation(input.requestId, {
      action: "register", skillId: null, name: null, description: null,
      sourceType: "local", source: value.source, sourceSubpath: "skills/alpha", assist: false, refreshSource: true
    });
    value.store.advanceInstallOperation(operation.operationId, "preparing");
    await assert.rejects(value.service.register(input), (error) => error.code === "INSTALL_OPERATION_INCOMPLETE"
      && error.operation.operationId === operation.operationId);
    assert.equal((await value.service.list()).length, 0);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("failed managed update restores previous runtime copies without changing registry or assignments", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    const first = await value.service.register({ sourceType: "local", source, assist: false });
    const agent = value.store.createAgent({ name: "Recovery" });
    value.store.setAgentRegistrySkills(agent.agentId, [first.skillId]);
    await writeFile(join(source, "SKILL.md"), "---\nname: alpha\n---\nNew instructions");
    const materialize = value.service.materialize.bind(value.service);
    let failNext = true;
    value.service.materialize = async (skill) => {
      const result = await materialize(skill);
      if (failNext) { failNext = false; throw Object.assign(new Error("injected failure"), { code: "INJECTED" }); }
      return result;
    };
    await assert.rejects(value.service.update(first.skillId, { assist: false }), (error) => error.code === "INJECTED"
      && error.operation.status === "repair_required");
    assert.equal((await value.service.get(first.skillId)).packageRevision, first.packageRevision);
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [first.skillId]);
    for (const root of [value.runtime, value.runtimeSecond]) {
      assert.match(await readFile(join(root, first.skillId, "SKILL.md"), "utf8"), /Alpha instructions/);
    }
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("explicit Git update checks out fresh content while preserving ID and assignments", async () => {
  const value = await fixture();
  try {
    let version = "one";
    let clones = 0;
    const service = new SkillRegistryService({ store: projectWorkspaceTestStore(value.store), cacheRoot: value.cacheRoot,
      skillsDirs: { test: value.runtime }, exec: async (command, args) => {
        assert.equal(command, "git");
        const target = args.at(-1);
        clones++;
        await mkdir(target, { recursive: true });
        await writeFile(join(target, "SKILL.md"), `---\nname: sample\n---\n${version}`);
      } });
    const first = await service.register({ sourceType: "git", source: "https://github.com/example/sample.git", assist: false });
    const agent = value.store.createAgent({ name: "Test" });
    value.store.setAgentRegistrySkills(agent.agentId, [first.skillId]);
    version = "two";
    const updated = await service.update(first.skillId, { assist: false });
    assert.equal(clones, 2);
    assert.equal(updated.skillId, first.skillId);
    assert.notEqual(updated.cachePath, first.cachePath);
    assert.match(await readFile(join(value.runtime, first.skillId, "SKILL.md"), "utf8"), /two/);
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [first.skillId]);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("multi-Skill source requires an explicit candidate and materializes the selected Skill", async () => {
  const value = await fixture();
  try {
    const discovery = await value.service.discover({ sourceType: "local", source: value.source });
    assert.deepEqual(discovery.candidates.map((item) => item.manifestName), ["alpha", "investrace"]);

    await assert.rejects(
      value.service.register({ sourceType: "local", source: value.source }),
      (error) => error.code === "AMBIGUOUS_SKILL_SOURCE" && error.candidates.length === 2
    );

    const skill = await value.service.register({
      sourceType: "local",
      source: value.source,
      sourceSubpath: "skills/investrace"
    });
    assert.equal(skill.manifestName, "investrace");
    assert.equal(skill.sourceSubpath, "skills/investrace");
    const installed = await readFile(join(value.runtime, skill.skillId, "SKILL.md"), "utf8");
    assert.match(installed, /Investrace instructions/);
    assert.doesNotMatch(installed, /Alpha instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("project discovery scans every source subdirectory without pruning nested Skills", async () => {
  const value = await fixture();
  try {
    const project = join(value.directory, "deep-project");
    const deepSkill = join(project, "packages", "one", "src", "features", "workflows", "skills", "deep");
    const nestedSkill = join(project, "nested", "child");
    const ignoredSkill = join(project, "node_modules", "third-party");
    const runtimeArtifactSkill = join(project, ".corptie", "runtime", "artifacts", "old-skill");
    await mkdir(deepSkill, { recursive: true });
    await mkdir(nestedSkill, { recursive: true });
    await mkdir(ignoredSkill, { recursive: true });
    await mkdir(runtimeArtifactSkill, { recursive: true });
    await writeFile(join(project, "SKILL.md"), "---\nname: project-root\n---\nRoot.\n");
    await writeFile(join(deepSkill, "SKILL.md"), "---\nname: deep-project-skill\n---\nDeep.\n");
    await writeFile(join(nestedSkill, "SKILL.md"), "---\nname: nested-child\n---\nNested.\n");
    await writeFile(join(ignoredSkill, "SKILL.md"), "---\nname: dependency-skill\n---\nIgnore.\n");
    await writeFile(join(runtimeArtifactSkill, "SKILL.md"), "---\nname: runtime-artifact\n---\nIgnore.\n");

    const discovery = await value.service.discover({ sourceType: "local", source: project });
    assert.deepEqual(discovery.candidates.map((candidate) => candidate.manifestName), [
      "project-root",
      "nested-child",
      "deep-project-skill"
    ]);
    assert.equal(discovery.candidates.some((candidate) => candidate.manifestName === "dependency-skill"), false);
    assert.equal(discovery.candidates.some((candidate) => candidate.manifestName === "runtime-artifact"), false);
    assert.equal(
      discovery.candidates.find((candidate) => candidate.manifestName === "deep-project-skill")?.relativePath,
      "packages/one/src/features/workflows/skills/deep"
    );
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("plain Skill with only SKILL.md remains installable and loadable", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({
      sourceType: "local",
      source: join(value.source, "skills", "alpha")
    });
    assert.equal(skill.manifestName, "alpha");
    const installed = await readFile(join(value.runtime, skill.skillId, "SKILL.md"), "utf8");
    assert.match(installed, /Alpha instructions/);

    const agent = value.store.createAgent({ name: "Plain", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    assert.deepEqual(await value.service.mcpServersForAgent(agent.agentId, "test"), {});
    assert.match((await value.service.loadForAgent(agent.agentId, skill.skillId)).content, /Alpha instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill update keeps identity and assignments while replacing validated runtime content", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    const skill = await value.service.register({ sourceType: "local", source });
    const agent = value.store.createAgent({ name: "Updater", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);

    await writeFile(join(source, "SKILL.md"), [
      "---", "name: alpha", "description: Updated workflow", "---", "Updated instructions"
    ].join("\n"));
    const updated = await value.service.update(skill.skillId, {});

    assert.equal(updated.skillId, skill.skillId);
    assert.notEqual(updated.contentHash, skill.contentHash);
    assert.deepEqual(value.store.listRegistrySkillsForAgent(agent.agentId).map((item) => item.skillId), [skill.skillId]);
    assert.match(await readFile(join(value.runtime, skill.skillId, "SKILL.md"), "utf8"), /Updated instructions/);
    assert.match((await value.service.loadForAgent(agent.agentId, skill.skillId)).content, /Updated instructions/);

    await assert.rejects(
      value.service.update(skill.skillId, { sourceSubpath: "missing" }),
      (error) => error.code === "INVALID_SKILL_SUBPATH"
    );
    assert.equal((await value.service.get(skill.skillId)).contentHash, updated.contentHash);
    assert.match(await readFile(join(value.runtime, skill.skillId, "SKILL.md"), "utf8"), /Updated instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("compound Skill discovers, copies, and resolves MCP descriptor resources", async () => {
  const value = await fixture();
  try {
    const compound = join(value.directory, "compound");
    await mkdir(join(compound, "resources"), { recursive: true });
    await writeFile(join(compound, "SKILL.md"), [
      "---", "name: compound", "description: Compound workflow", "---", "Use the bundled MCP server."
    ].join("\n"));
    const mcpModule = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
    const stdioModule = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    await writeFile(join(compound, "server.mjs"), [
      `import { McpServer } from ${JSON.stringify(mcpModule)};`,
      `import { StdioServerTransport } from ${JSON.stringify(stdioModule)};`,
      "const server = new McpServer({ name: 'compound-fixture', version: '1.0.0' });",
      "server.registerTool('compound_ping', { description: 'Verify the installed Skill MCP server.', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'compound-pong' }] }));",
      "await server.connect(new StdioServerTransport());",
      ""
    ].join("\n"));
    await writeFile(join(compound, "resources", "schema.json"), "{\"type\":\"object\"}\n");
    await writeFile(join(compound, ".mcp.json"), `${JSON.stringify({
      mcpServers: {
        compound_tools: {
          type: "stdio",
          command: "node",
          args: ["${SKILL_ROOT}/server.mjs", "--schema", "./resources/schema.json"],
          env: { COMPOUND_ROOT: "${SKILL_ROOT}" }
        }
      },
      resources: ["resources/schema.json"]
    }, null, 2)}\n`);

    const discovery = await value.service.discover({ sourceType: "local", source: compound });
    assert.equal(discovery.candidates[0].composition.kind, "mcp");
    assert.deepEqual(discovery.candidates[0].composition.mcp.serverNames, ["compound_tools"]);
    assert.deepEqual(discovery.candidates[0].composition.mcp.resources, ["resources/schema.json", "server.mjs"]);

    const skill = await value.service.register({ sourceType: "local", source: compound });
    const installedRoot = join(value.runtime, skill.skillId);
    assert.match(await readFile(join(installedRoot, "SKILL.md"), "utf8"), /bundled MCP server/);
    assert.match(await readFile(join(installedRoot, ".mcp.json"), "utf8"), /compound_tools/);
    assert.match(await readFile(join(installedRoot, "server.mjs"), "utf8"), /compound_ping/);
    assert.match(await readFile(join(installedRoot, "resources", "schema.json"), "utf8"), /object/);

    const agent = value.store.createAgent({ name: "Compound", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    await rm(compound, { recursive: true, force: true });
    const servers = await value.service.mcpServersForAgent(agent.agentId, "test");
    const mcpRoot = await realpath(join(value.service.mcpRuntimeRoot, skill.skillId));
    assert.equal(servers.compound_tools.command, "node");
    assert.equal(servers.compound_tools.cwd, mcpRoot);
    assert.equal(servers.compound_tools.args[0], join(mcpRoot, "server.mjs"));
    assert.equal(servers.compound_tools.args[2], join(mcpRoot, "resources", "schema.json"));
    assert.equal(servers.compound_tools.env.COMPOUND_ROOT, mcpRoot);

    const client = new Client({ name: "compound-skill-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: servers.compound_tools.command,
      args: servers.compound_tools.args,
      cwd: servers.compound_tools.cwd,
      env: { ...process.env, ...servers.compound_tools.env }
    });
    try {
      await client.connect(transport);
      const called = await client.callTool({ name: "compound_ping", arguments: {} });
      assert.equal(called.content[0].text, "compound-pong");
    } finally {
      await client.close();
    }
    await rm(mcpRoot, { recursive: true, force: true });
    await rm(join(value.runtime, skill.skillId), { recursive: true, force: true });
    await symlink(join(value.runtimeSecond, skill.skillId), join(value.runtime, skill.skillId), "dir");
    const providerNeutral = await value.service.mcpServersForAgent(agent.agentId, "openclacky");
    assert.equal(providerNeutral.compound_tools.cwd, mcpRoot);
    assert.equal(await pathExists(join(mcpRoot, "server.mjs")), true);
    value.store.setAgentRegistrySkills(agent.agentId, []);
    await value.service.remove(skill.skillId);
    assert.equal(await pathExists(mcpRoot), false);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("plugin manifest binds nested Skills to a package-level MCP descriptor and resources", async () => {
  const value = await fixture();
  try {
    const plugin = join(value.directory, "plugins", "investrace");
    const skillRoot = join(plugin, "skills", "investrace");
    await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
    await mkdir(join(plugin, "scripts"), { recursive: true });
    await mkdir(join(skillRoot, "references"), { recursive: true });
    await writeFile(join(plugin, ".codex-plugin", "plugin.json"), `${JSON.stringify({
      name: "investrace",
      skills: "./skills/",
      mcpServers: "./.mcp.json"
    }, null, 2)}\n`);
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: investrace\ndescription: Portfolio tools\n---\nUse native tools.\n");
    await writeFile(join(skillRoot, "references", "contract.md"), "tool contract\n");
    const mcpModule = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
    const stdioModule = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    await writeFile(join(plugin, "scripts", "investrace-mcp.mjs"), [
      `import { McpServer } from ${JSON.stringify(mcpModule)};`,
      `import { StdioServerTransport } from ${JSON.stringify(stdioModule)};`,
      "const server = new McpServer({ name: 'investrace-fixture', version: '1.0.0' });",
      "for (let index = 0; index < 24; index += 1) {",
      "  const name = index === 0 ? 'investrace_context' : `investrace_tool_${index}`;",
      "  server.registerTool(name, { description: `Investrace fixture ${index}`, inputSchema: {} }, async () => ({ content: [{ type: 'text', text: name === 'investrace_context' ? JSON.stringify({ contextOk: true, positions: [] }) : name }] }));",
      "}",
      "await server.connect(new StdioServerTransport());",
      ""
    ].join("\n"));
    await writeFile(join(plugin, ".mcp.json"), `${JSON.stringify({
      mcpServers: {
        investrace: { command: "node", args: ["${PLUGIN_ROOT}/scripts/investrace-mcp.mjs"] }
      }
    }, null, 2)}\n`);

    const discovery = await value.service.discover({
      sourceType: "local",
      source: value.directory
    });
    const candidate = discovery.candidates.find((item) => item.manifestName === "investrace");
    assert.equal(candidate.packageRelativePath, "plugins/investrace");
    assert.equal(candidate.composition.package.discoveryMethod, "plugin-manifest");
    assert.equal(candidate.composition.package.skillPath, "skills/investrace");
    assert.deepEqual(candidate.composition.mcp.serverNames, ["investrace"]);
    assert.deepEqual(candidate.composition.mcp.resources, ["scripts/investrace-mcp.mjs"]);

    const skill = await value.service.register({
      sourceType: "local",
      source: value.directory,
      sourceSubpath: candidate.relativePath
    });
    assert.equal(skill.packageSubpath, "plugins/investrace");
    const installedRoot = join(value.runtime, skill.skillId);
    assert.match(await readFile(join(installedRoot, "SKILL.md"), "utf8"), /native tools/);
    assert.match(await readFile(join(installedRoot, ".mcp.json"), "utf8"), /investrace/);
    assert.match(await readFile(join(installedRoot, "scripts", "investrace-mcp.mjs"), "utf8"), /investrace_context/);

    const agent = value.store.createAgent({ name: "Investor", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    const servers = await value.service.mcpServersForAgent(agent.agentId, "test");
    assert.equal(servers.investrace.args[0], join(await realpath(join(value.service.mcpRuntimeRoot, skill.skillId)),
      "scripts", "investrace-mcp.mjs"));
    const client = new Client({ name: "plugin-package-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: servers.investrace.command,
      args: servers.investrace.args,
      cwd: servers.investrace.cwd,
      env: { ...process.env, ...servers.investrace.env }
    });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 24);
      assert.ok(tools.tools.every((tool) => tool.name.startsWith("investrace_")));
      const context = await client.callTool({ name: "investrace_context", arguments: {} });
      assert.deepEqual(JSON.parse(context.content[0].text), { contextOk: true, positions: [] });
    } finally {
      await client.close();
    }
    const events = await value.service.runtimeEvents({ skillId: skill.skillId, limit: 50 });
    assert.ok(events.some((event) => event.stage === "assignment" && event.status === "success"));
    assert.ok(events.some((event) => event.stage === "mcp-loading" && event.status === "success"));
    assert.ok(events.some((event) => event.stage === "materialization"
      && event.status === "success" && event.toolCount === 24));
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Provider-incompatible MCP schema keywords fail with an explicit diagnostic", async () => {
  const value = await fixture();
  try {
    const serverModule = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
    const stdioModule = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    const typesModule = import.meta.resolve("@modelcontextprotocol/sdk/types.js");
    for (const sample of [
      {
        name: "ref",
        schema: {
          type: "object",
          properties: { payload: { $ref: "#/$defs/Payload" } },
          $defs: { Payload: { type: "string" } }
        },
        expected: /\$defs|\$ref/
      },
      {
        name: "union",
        schema: {
          type: "object",
          properties: { payload: { anyOf: [{ type: "string" }, { type: "number" }] } }
        },
        expected: /anyOf/
      }
    ]) {
      const root = join(value.directory, `unsupported-${sample.name}`);
      await mkdir(root);
      await writeFile(join(root, "SKILL.md"), `---\nname: unsupported-${sample.name}\n---\nSchema regression.\n`);
      await writeFile(join(root, "server.mjs"), [
        `import { Server } from ${JSON.stringify(serverModule)};`,
        `import { StdioServerTransport } from ${JSON.stringify(stdioModule)};`,
        `import { ListToolsRequestSchema } from ${JSON.stringify(typesModule)};`,
        "const server = new Server({ name: 'schema-regression', version: '1.0.0' }, { capabilities: { tools: {} } });",
        `server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: ${JSON.stringify(`bad_${sample.name}`)}, description: 'bad schema', inputSchema: ${JSON.stringify(sample.schema)} }] }));`,
        "await server.connect(new StdioServerTransport());",
        ""
      ].join("\n"));
      await writeFile(join(root, ".mcp.json"), JSON.stringify({
        mcpServers: { schema_regression: { command: "node", args: ["./server.mjs"] } }
      }));
      await assert.rejects(
        value.service.register({ sourceType: "local", source: root }),
        (error) => error.code === "MCP_TOOL_SCHEMA_UNSUPPORTED" && sample.expected.test(error.message)
      );
    }
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill runtime diagnostics persist across Store reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-skill-events-"));
  const dbPath = join(directory, "corptie.sqlite");
  let store = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
  try {
    await store.initialize();
    const skill = store.createRegistrySkill({
      name: "persisted",
      sourceType: "local",
      source: directory
    });
    const agent = store.createAgent({ name: "Persisted Agent", provider: "codex-app-server" });
    store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    store.recordSkillRuntimeEvent({
      stage: "session-recovery",
      status: "success",
      skillId: skill.skillId,
      agentId: agent.agentId,
      sessionId: "session:persisted",
      providerId: "codex-app-server",
      serverNames: ["investrace"],
      toolCount: 24,
      reason: "Recovered."
    });
    await store.close();
    store = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await store.initialize();
    const events = store.listSkillRuntimeEvents({ sessionId: "session:persisted" });
    assert.equal(events.length, 1);
    assert.equal(events[0].toolCount, 24);
    assert.deepEqual(events[0].serverNames, ["investrace"]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("selecting a nested Skill folder recovers its parent package only through an owning plugin manifest", async () => {
  const value = await fixture();
  try {
    const plugin = join(value.directory, "nested-plugin");
    const skillRoot = join(plugin, "skills", "nested");
    await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
    await mkdir(skillRoot, { recursive: true });
    await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({
      name: "nested",
      skills: "./skills/",
      mcpServers: "./.mcp.json"
    }));
    await writeFile(join(plugin, ".mcp.json"), JSON.stringify({
      mcpServers: { nested: { url: "http://127.0.0.1:9876/mcp" } }
    }));
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: nested\n---\nNested.\n");

    const discovery = await value.service.discover({ sourceType: "local", source: skillRoot });
    assert.equal(discovery.candidates[0].packageRelativePath, "../..");
    assert.equal(discovery.candidates[0].composition.package.discoveryMethod, "plugin-manifest");
    const skill = await value.service.register({ sourceType: "local", source: skillRoot });
    assert.equal(skill.source, await realpath(plugin));
    assert.equal(skill.sourceSubpath, "skills/nested");
    assert.equal(skill.packageSubpath, "");
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("multiple Skills from one plugin share one MCP dependency without a false name conflict", async () => {
  const value = await fixture();
  try {
    const plugin = join(value.directory, "shared-plugin");
    await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
    for (const name of ["research", "execution"]) {
      await mkdir(join(plugin, "skills", name), { recursive: true });
      await writeFile(join(plugin, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n${name}\n`);
    }
    await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({
      name: "shared",
      skills: "./skills/",
      mcpServers: "./.mcp.json"
    }));
    await writeFile(join(plugin, ".mcp.json"), JSON.stringify({
      mcpServers: { shared: { url: "http://127.0.0.1:8765/mcp" } }
    }));
    const research = await value.service.register({
      sourceType: "local",
      source: plugin,
      sourceSubpath: "skills/research"
    });
    const execution = await value.service.register({
      sourceType: "local",
      source: plugin,
      sourceSubpath: "skills/execution"
    });
    const agent = value.store.createAgent({ name: "Shared", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [research.skillId, execution.skillId]);
    assert.deepEqual(await value.service.mcpServersForAgent(agent.agentId, "test"), {
      shared: { url: "http://127.0.0.1:8765/mcp" }
    });
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("different Skill packages with the same MCP server name receive stable distinct identities", async () => {
  const value = await fixture();
  try {
    const skills = [];
    for (const packageName of ["first-package", "second-package"]) {
      const packageRoot = join(value.directory, packageName);
      await mkdir(packageRoot, { recursive: true });
      await writeFile(join(packageRoot, "SKILL.md"), `---\nname: ${packageName}\n---\n${packageName}\n`);
      await writeFile(join(packageRoot, ".mcp.json"), JSON.stringify({
        mcpServers: { duplicate: { url: `http://127.0.0.1/${packageName}` } }
      }));
      skills.push(await value.service.register({ sourceType: "local", source: packageRoot }));
    }

    const agent = value.store.createAgent({ name: "Conflict", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, skills.map((skill) => skill.skillId));
    const servers = await value.service.mcpServersForAgent(agent.agentId, "test");
    const names = Object.keys(servers);
    assert.equal(names.length, 2);
    assert.ok(names.every((name) => /^skill_[a-f0-9]{20}$/.test(name)));
    assert.ok(Object.values(servers).every((server) => server.displayName === "duplicate"));
    assert.deepEqual(Object.keys(await value.service.mcpServersForAgent(agent.agentId, "test")), names);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill MCP Server names cannot alter the resolver result prototype", async () => {
  const value = await fixture();
  try {
    const packageRoot = join(value.directory, "prototype-name");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(join(packageRoot, "SKILL.md"), "---\nname: prototype-name\n---\nPrototype test.\n");
    await writeFile(join(packageRoot, ".mcp.json"), JSON.stringify({
      mcpServers: { ["__proto__"]: { url: "http://127.0.0.1/prototype" } }
    }));
    const skill = await value.service.register({ sourceType: "local", source: packageRoot });
    const agent = value.store.createAgent({ name: "Prototype", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    const servers = await value.service.mcpServersForAgent(agent.agentId, "test");
    assert.equal(Object.getPrototypeOf(servers), Object.prototype);
    assert.equal(Object.hasOwn(servers, "__proto__"), true);
    assert.equal(servers.__proto__.url, "http://127.0.0.1/prototype");
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill MCP descriptor rejects Server names that collide after normalization", async () => {
  const value = await fixture();
  try {
    const packageRoot = join(value.directory, "normalized-collision");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(join(packageRoot, "SKILL.md"), "---\nname: normalized-collision\n---\nCollision test.\n");
    await writeFile(join(packageRoot, ".mcp.json"), JSON.stringify({
      mcpServers: {
        lookup: { url: "http://127.0.0.1/first" },
        " lookup ": { url: "http://127.0.0.1/second" }
      }
    }));
    await assert.rejects(value.service.register({ sourceType: "local", source: packageRoot }),
      { code: "MCP_SERVER_NAME_CONFLICT" });
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Agent-assisted discovery proposes paths but deterministic validation remains authoritative", async () => {
  const value = await fixture();
  try {
    const unusual = join(value.directory, "unusual");
    await mkdir(join(unusual, "workflow"), { recursive: true });
    await mkdir(join(unusual, "runtime"), { recursive: true });
    await writeFile(join(unusual, "workflow", "SKILL.md"), "---\nname: assisted\n---\nAssisted.\n");
    await writeFile(join(unusual, "runtime", ".mcp.json"), JSON.stringify({
      mcpServers: { assisted: { url: "http://127.0.0.1:9999/mcp" } }
    }));
    const calls = [];
    value.service.setDiscoveryAssistant(async (input) => {
      calls.push(input);
      return {
        packageRoot: ".",
        mcpDescriptor: "runtime/.mcp.json",
        confidence: 0.86,
        evidence: ["The workflow documentation names the runtime descriptor."]
      };
    });
    const discovery = await value.service.discover({ sourceType: "local", source: unusual });
    assert.equal(calls.length, 0);
    assert.equal(discovery.assistanceDeferred, true);
    assert.equal(discovery.candidates[0].composition.package.discoveryMethod, "plain");
    const skill = await value.service.register({ sourceType: "local", source: unusual });
    assert.equal(calls.length, 1);
    assert.equal(skill.mcpDescriptorSubpath, "runtime/.mcp.json");
    assert.equal(skill.packageDiscoveryMethod, "agent-assisted");
    const agent = value.store.createAgent({ name: "Assisted", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    assert.deepEqual(await value.service.mcpServersForAgent(agent.agentId, "test"), {
      assisted: { url: "http://127.0.0.1:9999/mcp" }
    });

    value.service.setDiscoveryAssistant(async () => ({
      packageRoot: ".",
      mcpDescriptor: "../outside.json"
    }));
    await assert.rejects(
      value.service.register({ sourceType: "local", source: unusual }),
      (error) => error.code === "PACKAGE_RESOURCE_OUTSIDE_ROOT"
    );
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Agent-assisted registration ignores MCP hints inside generated and runtime directories", async () => {
  const value = await fixture();
  try {
    const project = join(value.directory, "ignored-mcp-hints");
    const skillRoot = join(project, "workflows", "plain");
    await mkdir(skillRoot, { recursive: true });
    await mkdir(join(project, "node_modules", "dependency"), { recursive: true });
    await mkdir(join(project, ".corptie", "runtime", "artifacts"), { recursive: true });
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: ignored-hints\n---\nPlain.\n");
    await writeFile(join(project, "node_modules", "dependency", ".mcp.json"), JSON.stringify({
      mcpServers: { dependency: { url: "http://127.0.0.1:9998/mcp" } }
    }));
    await writeFile(join(project, ".corptie", "runtime", "artifacts", ".mcp.json"), JSON.stringify({
      mcpServers: { stale: { url: "http://127.0.0.1:9997/mcp" } }
    }));

    let assistanceCalls = 0;
    value.service.setDiscoveryAssistant(async () => {
      assistanceCalls += 1;
      return { packageRoot: ".", mcpDescriptor: "node_modules/dependency/.mcp.json" };
    });

    const skill = await value.service.register({ sourceType: "local", source: project });
    assert.equal(assistanceCalls, 0);
    assert.equal(skill.manifestName, "ignored-hints");
    assert.equal(skill.packageDiscoveryMethod, "plain");
    assert.equal(skill.mcpDescriptorSubpath, "");
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("project discovery defers Agent assistance and prioritizes a deterministic plugin over its mirror", async () => {
  const value = await fixture();
  try {
    const project = join(value.directory, "mirrored-plugin-project");
    const plugin = join(project, "plugins", "investrace");
    const pluginSkill = join(plugin, "skills", "investrace");
    const mirrorSkill = join(project, ".agents", "skills", "investrace");
    await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
    await mkdir(join(plugin, "scripts"), { recursive: true });
    await mkdir(pluginSkill, { recursive: true });
    await mkdir(mirrorSkill, { recursive: true });
    await writeFile(join(pluginSkill, "SKILL.md"), "---\nname: investrace\n---\nPlugin Skill.\n");
    await writeFile(join(mirrorSkill, "SKILL.md"), "---\nname: investrace-workspace\n---\nWorkspace mirror.\n");
    await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({
      name: "investrace",
      skills: "./skills/",
      mcpServers: "./.mcp.json"
    }));
    await writeFile(join(plugin, ".mcp.json"), JSON.stringify({
      mcpServers: {
        investrace: { command: "node", args: ["${PLUGIN_ROOT}/scripts/investrace-mcp.mjs"] }
      }
    }));
    await writeFile(join(plugin, "scripts", "investrace-mcp.mjs"), "// fixture\n");

    let assistanceCalls = 0;
    value.service.setDiscoveryAssistant(async () => {
      assistanceCalls += 1;
      return {
      packageRoot: ".",
      mcpDescriptor: "plugins/investrace/.mcp.json",
      confidence: 0.7,
      evidence: ["Matched the duplicate Skill name, but chose the wrong package root."]
      };
    });

    const discovery = await value.service.discover({ sourceType: "local", source: project });
    assert.deepEqual(discovery.candidates.map((candidate) => candidate.relativePath), [
      "plugins/investrace/skills/investrace",
      ".agents/skills/investrace"
    ]);
    assert.equal(discovery.candidates[0].composition.package.discoveryMethod, "plugin-manifest");
    assert.deepEqual(discovery.candidates[0].composition.mcp.serverNames, ["investrace"]);
    assert.equal(discovery.candidates[1].composition.kind, "plain");
    assert.equal(discovery.assistanceDeferred, true);
    assert.equal(discovery.diagnostics.length, 0);
    assert.equal(assistanceCalls, 0);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("stdio MCP verification rejects an empty tool catalog without leaving a partial installation", async () => {
  const value = await fixture();
  try {
    const empty = join(value.directory, "empty-tools");
    await mkdir(empty);
    await writeFile(join(empty, "SKILL.md"), "---\nname: empty-tools\n---\nNo tools.\n");
    const mcpModule = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
    const stdioModule = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    await writeFile(join(empty, "server.mjs"), [
      `import { McpServer } from ${JSON.stringify(mcpModule)};`,
      `import { StdioServerTransport } from ${JSON.stringify(stdioModule)};`,
      "const server = new McpServer({ name: 'empty', version: '1.0.0' });",
      "await server.connect(new StdioServerTransport());",
      ""
    ].join("\n"));
    await writeFile(join(empty, ".mcp.json"), JSON.stringify({
      mcpServers: { empty: { command: "node", args: ["./server.mjs"] } }
    }));

    await assert.rejects(
      value.service.register({ sourceType: "local", source: empty }),
      (error) => error.code === "MCP_TOOLS_EMPTY" && /tools\/list|未暴露任何工具/.test(error.message)
    );
    assert.equal(value.store.listRegistrySkills().some((skill) => skill.name === "empty-tools"), false);
    assert.deepEqual((await readdir(value.runtime)).filter((name) => name.includes("tmp-")), []);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill installation reports invalid directories, missing markers, and incomplete MCP packages", async () => {
  const value = await fixture();
  try {
    await assert.rejects(
      value.service.discover({ sourceType: "local", source: join(value.directory, "missing") }),
      (error) => error.code === "SOURCE_MISSING" && /不存在/.test(error.message)
    );

    const noMarker = join(value.directory, "no-marker");
    await mkdir(noMarker);
    await assert.rejects(
      value.service.register({ sourceType: "local", source: noMarker }),
      (error) => error.code === "INVALID_SKILL" && /SKILL\.md/.test(error.message)
    );

    const incomplete = join(value.directory, "incomplete");
    await mkdir(incomplete);
    await writeFile(join(incomplete, "SKILL.md"), "---\nname: incomplete\n---\n");
    await writeFile(join(incomplete, ".mcp.json"), JSON.stringify({
      mcpServers: { broken: { type: "stdio", args: ["./missing-server.mjs"] } }
    }));
    await assert.rejects(
      value.service.register({ sourceType: "local", source: incomplete }),
      (error) => error.code === "MCP_CONFIG_INCOMPLETE" && /broken.*command/.test(error.message)
    );

    await writeFile(join(incomplete, ".mcp.json"), JSON.stringify({
      mcpServers: { broken: { command: "node", args: ["./missing-server.mjs"] } }
    }));
    await assert.rejects(
      value.service.register({ sourceType: "local", source: incomplete }),
      (error) => error.code === "MCP_RESOURCE_MISSING" && /missing-server\.mjs/.test(error.message)
    );
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("installed Skills require explicit Session activation regardless of Role assignments", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({ sourceType: "local", source: value.source,
      sourceSubpath: "skills/investrace" });
    const role = value.store.createAgent({ name: "Investor", provider: "codex-app-server" });
    const other = value.store.createAgent({ name: "Other", provider: "claude-sdk" });
    value.store.setAgentRegistrySkills(role.agentId, [skill.skillId]);
    value.store.getLogicalSession = id => ({ logicalSessionId: id, legacySessionId: id });
    value.store.getSession = id => ({ id, agentId: id === "logical:first" ? role.agentId : other.agentId });
    const preferences = new SessionAbilityPreferences({ store: value.store, registry: { list: () => [] } });
    value.service.sessionAbilityPreferences = {
      preferences: async reference => preferences.preferences(reference),
      assertEnabled: async (...args) => preferences.assertEnabled(...args)
    };
    value.service.store = Object.create(value.service.store, {
      recordSkillRuntimeEvent: { value: () => assert.fail("unexpected Skill event write") }
    });
    const search = reference => callSkillDynamicTool(value.service, {
      actorId: other.agentId, tool: "corptie_skill_search", arguments: { intent: "investrace" },
      metadata: { logicalSessionId: reference }
    });
    assert.equal((await search("logical:first")).found, false);
    assert.deepEqual(await value.service.skillsForAgent(role.agentId), []);
    await assert.rejects(value.service.loadForAgent(role.agentId, skill.skillId, "logical:first"),
      { code: "SESSION_CAPABILITY_DISABLED" });
    preferences.update("logical:second", { expectedResourceVersion: 0, requestId: "activate",
      kind: "skill", id: skill.skillId, disabled: false });
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(other.agentId), []);
    assert.equal((await search("logical:second")).candidates[0].skillId, skill.skillId);
    const loaded = await value.service.loadForAgent(other.agentId, skill.skillId, "logical:second");
    assert.equal(loaded.name, "investrace");
    assert.match(loaded.content, /Investrace instructions/);
    assert.equal((await search("logical:first")).found, false);
    preferences.update("logical:second", { expectedResourceVersion: 1, requestId: "disable",
      kind: "skill", id: skill.skillId, disabled: true });
    await assert.rejects(value.service.loadForAgent(other.agentId, skill.skillId, "logical:second"),
      { code: "SESSION_CAPABILITY_DISABLED" });
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Skill content is withheld when the asynchronous final Session guard rejects", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({ sourceType: "local", source: value.source,
      sourceSubpath: "skills/investrace" });
    const role = value.store.createAgent({ name: "Reader" });
    let checks = 0;
    value.service.sessionAbilityPreferences = { assertEnabled: async () => {
      if (++checks === 2) throw Object.assign(new Error("revoked during file read"), { code: "SESSION_CAPABILITY_DISABLED" });
    } };
    await assert.rejects(value.service.loadForAgent(role.agentId, skill.skillId, "logical:reader"),
      { code: "SESSION_CAPABILITY_DISABLED" });
    assert.equal(checks, 2);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("unassigned compound Skill MCP configuration follows explicit Session activation", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "compound-session");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: compound-session\ndescription: Session compound workflow\n---\nInstructions");
    await writeFile(join(source, ".mcp.json"), JSON.stringify({
      mcpServers: { remote: { type: "http", url: "https://example.test/mcp" } }
    }));
    const skill = await value.service.register({ sourceType: "local", source });
    const role = value.store.createAgent({ name: "Unassigned", provider: "claude-sdk" });
    value.store.getLogicalSession = id => ({ logicalSessionId: id, legacySessionId: id });
    value.store.getSession = id => ({ id, agentId: role.agentId });
    const preferences = new SessionAbilityPreferences({ store: value.store, registry: { list: () => [] } });
    value.service.sessionAbilityPreferences = {
      preferences: async reference => preferences.preferences(reference),
      assertEnabled: async (...args) => preferences.assertEnabled(...args)
    };
    const configs = reference => value.service.mcpServersForAgent(role.agentId, "second",
      { sessionReference: reference });
    assert.deepEqual(await configs("logical:first"), {});
    preferences.activateMentions("logical:first", [{ targetType: "skill", targetId: skill.skillId }]);
    assert.equal((await configs("logical:first")).remote.url, "https://example.test/mcp");
    assert.deepEqual(await configs("logical:second"), {});
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(role.agentId), []);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Agent Skill replacement validates before deleting the existing assignment", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({
      sourceType: "local",
      source: value.source,
      sourceSubpath: "skills/investrace"
    });
    const agent = value.store.createAgent({ name: "Investor", provider: "codex-app-server" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    assert.throws(
      () => value.store.setAgentRegistrySkills(agent.agentId, ["skill:missing"]),
      (error) => error.code === "SKILL_NOT_FOUND"
    );
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [skill.skillId]);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("global deletion cascades independent assignments, every runtime copy, and the Git cache", async () => {
  const value = await fixture();
  try {
    const gitCache = join(value.cacheRoot, "skill-fixture");
    await mkdir(gitCache, { recursive: true });
    await writeFile(join(gitCache, "SKILL.md"), "---\nname: global\ndescription: shared\n---\nGlobal skill\n");
    const skill = value.store.createRegistrySkill({
      name: "global",
      description: "shared",
      sourceType: "git",
      source: "https://example.invalid/global.git",
      cachePath: gitCache,
      manifestName: "global",
      manifestDescription: "shared"
    });
    await value.service.materialize(skill);
    const first = value.store.createAgent({ name: "First" });
    const second = value.store.createAgent({ name: "Second" });
    value.store.setAgentRegistrySkills(first.agentId, [skill.skillId]);
    value.store.setAgentRegistrySkills(second.agentId, [skill.skillId]);

    const impact = await value.service.deletionImpact(skill.skillId);
    assert.equal(impact.affectedAgentCount, 2);
    assert.deepEqual(impact.affectedAgents.map((agent) => agent.name), ["First", "Second"]);

    const revisionBeforeDelete = value.store.stateRevision();
    const result = await value.service.remove(skill.skillId);
    assert.equal(result.ok, true);
    assert.equal(result.operation.status, "completed");
    assert.equal(value.store.getRegistrySkill(skill.skillId), null);
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(first.agentId), []);
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(second.agentId), []);
    assert.equal(await pathExists(join(value.runtime, skill.skillId)), false);
    assert.equal(await pathExists(join(value.runtimeSecond, skill.skillId)), false);
    assert.equal(await pathExists(gitCache), false);
    const deletionChanges = value.store.stateChangesAfter(revisionBeforeDelete);
    assert.ok(deletionChanges.some((change) => (
      change.entityType === "skill" && change.entityId === skill.skillId && change.operation === "delete"
    )));
    assert.deepEqual(
      deletionChanges.filter((change) => change.entityType === "agent").map((change) => change.entityId).sort(),
      [first.agentId, second.agentId].sort()
    );
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("partial runtime cleanup failure is audited, returns failure, and restores removed copies for retry", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({
      sourceType: "local",
      source: join(value.source, "skills", "alpha")
    });
    const agent = value.store.createAgent({ name: "Assigned" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    const failing = new SkillRegistryService({
      store: projectWorkspaceTestStore(value.store),
      skillsDirs: { test: value.runtime, second: value.runtimeSecond },
      cacheRoot: value.cacheRoot,
      removePath: async (path, options) => {
        if (path.startsWith(value.runtimeSecond)) {
          const error = new Error("simulated permission denial");
          error.code = "EACCES";
          throw error;
        }
        await rm(path, options);
      }
    });

    await assert.rejects(
      failing.remove(skill.skillId),
      (error) => error.code === "SKILL_CLEANUP_FAILED"
        && error.operation.status === "cleanup_failed"
        && error.operation.cleanup.some((entry) => entry.status === "failed")
    );
    assert.ok(value.store.getRegistrySkill(skill.skillId));
    assert.deepEqual(value.store.listRegistrySkillIdsForAgent(agent.agentId), [skill.skillId]);
    assert.equal(await pathExists(join(value.runtime, skill.skillId, "SKILL.md")), true);
    assert.equal(await pathExists(join(value.runtimeSecond, skill.skillId, "SKILL.md")), true);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("active enabled Sessions block deletion while inactive legacy Role links do not", async () => {
  const value = await fixture();
  try {
    const skill = await value.service.register({
      sourceType: "local",
      source: join(value.source, "skills", "alpha")
    });
    const agent = value.store.createAgent({ name: "Active" });
    value.store.setAgentRegistrySkills(agent.agentId, [skill.skillId]);
    const session = value.store.createSession({
      title: "Still running",
      agentId: agent.agentId,
      agentName: agent.name,
      status: "running"
    });

    value.store.createLogicalSessionRoute({ logicalSessionId: "logical:active-skill", legacySessionId: session.id,
      providerThreadId: "active-skill", providerSessionId: session.id, providerId: "codex-app-server",
      boundCwd: value.directory, sessionName: "Active_skill" });
    assert.equal((await value.service.deletionImpact(skill.skillId)).canDelete, true);
    const logical = value.store.getLogicalSessionByLegacySessionId(session.id);
    value.store.db.run(`INSERT INTO session_ability_activations
      (logical_session_id, enabled_skills_json, enabled_mcps_json) VALUES (?, ?, '[]')`,
      [logical.logicalSessionId, JSON.stringify([skill.skillId])]);
    const impact = await value.service.deletionImpact(skill.skillId);
    assert.equal(impact.canDelete, false);
    assert.equal(impact.activeSessions[0].sessionId, session.id);
    await assert.rejects(
      value.service.remove(skill.skillId),
      (error) => error.code === "SKILL_HAS_ACTIVE_SESSIONS" && error.impact.activeSessionCount === 1
    );
    assert.ok(value.store.getRegistrySkill(skill.skillId));
    assert.equal(await pathExists(join(value.runtime, skill.skillId, "SKILL.md")), true);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("legacy registration repair selects the unique manifest matching the registered name", async () => {
  const value = await fixture();
  try {
    const legacy = value.store.createRegistrySkill({
      name: "investrace",
      description: "",
      sourceType: "local",
      source: value.source
    });
    const result = await value.service.repairLegacyRegistrations();
    assert.equal(result.repaired.length, 1);
    const repaired = value.store.getRegistrySkill(legacy.skillId);
    assert.equal(repaired.sourceSubpath, "skills/investrace");
    assert.equal(repaired.manifestName, "investrace");
    assert.equal(repaired.installationMode, "legacy-reference");
    assert.equal(repaired.managedPackagePath, null);
    const installed = await readFile(join(value.runtime, legacy.skillId, "SKILL.md"), "utf8");
    assert.match(installed, /Investrace instructions/);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("legacy registration repair suppresses unchanged deterministic failures and retries changed Skills", async () => {
  const value = await fixture();
  try {
    const legacy = value.store.createRegistrySkill({
      name: "missing-from-package",
      description: "",
      sourceType: "local",
      source: value.source
    });

    const first = await value.service.repairLegacyRegistrations();
    assert.equal(first.repaired.length, 0);
    assert.equal(first.skipped[0].skillId, legacy.skillId);
    assert.equal(first.skipped[0].reason, "ambiguous");
    assert.equal(first.skipped[0].errorCode, "AMBIGUOUS_SKILL_SOURCE");

    const storedFailure = value.store.getRuntimeState("skill_registry.legacy_repair.v1");
    assert.equal(storedFailure.repairVersion, 1);
    assert.equal(storedFailure.failures[legacy.skillId].errorCode, "AMBIGUOUS_SKILL_SOURCE");

    const unchanged = await value.service.repairLegacyRegistrations();
    assert.equal(unchanged.repaired.length, 0);
    assert.deepEqual(unchanged.skipped, [{
      skillId: legacy.skillId,
      reason: "unchanged_failure",
      errorCode: "AMBIGUOUS_SKILL_SOURCE"
    }]);

    value.store.updateRegistrySkill(legacy.skillId, { contentHash: "changed-content" });
    const changed = await value.service.repairLegacyRegistrations();
    assert.equal(changed.repaired.length, 0);
    assert.equal(changed.skipped[0].reason, "ambiguous");
    assert.equal(changed.skipped[0].errorCode, "AMBIGUOUS_SKILL_SOURCE");
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("desktop preview pins package bytes and the installation revision through local updates", async () => {
  const value = await fixture();
  try {
    const source = join(value.source, "skills", "alpha");
    const params = { sourceType:"local", source, assist:false };
    const preview = () => value.service.previewInstall({...params, inspectPackage:true});
    const before = await preview();
    assert.match(before.packageHash, /^[a-f0-9]{64}$/);
    await writeFile(join(source,"additional.txt"),"new content");
    await assert.rejects(value.service.register({...params,expectedPackageHash:before.packageHash}), {code:"SKILL_PACKAGE_CHANGED"});
    assert.equal((await value.service.list()).length,0);
    const current = await preview();
    const skill = await value.service.register({...params,expectedPackageHash:current.packageHash});
    assert.deepEqual((await preview()).existingSkillIds,[skill.skillId]);
    await assert.rejects(value.service.update(skill.skillId,{...params,expectedPackageRevision:"old"}), {code:"SKILL_PACKAGE_CHANGED"});
    assert.equal((await value.service.get(skill.skillId)).packageRevision,skill.packageRevision);
    await writeFile(join(source,"additional.txt"),"next version");
    const updated = await value.service.update(skill.skillId,{...params,
      expectedPackageHash:(await preview()).packageHash, expectedPackageRevision:skill.packageRevision});
    assert.equal(updated.skillId,skill.skillId);
    assert.notEqual(updated.packageRevision,skill.packageRevision);
    const helper = new DesktopSettings({skills:value.service,emit:()=>{}});
    const input = {kind:"skill",id:skill.skillId};
    const detail = await helper.run("inspect",input,"desktop",()=>{});
    await assert.rejects(value.service.remove(skill.skillId,"stale"),{code:"TARGET_CHANGED"});
    assert.equal(detail.removable,true);
    await helper.run("maintain",{...input,operation:"remove",token:detail.token,targetRevision:null,confirmed:true},"desktop",()=>{});
    assert.equal(await value.service.get(skill.skillId),null);
    assert.equal(await pathExists(join(source,"SKILL.md")),true);
  } finally {
    await value.store.close();
    await rm(value.directory,{recursive:true,force:true});
  }
});

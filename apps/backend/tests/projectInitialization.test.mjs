import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Ajv from "ajv";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { ProjectDiscussionApplicationService } from "../src/application/projectDiscussionApplicationService.mjs";
import { createPlatformOperationComposition, createProjectInitializationComposition } from "../src/application/platformOperationComposition.mjs";
import { platformDynamicTools, callPlatformDynamicTool } from "../src/application/platformDynamicTools.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { resolvePlatformAdminSession } from "../src/utils/platformAdminSession.mjs";

const run = promisify(execFile);
async function fixture(t, options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "corptie-work-initialization-")));
  const store = new CorptieStore({ dataRoot: directory, dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize({ initializeRuntimeIndexes: false });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const agent = options.noRole ? null : store.createAgent({ name: "Contributor", role: "independentContributor" });
  const events = [];
  const databaseStore = projectWorkspaceTestStore(store);
  const projectService = new ProjectApplicationService({ store: databaseStore, onEntityChanged: (...args) => events.push(args) });
  if (agent) {
    store.createSession({ id: "provider:admin", title: "Admin", agentId: agent.agentId, sessionKind: "assistantChat" });
    store.createLogicalSessionRoute({ logicalSessionId: "logical:admin", legacySessionId: "provider:admin",
      providerThreadId: "provider:admin", providerSessionId: "provider:admin", providerId: "test-provider",
      boundCwd: directory, sessionName: "Admin" });
    store.grantSessionCapability("provider:admin", "platform.manage");
  }
  const launches = [], deletions = [];
  const discussion = new ProjectDiscussionApplicationService({ projectService, launch: async ({ project, agent, providerId }) => {
    if (options.expectBase) assert.equal(await readFile(join(store.resolveWorkspaceRoot(project.workspaceId), ".corptie/.gitignore"), "utf8"), "*\n");
    if (options.failBeforeSession) throw new Error("injected launch failure");
    const id = `${providerId}:work:${launches.length}`;
    launches.push({ project, agent, providerId });
    if (options.addUserFileDuringLaunch) await writeFile(join(store.resolveWorkspaceRoot(project.workspaceId), "user-added.txt"), "preserve concurrent data");
    store.createSession({ id, title: `${project.name}_Chat`, agentId: agent?.agentId ?? null,
      sessionKind: "projectChat", projectId: project.id, cwd: store.resolveWorkspaceRoot(project.workspaceId) });
    store.createLogicalSessionRoute({ logicalSessionId: `logical:${id}`, legacySessionId: id,
      sessionKind: "projectChat", projectId: project.id,
      providerThreadId: id, providerSessionId: id, providerId,
      boundCwd: store.resolveWorkspaceRoot(project.workspaceId), sessionName: `${project.name}_Chat` });
    if (options.missingLogical) store.deleteLogicalSessionByLegacySessionId(id);
    if (options.revokeGrant) store.revokeSessionCapability("provider:admin", "platform.manage");
    if (options.failAfterSession) throw new Error("injected post-session failure");
    return store.getSession(id);
  } });
  const registry = { supports: provider => provider !== "unsupported" };
  const sessionService = { deleteUnusableSession: async id => {
    deletions.push(id);
    if (options.failCleanup) throw Object.assign(new Error("Provider unavailable"), { code: "PROVIDER_OFFLINE" });
    store.deleteLogicalSessionByLegacySessionId(id);
    store.deleteSession(id);
    return { ok: true, deleted: true, providerDeleted: !options.offlineProvider, providerId: "test-provider", providerErrorCode: options.offlineProvider ? "PROVIDER_OFFLINE" : null };
  } };
  const initialization = createProjectInitializationComposition({ store: databaseStore, projectService, sessionApplicationService: sessionService,
    projectDiscussionService: discussion, agentProviderRegistry: registry, getDefaultProviderId: () => "test-provider" });
  const service = createPlatformOperationComposition({ store, databaseStore, projectService, sessionApplicationService: sessionService, projectInitializationService: initialization,
    projectDiscussionService: discussion, agentProviderRegistry: registry, getDefaultProviderId: () => "test-provider",
    emitEvent: () => {}, launchAgentSession: () => {}, startProjectSession: () => {} });
  const root = join(directory, "NewProject");
  const args = { action: "create", name: "MarketCowSDK", patch: { profile: "software" },
    directory: { mode: "create", path: root }, idempotency_key: "project-create" };
  const catalog = new HostToolCatalog([{ id: "platform", tools: platformDynamicTools,
    authorize: ({ actorId, metadata }) => {
      try { resolvePlatformAdminSession(store, { actorId, sessionId: metadata?.sessionId }); return true; }
      catch { return false; }
    }, execute: input => callPlatformDynamicTool(service, input) }]);
  const execute = patch => catalog.execute({ actorId: agent.agentId, metadata: { sessionId: "provider:admin" },
    tool: "corptie_platform_projects_manage", arguments: { ...args, ...patch } });
  return { store, directory, root, agent, projectService, discussion, sessionService, service, initialization, args, execute, launches, deletions, events };
}

test("desktop/device creation allocates a real managed directory, Workspace and logical Project Chat", async t => {
  const f = await fixture(t);
  const input = { id: "work:client:one", name: "ClientProject" };
  const created = await f.initialization.createForClient(input);
  assert.ok((await stat(created.directory)).isDirectory());
  assert.ok(created.directory.startsWith(join(f.directory, "workspaces")));
  assert.ok(created.projectChat.logicalSessionId);
  assert.equal(created.workspace.workspaceId, f.store.getProject(created.id).workspaceId);
  const replay = await f.initialization.createForClient(input);
  assert.equal(replay.projectChat.logicalSessionId, created.projectChat.logicalSessionId);
  assert.equal(f.launches.length, 1);
  await assert.rejects(f.initialization.createForClient({ ...input, name: "Changed" }), { code: "ENTITY_CREATION_CONFLICT" });
});

test("SSH project creation binds a directory outside shared roots through the command and initialization layers", async t => {
  const f = await fixture(t);
  const shared = join(f.directory, "shared");
  await mkdir(shared);
  await mkdir(f.root);
  f.store.setRuntimeState("client-project-directory-roots", { roots: [shared] });
  const api = new ClientSessionAPI({ store: f.store, entityCommands: {
    createProject: (input, options) => f.initialization.createForClient(input, options)
  } });
  const identity = { deviceId: "device:ssh", sshWorkspace: true };
  const input = { requestId: "ssh_project_001", name: "RemoteProject", directoryPath: f.root };
  assert.deepEqual((await api.projectCreationOptions(identity)).directoryRoots, ["/"]);
  assert.deepEqual((await api.projectCreationOptions()).directoryRoots, [shared]);
  await assert.rejects(api.createProject({ deviceId: "device:ordinary" }, input), { code: "DIRECTORY_OUTSIDE_ROOT" });
  await assert.rejects(api.createProject({ deviceId: "device:ordinary" }, { ...input, sshWorkspace: true }),
    { code: "INVALID_PROJECT_COMMAND" });
  const created = await api.createProject(identity, input, () => identity);
  assert.equal(created.status, "completed");
  const project = f.store.getProject(created.entityResult.projectId);
  assert.equal(f.store.resolveWorkspaceRoot(project.workspaceId), f.root);
  assert.deepEqual((await api.createProject(identity, input)).entityResult, created.entityResult);
  assert.equal(f.launches.length, 1);
});

test("desktop/device creation failure rolls back metadata and the managed Project directory", async t => {
  const f = await fixture(t, { failAfterSession: true });
  await assert.rejects(f.initialization.createForClient({ name: "ClientProject" }), /post-session failure/);
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(f.store.listWorkspaces().length, 0);
  assert.deepEqual(await readdir(join(f.directory, "workspaces")), []);
});

test("new Project base exists before Provider launch", async t => {
  const f = await fixture(t, { expectBase: true });
  // Inspect through the actual creation result, not a metadata-only primitive.
  const created = await f.initialization.createForClient({ name: "LocalBase" });
  assert.equal(await readFile(join(created.directory, ".corptie/.gitignore"), "utf8"), "*\n");
  assert.equal((await f.initialization.localState(created.id)).state, "ready");
});

test("legacy Project diagnosis is read-only and explicit repair uses its exact bound root", async t => {
  const f = await fixture(t);
  const input = { id: "work:legacy:repair", name: "LegacyRepair" };
  const created = await f.initialization.createForClient(input);
  await rm(join(created.directory, ".corptie"), { recursive: true });
  f.store.setRuntimeState(`project-local-state:${created.id}`, null);
  assert.equal((await f.initialization.localState(created.id)).state, "missing");
  await assert.rejects(stat(join(created.directory, ".corptie")), { code: "ENOENT" });
  assert.equal((await f.initialization.localState(created.id, { repair: true })).state, "ready");
  await f.initialization.createForClient(input);
  assert.equal(f.launches.length, 1);
});

test("failed managed Project creation preserves files concurrently added during launch", async t => {
  const f = await fixture(t, { failAfterSession: true, addUserFileDuringLaunch: true });
  const error = await f.initialization.createForClient({ name: "Preserve" }).catch(error => error);
  assert.match(error.message, /retained for inspection/);
  assert.equal(await readFile(join(error.retainedDirectory, "user-added.txt"), "utf8"), "preserve concurrent data");
  assert.equal(f.store.listProjects().length, 0);
});

test("external creation adapters never call the metadata-only Project primitive", async () => {
  for (const name of ["platformOperationService", "entityHttpApi", "entityHttpComposition", "clientDeviceGatewayComposition"]) {
    const source = await readFile(new URL(`../src/application/${name}.mjs`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /(?:projectService|store)\.createProject\s*\(/, name);
  }
});

async function assertRolledBack(f) {
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(f.store.listWorkspaces().length, 0);
  assert.equal(f.store.listGitRepositories().length, 0);
  assert.equal(f.store.listSessions().filter(session => session.sessionKind === "projectChat").length, 0);
  assert.equal(f.store.selectAll("SELECT * FROM platform_admin_operations").length, 0);
  const retained = await stat(f.root).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (retained) {
    // Git control data is retained rather than recursively deleting a directory
    // another process could have adopted after allocation.
    assert.deepEqual(await readdir(f.root), [".git"]);
    const recovery = f.store.selectAll("SELECT value_json FROM runtime_state WHERE key LIKE 'project-local-state-recovery:%'")
      .map(row => JSON.parse(row.value_json));
    assert.ok(recovery.some(value => value.directory === f.root && value.code === "PROJECT_DIRECTORY_RETAINED"));
  }
  assert.equal(f.events.length, 0);
}

test("a new project initializes a bound discussion when the host has no roles", async t => {
  const f = await fixture(t, { noRole: true });
  assert.equal(f.store.listAgents().length, 0);
  const project = await f.initialization.createForClient({ name: "NoRoles" });
  const discussion = f.store.getProjectChatSession(project.id);
  assert.ok(discussion);
  assert.equal(discussion.agentId ?? null, null);
  assert.equal(f.store.getLogicalSessionByLegacySessionId(discussion.id).projectId, project.id);
});

test("Project create schema rejects legacy metadata-only input and describes explicit directory/Git strategies", () => {
  const tool = platformDynamicTools.find(entry => entry.name === "corptie_platform_projects_manage");
  const validate = new Ajv({ strict: false }).compile(tool.inputSchema);
  assert.equal(validate({ action: "create", name: "MarketCowSDK", patch: { profile: "software" } }), false);
  assert.equal(validate({ action: "create", name: "MarketCowSDK",
    directory: { mode: "create", path: "/tmp/NewProject" }, git: { mode: "init" }, idempotency_key: "create" }), true);
  assert.equal(validate({ action: "create", name: "MarketCowSDK", patch: { contributorAgentIds: [] },
    directory: { mode: "create", path: "/tmp/NewProject" }, idempotency_key: "create" }), false);
  assert.equal(validate({ action: "list" }), true);
});

test("platform create completes a real non-Git Project and logical Project Chat before audit; replay/concurrency do not duplicate", async t => {
  const f = await fixture(t);
  const [created, replay] = await Promise.all([f.execute(), f.execute()]);
  assert.equal(created.ok, true);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(created.auditId, replay.auditId);
  assert.equal(created.target.id, created.result.id);
  assert.equal(created.result.directory, f.root);
  assert.equal(created.result.repository, null);
  assert.ok((await stat(f.root)).isDirectory());
  assert.equal(created.result.workspace.workspaceId, f.store.getProject(created.result.id).workspaceId);
  assert.equal(created.result.projectChat.logicalSessionId, f.store.getLogicalSessionByLegacySessionId(created.result.projectChat.sessionId).logicalSessionId);
  assert.equal(f.launches.length, 1);
  assert.equal(f.store.listWorkerSessions().length, 0);
  assert.equal(f.events.length, 1);
  assert.equal(JSON.parse(f.store.selectOne("SELECT result_json FROM platform_admin_operations").result_json).result.directory, f.root);
  await assert.rejects(f.execute({ name: "Different" }), { code: "IDEMPOTENCY_CONFLICT" });
});

test("legacy metadata-only success receipts cannot be replayed as complete Project creation", async t => {
  const f = await fixture(t);
  const receipt = await f.execute();
  const legacy = { ...receipt, result: f.store.getProject(receipt.result.id) };
  f.store.db.run("UPDATE platform_admin_operations SET result_json=? WHERE operation_id=?", [JSON.stringify(legacy), receipt.auditId]);
  await assert.rejects(f.execute(), { code: "PROJECT_CREATION_RECEIPT_INCOMPLETE" });
  assert.equal(f.store.listProjects().length, 1);
  assert.equal(f.launches.length, 1);
});

test("idempotent replay checks actual directory availability instead of returning stale success", async t => {
  const f = await fixture(t);
  await f.execute();
  await rm(f.root, { recursive: true });
  await assert.rejects(f.execute(), { code: "ENOENT" });
  assert.equal(f.launches.length, 1);
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`Project Chat initialization uses shared Provider contract: ${provider}`, async t => {
    const f = await fixture(t);
    const created = await f.execute({ provider_id: provider });
    assert.equal(created.result.projectChat.providerId, provider);
    assert.equal(f.launches[0].providerId, provider);
  });
}

test("a new Git Project binds its own unborn repository without generating or committing Markdown", async t => {
  const f = await fixture(t);
  const receipt = await f.execute({ git: { mode: "init" } });
  assert.ok(receipt.result.repository.id);
  assert.equal(receipt.result.repository.workspaceId, receipt.result.workspace.workspaceId);
  assert.equal(receipt.result.workspace.ownership, "corptieManaged");
  assert.deepEqual((await readdir(f.root)).filter(name => name !== ".git"), [".corptie"]);
  assert.equal(f.store.listGitRepositories().length, 1);
});

test("bind detects an existing Git repository and preserves existing files on a later failure", async t => {
  const f = await fixture(t, { failAfterSession: true });
  await mkdir(f.root);
  await run("git", ["-C", f.root, "init"]);
  await writeFile(join(f.root, "keep.txt"), "user data");
  await assert.rejects(f.execute({ directory: { mode: "bind", path: f.root } }), /post-session failure/);
  assert.equal(await readFile(join(f.root, "keep.txt"), "utf8"), "user data");
  assert.ok((await stat(join(f.root, ".git"))).isDirectory());
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(f.store.listWorkspaces().length, 0);
  assert.equal(f.store.listGitRepositories().length, 0);
  assert.equal(f.deletions.length, 1);
});

test("bind existing non-Git directory preserves user contents and adds only the local base", async t => {
  const f = await fixture(t);
  await mkdir(f.root);
  await writeFile(join(f.root, "keep.txt"), "user data");
  const receipt = await f.execute({ directory: { mode: "bind", path: f.root } });
  assert.equal(receipt.result.workspace.ownership, "userManaged");
  assert.equal(receipt.result.repository, null);
  assert.deepEqual((await readdir(f.root)).sort(), [".corptie", "keep.txt"]);
  assert.equal(await readFile(join(f.root, "keep.txt"), "utf8"), "user data");
  assert.deepEqual(await readdir(join(f.root, ".corptie")), [".gitignore"]);
});

test("local Git clone checks out an explicit commit and returns the bound repository", async t => {
  const f = await fixture(t);
  const source = join(f.directory, "source");
  await mkdir(source);
  await run("git", ["-C", source, "init"]);
  await run("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "Initial"]);
  const { stdout } = await run("git", ["-C", source, "rev-parse", "HEAD"]);
  const receipt = await f.execute({ git: { mode: "clone", url: source, commit: stdout.trim() } });
  assert.ok(receipt.result.repository);
  const head = await run("git", ["-C", f.root, "rev-parse", "HEAD"]);
  assert.equal(head.stdout.trim(), stdout.trim());
});

for (const options of [{ failBeforeSession: true }, { failAfterSession: true }]) {
  for (const git of [{ mode: "none" }, { mode: "init" }]) {
    test(`rollback cleans every new resource: ${JSON.stringify({ options, git })}`, async t => {
      const f = await fixture(t, options);
      await assert.rejects(f.execute({ git }), /injected/);
      await assertRolledBack(f);
    });
  }
}

test("audit failure compensates the already initialized directory, repository and logical Project Chat", async t => {
  const f = await fixture(t);
  f.store.db.run("CREATE TRIGGER fail_work_audit BEFORE INSERT ON platform_admin_operations BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END");
  await assert.rejects(f.execute({ git: { mode: "init" } }), /injected audit failure/);
  await assertRolledBack(f);
});

test("invalid inputs and unavailable Provider fail before allocating any resources", async t => {
  const f = await fixture(t);
  for (const patch of [
    { directory: undefined }, { directory: { mode: "create", path: "relative" } },
    { provider_id: "unsupported" }, { agent_id: "other" }, { idempotency_key: undefined },
    { git: { mode: "clone" } }, { git: { mode: "init", url: "unused" } },
    { patch: { contributorAgentIds: ["missing"] } },
    { directory: { mode: "bind", path: f.root }, git: { mode: "init" } }
  ]) await assert.rejects(f.execute(patch));
  await assertRolledBack(f);
});

test("failed Git clone removes only the newly allocated directory", async t => {
  const f = await fixture(t);
  await assert.rejects(f.execute({ git: { mode: "clone", url: join(f.directory, "missing-repo") } }));
  await assertRolledBack(f);
});

test("Store Project insertion failure compensates the directory and Workspace", async t => {
  const f = await fixture(t);
  f.store.db.run("CREATE TRIGGER fail_project BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'injected Project failure'); END");
  await assert.rejects(f.execute(), /injected Project failure/);
  await assertRolledBack(f);
});

test("a Project Chat without a live logical route is rolled back rather than reported successful", async t => {
  const f = await fixture(t, { missingLogical: true });
  await assert.rejects(f.execute(), { code: "PROJECT_CHAT_INITIALIZATION_INCOMPLETE" });
  await assertRolledBack(f);
});

test("revoking platform permission during initialization prevents commit and rolls back new resources", async t => {
  const f = await fixture(t, { revokeGrant: true });
  await assert.rejects(f.execute(), { code: "PLATFORM_ADMIN_SESSION_REQUIRED" });
  await assertRolledBack(f);
});

test("unavailable Provider cleanup retires local resources and keeps a durable Provider recovery record", async t => {
  const f = await fixture(t, { failAfterSession: true, offlineProvider: true });
  await assert.rejects(f.execute(), /post-session failure/);
  await assertRolledBack(f);
  const record = f.store.selectOne("SELECT value_json FROM runtime_state WHERE key LIKE 'project-initialization-recovery:%'");
  const recovery = JSON.parse(record.value_json);
  assert.equal(recovery.localRollbackComplete, true);
  assert.equal(recovery.providerCleanup[0].providerErrorCode, "PROVIDER_OFFLINE");
});

test("create cannot adopt an existing directory or delete its contents on failure", async t => {
  const f = await fixture(t);
  await mkdir(f.root);
  await writeFile(join(f.root, "keep.txt"), "original");
  await assert.rejects(f.execute(), { code: "EEXIST" });
  assert.equal(await readFile(join(f.root, "keep.txt"), "utf8"), "original");
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(f.store.listWorkspaces().length, 0);
});

test("binding a Git subdirectory or linked checkout never substitutes the main worktree for the Project", async t => {
  const f = await fixture(t);
  await mkdir(f.root);
  await run("git", ["-C", f.root, "init"]);
  const nested = join(f.root, "nested");
  await mkdir(nested);
  await assert.rejects(f.execute({ directory: { mode: "bind", path: nested } }), { code: "PROJECT_REPOSITORY_ROOT_REQUIRED" });
  const linked = join(f.directory, "linked");
  await run("git", ["-C", f.root, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "initial"]);
  await run("git", ["-C", f.root, "worktree", "add", "-b", "linked", linked]);
  await assert.rejects(f.initialization.createForClient({
    name: "LinkedProject", directoryPath: linked
  }, { identity: { sshWorkspace: true } }), { code: "PROJECT_REPOSITORY_ROOT_REQUIRED" });
  assert.equal(f.launches.length, 0);
  assert.equal(f.store.listProjects().length, 0);
  assert.ok((await stat(join(linked, ".git"))).isFile());
  assert.equal(f.store.listWorkspaces().length, 0);
  assert.ok((await stat(nested)).isDirectory());
});

test("bind reuses an unbound registered Workspace and preserves it when initialization fails", async t => {
  const f = await fixture(t, { failAfterSession: true });
  await mkdir(f.root);
  const workspace = f.store.createWorkspace({ kind: "linkedLocal", ownership: "userManaged", rootPath: f.root });
  await assert.rejects(f.execute({ directory: { mode: "bind", path: f.root } }), /post-session failure/);
  assert.deepEqual(f.store.getWorkspace(workspace.workspaceId), workspace);
  assert.equal(f.store.listProjects().length, 0);
  assert.ok((await stat(f.root)).isDirectory());
});

test("a second create cannot take over a complete Project's Workspace", async t => {
  const f = await fixture(t);
  const receipt = await f.execute();
  await assert.rejects(f.execute({ idempotency_key: "second", directory: { mode: "bind", path: f.root } }), { code: "WORKSPACE_ALREADY_BOUND" });
  assert.equal(f.store.listProjects().length, 1);
  assert.equal(f.store.getProject(receipt.result.id).workspaceId, receipt.result.workspace.workspaceId);
  assert.equal(f.launches.length, 1);
});

test("rollback failure is explicit and records recovery identities instead of issuing a success receipt", async t => {
  const f = await fixture(t, { failAfterSession: true, failCleanup: true });
  await assert.rejects(f.execute(), error => {
    assert.equal(error.code, "PROJECT_INITIALIZATION_ROLLBACK_FAILED");
    assert.equal(error.cleanupErrors[0].code, "PROVIDER_OFFLINE");
    assert.equal(f.store.getRuntimeState(`project-initialization-recovery:${error.projectId}`).directory, f.root);
    return true;
  });
  assert.equal(f.store.selectAll("SELECT * FROM platform_admin_operations").length, 0);
  assert.ok((await stat(f.root)).isDirectory());
});

const sshOwner = { deviceId: "device:branch", sshWorkspace: true };
const desktopOwner = { kind: "local_user", principalId: "principal" };

async function maintenanceFixture(t, options) {
  const f = await fixture(t, options);
  const root = join(f.directory, "2.product-core");
  await mkdir(root);
  const git = async (...args) => (await run("git", ["-C", root, "-c", "user.name=Corptie tests",
    "-c", "user.email=tests@localhost", ...args])).stdout.trim();
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "base");
  await git("branch", "develop");
  await git("branch", "release/2.0");
  const head = await git("rev-parse", "HEAD");
  const create = (id, maintenance, extra={}) => f.initialization.createForClient({
    id, directoryPath:root, maintenance, ...extra
  }, { identity:sshOwner });
  const api = (action, body, who=desktopOwner) => f.initialization.git.handle(action,body,who);
  return { ...f, root, head, git, create, api, port:f.initialization.store };
}

test("desktop and mobile title metadata follows the primary worktree independently of branch spelling", async t => {
  const f = await maintenanceFixture(t);
  await f.git("branch", "-m", "trunk");
  await f.git("branch", "main");
  const api = new ClientSessionAPI({ store: f.store, entityCommands: {
    createProject: (input, options) => f.initialization.createForClient(input, options)
  } });
  const created = await api.createProject(sshOwner, {
    requestId: "ssh_project_trunk", name: "Product",
    directoryPath: f.root, maintenance: { mode: "local", branch: "trunk" }
  }, () => sshOwner);
  const primary = created.entityResult;
  assert.equal(primary.maintenanceBranch, "trunk");
  assert.equal(primary.maintenanceBranchIsMain, true);
  const linked = await f.create("work:linked", { mode: "local", branch: "main" }, { name: "Product" });
  assert.equal(linked.maintenanceBranch, "main");
  assert.equal(linked.maintenanceBranchIsMain, false);
  const mobile = await f.port.readClientInventoryPage("projects", []);
  for (const rows of [f.store.listProjects(), mobile.items]) {
    const a = rows.find(row => row.id === primary.projectId);
    const b = rows.find(row => row.id === linked.id);
    assert.equal(a.name, b.name);
    assert.equal(a.maintenanceBranch, "trunk");
    assert.equal(a.maintenanceBranchIsMain, true);
    assert.equal(b.maintenanceBranch, "main");
    assert.equal(b.maintenanceBranchIsMain, false);
  }
});

test("project names use the Git repository, a plain directory or the user's override, with exclusive branch ownership", async t => {
  const f = await maintenanceFixture(t);
  const options = await f.api("options",{directoryPath:f.root},sshOwner);
  assert.equal(options.currentBranch,"main");
  assert.equal(options.defaultName,"2.product-core");
  assert.ok(options.branches.some(row=>row.name==="develop" && row.headOid===f.head));
  assert.equal(f.store.listWorkspaces().length,0);
  const selection = {mode:"local",branch:"develop",expectedHead:f.head};
  const first = await f.create("work:develop",selection,{name:"   "});
  const second = await f.create("work:stable",{mode:"local",branch:"release/2.0"});
  assert.equal(first.name,options.defaultName);
  assert.equal(second.name,first.name);
  assert.equal(first.maintenanceBranch,"develop");
  assert.equal(first.maintenanceBranchIsMain,false);
  assert.equal(second.maintenanceBranch,"release/2.0");
  assert.equal(first.repository.id,second.repository.id);
  assert.notEqual(first.directory,second.directory);
  const target = await f.port.getProjectGitBinding(second.id);
  assert.deepEqual(await f.port.otherProjectWorktrees(first.id,first.repository.id),[target.worktreeId]);
  assert.throws(()=>f.store.beginWorkspaceTransition({logicalSessionId:first.projectChat.logicalSessionId,
    transitionId:"transition:outside",targetWorktreeId:target.worktreeId,
    sourceRoutingVersion:f.store.getLogicalSession(first.projectChat.logicalSessionId).routingVersion}),
    error=>["PROJECT_BINDING_CHANGED","WORKSPACE_OUTSIDE_PROJECT"].includes(error.code));
  assert.notEqual(first.projectChat.sessionId,second.projectChat.sessionId);
  assert.equal((await f.port.getGitRepositoryForWorkspace(first.workspaceId)).id,first.repository.id);
  assert.equal((await f.api("options",{projectId:first.id})).branches.find(row=>row.name==="release/2.0").owner,second.id);
  assert.equal((await f.create(first.id,selection)).id,first.id);
  await assert.rejects(f.create("work:duplicate",selection),{code:"PROJECT_BRANCH_IN_USE"});
  await assert.rejects(f.create(first.id,{...selection,branch:"main"}),{code:"ENTITY_CREATION_CONFLICT"});
  await assert.rejects(f.create("work:reserved",{mode:"create",base:"main",branch:"task/x"}),{code:"INVALID_BRANCH"});
  const named = await f.create("work:main",{mode:"local",branch:"main"},{name:"Product"});
  assert.equal(named.directory,f.root);
  assert.equal(named.name,"Product");
  assert.equal(named.maintenanceBranchIsMain,true);
  assert.equal(await f.git("branch","--show-current"),"main");
  const plain = join(f.directory,"Plain.folder");
  await mkdir(plain);
  const plainProject = await f.create("work:plain",undefined,{directoryPath:plain});
  assert.equal(plainProject.name,"Plain.folder");
  assert.equal(plainProject.repository,null);
  assert.equal(plainProject.maintenanceBranchIsMain,undefined);
  assert.equal(f.launches.length,4);
});

function simulateDiscussionMove(f) {
  const transitions = [];
  f.initialization.git.transitionRuntime = async () => ({ manager:{
    async switchWorkspace({logicalSessionId,targetWorktreeId}) {
      transitions.push(logicalSessionId);
      const path = f.store.getGitWorktree(targetWorktreeId).canonicalPath;
      f.store.db.run("UPDATE provider_thread_bindings SET bound_cwd=?,worktree_id=? WHERE logical_session_id=? AND state='active'",
        [path,targetWorktreeId,logicalSessionId]);
      f.store.db.run("UPDATE logical_sessions SET active_workspace_id=?,routing_version=routing_version+1 WHERE logical_session_id=?",
        [targetWorktreeId,logicalSessionId]);
    }
  }});
  return transitions;
}

test("parallel projects deliver existing and new tasks to the reviewed maintenance target only", async t => {
  const f = await maintenanceFixture(t);
  await f.git("config","user.name","Corptie tests");
  await f.git("config","user.email","tests@localhost");
  const dev = await f.create("work:dev",{mode:"local",branch:"develop"});
  const stable = await f.create("work:stable",{mode:"local",branch:"release/2.0"});
  assert.equal(dev.name,stable.name);
  const {id:repositoryId} = dev.repository;
  const manager = new GitWorkspaceManager({store:f.port,taskWorktreesRoot:join(f.directory,"tasks")});
  const task = async (project,key) => {
    const row = f.store.createWorkerSession({projectId:project.id,title:key,mainAgentId:f.agent.agentId});
    const tree = await manager.ensureWorkerSessionWorktreeForRepository({repositoryId,workerSessionId:row.id,workingDirectory:f.root});
    const logicalSessionId = row.id;
    f.store.createSession({id:logicalSessionId,title:key,sessionKind:"worker",agentId:f.agent.agentId,
      workerSessionId:row.id,projectId:project.id,cwd:tree.path,provider:"test-provider",deferWorkerSessionProjection:true});
    f.store.createLogicalSessionRoute({logicalSessionId,legacySessionId:logicalSessionId,projectId:project.id,sessionKind:"worker",
      providerThreadId:"thread:"+key,providerSessionId:"worker:"+key,providerId:"test-provider",worktreeId:tree.worktreeId,repositoryId,
      boundCwd:tree.path,sessionName:key});
    const command = {logicalSessionId,projectGitBinding:await f.port.getProjectGitBinding(project.id)};
    return {tree,command};
  };
  const a = await task(dev,"Search"), b = await task(stable,"Repair");
  assert.notEqual(a.tree.path,b.tree.path);
  const edit = async (worker,name) => {
    await writeFile(join(worker.tree.path,name),name);
    await f.git("-C",worker.tree.path,"add","--",name);
    await f.git("-C",worker.tree.path,"commit","-m",name);
    return f.git("rev-parse",worker.tree.branchName);
  };
  const devCommit = await edit(a,"search.js");
  const stableCommit = await edit(b,"repair.js");
  await writeFile(join(a.tree.path,"draft.js"),"unfinished");
  const before = a.command.projectGitBinding;
  const followKey = "worktree:auto-follow:v1";
  f.store.setRuntimeState(followKey,{[a.tree.worktreeId]:{enabled:true,revision:1,sessionId:a.command.logicalSessionId,
    repositoryId,worktreeId:a.tree.worktreeId,projectId:dev.id,mainWorktreeId:before.worktreeId,
    sourceBranch:a.tree.branchName,targetBranch:"develop",projectGitBinding:before}});
  const moves = simulateDiscussionMove(f);
  const change = {projectId:dev.id,maintenance:{mode:"create",base:"develop",branch:"next",expectedHead:f.head}};
  const preview = await f.api("switch-preview",change);
  assert.equal(preview.sessionCount,2);
  assert.equal(preview.followCount,1);
  await f.api("switch",{...change,previewId:preview.previewId,requestId:"switch-dev"});
  assert.deepEqual(moves,[dev.projectChat.logicalSessionId]);
  assert.equal(await f.git("rev-parse",a.tree.branchName),devCommit);
  assert.equal(await f.git("rev-parse",b.tree.branchName),stableCommit);
  assert.equal(await readFile(join(a.tree.path,"draft.js"),"utf8"),"unfinished");
  await assert.rejects(manager.mergeWorktreeIntoMain(a.command),{code:"PROJECT_GIT_BINDING_CHANGED"});
  assert.equal((await manager.repositoryStatus(a.command.logicalSessionId)).mainBranch,"next");
  assert.equal((await manager.repositoryStatus(b.command.logicalSessionId)).mainBranch,"release/2.0");
  const current = await f.port.getProjectGitBinding(dev.id);
  const follow = (await f.port.getRuntimeState(followKey))[a.tree.worktreeId];
  assert.equal(follow.mainWorktreeId,current.worktreeId);
  assert.equal(follow.targetBranch,"next");
  assert.equal(follow.revision,2);
  const destination = (await f.port.getGitWorktree(current.worktreeId)).path;
  await f.git("-C",destination,"commit","--allow-empty","-m","advance next");
  const command = {...a.command,projectGitBinding:current};
  assert.equal((await manager.synchronizeWorktreeWithMain(command)).synchronized,true);
  assert.equal(await readFile(join(a.tree.path,"draft.js"),"utf8"),"unfinished");
  const delivered = await manager.mergeWorktreeIntoMain({...command,commitMessage:"finish draft"});
  assert.equal(delivered.mainPath,destination);
  assert.equal(await f.git("show","next:search.js"),"search.js");
  assert.equal(await f.git("rev-parse","release/2.0"),f.head);
  const fresh = await task(dev,"NewTask");
  assert.equal(fresh.tree.headOid,delivered.mainHead);
  assert.equal((await manager.mergeWorktreeIntoMain(b.command)).mainPath,stable.directory);
  assert.equal(await f.git("show","release/2.0:repair.js"),"repair.js");
  assert.equal(await f.git("rev-parse","next"),delivered.mainHead);
  assert.equal(await f.git("ls-tree","--name-only","release/2.0","--","search.js"),"");
  assert.equal(await f.git("rev-parse","develop"),f.head);
  assert.equal(await f.git("rev-parse","main"),f.head);
  assert.equal(await f.git("branch","--show-current"),"main");
});

test("switch previews are read-only, principal-bound and invalidate stale plans without changing other projects or task files", async t => {
  const f = await maintenanceFixture(t);
  const first = await f.create("work:develop",{mode:"local",branch:"develop"});
  const stable = await f.create("work:stable",{mode:"local",branch:"release/2.0"});
  const before = await f.port.getProjectGitBinding(first.id);
  const other = await f.port.getProjectGitBinding(stable.id);
  const command = {projectId:first.id,maintenance:{mode:"create",branch:"next",base:"develop",expectedHead:f.head}};
  const transitions = simulateDiscussionMove(f);
  await writeFile(join(first.directory,"uncommitted.txt"),"keep me");
  const stale = await f.api("switch-preview",command);
  assert.equal(stale.from,"develop");
  assert.equal(stale.to,"next");
  assert.equal(stale.sessionCount,1);
  assert.equal(await f.git("branch","--list","next"),"");
  assert.deepEqual(await f.port.getProjectGitBinding(first.id),before);
  await assert.rejects(f.api("switch",{...command,previewId:stale.previewId,requestId:"wrong-user"},sshOwner),
    {code:"PREVIEW_EXPIRED"});
  const timestamp = new Date().toISOString();
  f.store.db.run("INSERT INTO worktree_integration_jobs(id,repository_id,status,phase,plan_fingerprint,details_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    ["job:pending",before.repositoryId,"awaiting_confirmation","preview","old",
      JSON.stringify({plan:{targetWorktreeId:before.worktreeId}}),timestamp,timestamp]);
  await assert.rejects(f.api("switch",{...command,previewId:stale.previewId,requestId:"stale"}),
    {code:"PROJECT_BINDING_CHANGED"});
  const preview = await f.api("switch-preview",command);
  assert.equal(preview.planCount,1);
  const confirmation = {...command,previewId:preview.previewId,requestId:"switch-one"};
  const revision = await f.port.readClientStateRevision();
  const result = await f.api("switch",confirmation);
  assert.equal(result.ok,true);
  assert.equal(result.maintenanceBranchIsMain,false);
  const delta = await f.port.readClientInventoryChanges(revision);
  const updated = delta.upserts.projects.find(row => row.id === first.id);
  assert.equal(updated.maintenanceBranch,"next");
  assert.equal(updated.maintenanceBranchIsMain,false);
  assert.deepEqual(await f.api("switch",confirmation),result);
  assert.deepEqual(transitions,[first.projectChat.logicalSessionId]);
  assert.equal(f.store.selectOne("SELECT status FROM worktree_integration_jobs WHERE id='job:pending'").status,"canceled");
  const after = await f.port.getProjectGitBinding(first.id);
  assert.equal(after.revision,before.revision+1);
  assert.equal(after.branchName,"next");
  assert.equal(await f.port.getWorktreeProjectId(before.worktreeId),null);
  assert.equal(await f.port.getWorktreeProjectId(after.worktreeId),first.id);
  assert.equal(await readFile(join(first.directory,"uncommitted.txt"),"utf8"),"keep me");
  assert.equal(await f.git("rev-parse","refs/heads/next"),f.head);
  assert.equal(await f.git("branch","--show-current"),"main");
  assert.deepEqual(await f.port.getProjectGitBinding(stable.id),other);
  assert.deepEqual(await f.port.listProjectBranchChanges(),[]);
});

test("unsupported discussion providers reject the preview before creating any branch or moving the project", async t => {
  const f = await maintenanceFixture(t);
  const project = await f.create("work:develop",{mode:"local",branch:"develop"});
  const binding = await f.port.getProjectGitBinding(project.id);
  f.initialization.git.transitionRuntime = async () => {
    throw Object.assign(new Error("unsupported"),{code:"PROVIDER_WORKSPACE_TRANSITION_UNSUPPORTED"});
  };
  await assert.rejects(f.api("switch-preview",{projectId:project.id,maintenance:{mode:"create",branch:"next",base:"develop"}}),
    {code:"PROVIDER_WORKSPACE_TRANSITION_UNSUPPORTED",statusCode:409});
  assert.deepEqual(await f.port.getProjectGitBinding(project.id),binding);
  assert.equal(await f.git("branch","--list","next"),"");
});

test("provider transition failure restores the previous project and keeps the original working copy", async t => {
  const f = await maintenanceFixture(t);
  const project = await f.create("work:develop",{mode:"local",branch:"develop"});
  const previousWorkspaces = f.store.listWorkspaces().length;
  const command = {projectId:project.id,maintenance:{mode:"create",branch:"next",base:"develop"}};
  f.initialization.git.transitionRuntime = async () => ({manager:{async switchWorkspace(){ throw new Error("offline"); }}});
  const preview = await f.api("switch-preview",command);
  await assert.rejects(f.api("switch",{...command,previewId:preview.previewId,requestId:"switch-offline"}),/offline/);
  assert.equal((await f.port.getProjectGitBinding(project.id)).status,"ready");
  assert.equal(f.store.getProject(project.id).workspaceId,project.workspaceId);
  assert.equal(f.store.listWorkspaces().length,previousWorkspaces);
  assert.deepEqual(await f.port.listProjectBranchChanges(),[]);
  assert.equal(await f.git("branch","--list","next"),"");
});

test("remote tracking and explicitly confirmed creation use a local bare remote, never update another branch", async t => {
  const f = await maintenanceFixture(t);
  const remote = join(f.directory,"origin.git");
  await run("git",["init","--bare",remote]);
  await f.git("remote","add","origin",remote);
  await f.git("push","origin","main:refs/heads/release/3");
  const tracked = await f.create("work:track",{mode:"remote",remote:"origin",remoteBranch:"release/3",branch:"release/3"});
  assert.equal(tracked.maintenanceBranch,"release/3");
  assert.equal(await f.git("rev-parse","--symbolic-full-name","release/3@{upstream}"),"refs/remotes/origin/release/3");
  const publishing = {mode:"publish",remote:"origin",branch:"preview",base:"main",expectedHead:f.head};
  await assert.rejects(f.create("work:publish",publishing),{code:"PUBLISH_CONFIRMATION_REQUIRED"});
  assert.equal(await f.git("branch","--list","preview"),"");
  const published = await f.create("work:publish",{...publishing,confirmPublish:true});
  assert.equal(published.maintenanceBranch,"preview");
  assert.equal(await f.git("rev-parse","--symbolic-full-name","preview@{upstream}"),"refs/remotes/origin/preview");
  assert.deepEqual((await f.git("ls-remote","--heads","origin")).split("\n").map(line=>line.split("\t")[1]),
    ["refs/heads/preview","refs/heads/release/3"]);
});

test("legacy migration binds a verified checkout once and refuses to silently follow an external branch change", async t => {
  const f = await maintenanceFixture(t);
  const project = await f.create("work:legacy",undefined);
  f.store.db.run("DELETE FROM project_git_bindings WHERE project_id=?",[project.id]);
  await f.initialization.git.initialize();
  const bound = await f.port.getProjectGitBinding(project.id);
  assert.equal(bound.branchName,"main");
  await f.git("switch","develop");
  await f.initialization.git.initialize();
  assert.deepEqual(await f.port.getProjectGitBinding(project.id),bound);
  await assert.rejects(f.initialization.verify(project),{code:"PROJECT_REPOSITORY_CHANGED"});
});

test("real project bindings authorize a manual selective backport to exactly one project", async t => {
  const f = await maintenanceFixture(t);
  await f.git("config","user.name","Test");
  await f.git("config","user.email","test@localhost");
  const source = await f.create("work:source",{mode:"local",branch:"develop"});
  const target = await f.create("work:target",{mode:"local",branch:"release/2.0"});
  const unrelated = await f.create("work:third",{mode:"local",branch:"main"});
  const apply = async (file, message) => {
    await writeFile(join(source.directory,file),message+"\n");
    await run("git",["-C",source.directory,"add","--",file]);
    await run("git",["-C",source.directory,"commit","-m",message]);
    return f.git("rev-parse","develop");
  };
  const fix = await apply("fix.js","fix");
  const latest = await apply("feature.js","feature");
  const command = {projectId:source.id,sourceBranch:"develop",targetBranch:"release/2.0",mode:"cherry-pick"};
  const choices = await f.api("port-preview",command);
  assert.deepEqual(choices.commits.map(row=>row.oid),[fix,latest]);
  const body = {...command,commits:[fix]};
  const preview = await f.api("port-preview",body);
  assert.deepEqual(preview.files,["fix.js"]);
  const args = {...body,previewId:preview.previewId,requestId:"backport-1"};
  assert.equal((await f.api("port",args)).ok,true);
  assert.equal((await f.api("port",args)).ok,true);
  assert.equal(await readFile(join(target.directory,"fix.js"),"utf8"),"fix\n");
  await assert.rejects(stat(join(target.directory,"feature.js")),{code:"ENOENT"});
  assert.equal(await f.git("rev-parse","main"),f.head);
  assert.equal(await f.git("rev-parse","develop"),latest);
  assert.equal((await f.port.getProjectGitBinding(unrelated.id)).branchName,"main");
  const owner = await f.port.getProjectGitBinding(source.id);
  assert.deepEqual((await f.port.readMarkdownCommitOwners(owner.repositoryId,owner.worktreeId)).map(row=>row.projectId),[source.id]);
});

test("a linked root must stay within the device grant, while authorized selection preserves its directory", async t => {
  const f = await maintenanceFixture(t);
  const linked = join(f.directory,"linked");
  await f.git("worktree","add","--",linked,"develop");
  await f.port.setRuntimeState("client-project-directory-roots",{roots:[linked]});
  await assert.rejects(f.api("options",{directoryPath:linked},{deviceId:"restricted"}),{code:"DIRECTORY_OUTSIDE_ROOT"});
  const project = await f.create("work:linked",{mode:"local",branch:"develop"},{directoryPath:linked});
  assert.equal(project.directory,linked);
  assert.equal(project.name,"2.product-core");
  assert.equal(project.maintenanceBranch,"develop");
});

test("new remote refs require an explicit refresh and cannot be replaced by create-only publication", async t => {
  const f = await maintenanceFixture(t);
  const remote = join(f.directory,"bare.git");
  await run("git",["clone","--bare","--",f.root,remote]);
  await f.git("remote","add","origin",remote);
  const input = {directoryPath:f.root};
  assert.deepEqual((await f.api("options",input,sshOwner)).remoteBranches,[]);
  const updated = await f.api("refresh",{...input,remote:"origin"},sshOwner);
  assert.ok(updated.remoteBranches.includes("origin/develop"));
  assert.equal(updated.remoteTips["origin/develop"],f.head);
  await assert.rejects(f.create("work:wrong-tip",{mode:"remote",remote:"origin",remoteBranch:"develop",branch:"tracked",
    expectedHead:"0".repeat(f.head.length)}),{code:"BRANCH_CHANGED"});
  await run("git",["-C",remote,"branch","taken","main"]);
  await assert.rejects(f.create("work:taken",{mode:"publish",remote:"origin",branch:"taken",base:"main",confirmPublish:true}),
    {code:"BRANCH_COLLISION"});
  assert.equal(await f.git("branch","--list","taken"),"");
  assert.equal(f.store.listProjects().length,0);
});

test("an interrupted provider reply is reconciled by the durable route once, without replaying the Provider action", async t => {
  const f = await maintenanceFixture(t);
  const project = await f.create("work:recovery",{mode:"local",branch:"develop"});
  let effects = 0;
  f.initialization.git.transitionRuntime = async () => ({manager:{
    async switchWorkspace({logicalSessionId,targetWorktreeId}) {
      effects++;
      const path = f.store.getGitWorktree(targetWorktreeId).canonicalPath;
      f.store.db.run("UPDATE provider_thread_bindings SET bound_cwd=?,worktree_id=? WHERE logical_session_id=? AND state='active'",
        [path,targetWorktreeId,logicalSessionId]);
      f.store.db.run("UPDATE logical_sessions SET active_workspace_id=?,routing_version=routing_version+1 WHERE logical_session_id=?",
        [targetWorktreeId,logicalSessionId]);
      throw Object.assign(new Error("reply interrupted"),{outcome:"unknown"});
    }
  }});
  const body = {projectId:project.id,maintenance:{mode:"local",branch:"release/2.0"}};
  const {previewId} = await f.api("switch-preview",body);
  const submit = {...body,previewId,requestId:"recover-switch"};
  await assert.rejects(f.api("switch",submit),/interrupted/);
  assert.equal((await f.port.getProjectGitBinding(project.id)).status,"switching");
  await f.initialization.git.initialize();
  await f.initialization.git.recoverPending();
  const binding = await f.port.getProjectGitBinding(project.id);
  assert.equal(binding.status,"ready");
  assert.equal(binding.branchName,"release/2.0");
  assert.equal(binding.revision,2);
  assert.equal((await f.api("switch",submit)).revision,2);
  assert.equal(effects,1);
});

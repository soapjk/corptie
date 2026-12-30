import { retireWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";
import { createClientInspectorDatabase } from "../src/store/clientInspectorDatabase.mjs";
import { ClientResourceDatabase } from "../src/store/clientResourceDatabase.mjs";
import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { createHash } from "node:crypto";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, writeSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";

import { ArtifactService, readVerifiedArtifactPage } from "../src/application/artifactService.mjs";
import { AsyncArtifactService } from "../src/application/asyncArtifactService.mjs";
import { ArtifactReadCoordinator } from "../src/application/artifactReadCoordinator.mjs";
import { artifactStorageDirectorySnapshots, resolveArtifactStorageContainer,
  restoreArtifactStorageDirectories, safeArtifactStoragePath } from "../src/application/artifactStorageLayout.mjs";
import { assertManagedArtifactGitOperation } from "../src/runtime/artifactManagedGitGate.mjs";
import { inspectArtifactMarkdownCommit } from "../src/runtime/artifactMarkdownCommitGate.mjs";
import { artifactDynamicTools, callArtifactDynamicTool } from "../src/application/artifactDynamicTools.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { inspectGitWorkspace } from "../src/utils/gitWorktreeInventory.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { ensureRepositoryLocalState } from "../src/runtime/repositoryLocalStateDirectory.mjs";
import { safeFiles } from "../src/runtime/system/files.mjs";

function attachRoute(store, directory, sessionId) {
  const session = store.getSession(sessionId);
  const logicalSessionId = session.workerSessionId ?? sessionId;
  if (store.getLogicalSession(logicalSessionId)?.activeBinding) return;
  store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: sessionId, providerId: session.provider,
    providerThreadId: "thread:" + sessionId, providerSessionId: "native:" + sessionId,
    sessionKind: session.sessionKind, projectId: session.projectId,
    boundCwd: directory, sessionName: session.title });
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-artifacts-"));
  // Keep exports outside the bound project. The active route supplies the working directory.
  const workspace = join(directory, "project");
  await mkdir(workspace);
  const store = new CorptieStore({ dbPath: join(directory, "data", "corptie.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  const core = new CollaborationCore(store);
  const manager = store.createAgent({ name: "Manager", provider: "codex-app-server" });
  const worker = store.createAgent({ name: "Worker", provider: "claude-sdk" });
  const peer = store.createAgent({ name: "Peer Worker", provider: "codex-app-server" });
  const outsider = store.createAgent({ name: "Outsider", provider: "openclacky" });
  store.createProject({ id: "work:one", name: "One" });
  store.createProject({ id: "work:two", name: "Two" });
  store.createWorkerSession({ id: "session:one", projectId: "work:one", title: "One", mainAgentId: worker.agentId });
  store.createWorkerSession({ id: "session:peer-owner", projectId: "work:one", title: "Peer", mainAgentId: peer.agentId });
  store.createWorkerSession({ id: "session:two", projectId: "work:two", title: "Two", mainAgentId: outsider.agentId });
  store.upsertSession({ id: "session:manager", title: "Manager", provider: "codex-app-server", status: "running", sessionKind: "projectChat", agentId: manager.agentId, projectId: "work:one" });
  store.upsertSession({ id: "session:one", title: "Worker", provider: "claude-sdk", status: "running", sessionKind: "worker", agentId: worker.agentId, projectId: "work:one", workerSessionId: "session:one" });
  store.upsertSession({ id: "session:peer-owner", title: "Peer", provider: "codex-app-server", status: "running", sessionKind: "worker", agentId: peer.agentId, projectId: "work:one", workerSessionId: "session:peer-owner" });
  store.upsertSession({ id: "session:two", title: "Outsider", provider: "openclacky", status: "running", sessionKind: "worker", agentId: outsider.agentId, projectId: "work:two", workerSessionId: "session:two" });
  store.bindSessionToProject("session:manager", "work:one");
  store.bindSessionToWorkerSession("session:one", "session:one", "work:one");
  store.bindSessionToWorkerSession("session:peer-owner", "session:peer-owner", "work:one");
  store.bindSessionToWorkerSession("session:two", "session:two", "work:two");
  for (const sessionId of ["session:one", "session:peer-owner", "session:two", "session:manager"])
    attachRoute(store, workspace, sessionId);
  core.bindSession({ agentId: manager.agentId, sessionId: "session:manager" });
  core.bindSession({ agentId: worker.agentId, sessionId: "session:one" });
  core.bindSession({ agentId: peer.agentId, sessionId: "session:peer-owner" });
  core.bindSession({ agentId: outsider.agentId, sessionId: "session:two" });
  let id = 0;
  const service = new ArtifactService({ store, contentRoot: join(directory, "data", "artifacts"), idFactory: () => `id-${++id}`, clock: () => "2026-08-23T12:00:00.000Z" });
  await service.initialize();
  return { directory, workspace, store, service, core, manager, worker, peer, outsider };
}

const managerContext = (f) => ({ actorId: f.manager.agentId, sessionId: "session:manager", projectId: "work:one" });
const workerContext = (f) => ({ actorId: f.worker.agentId, sessionId: "session:one", projectId: "work:one", workerSessionId: "session:one" });
const peerContext = (f) => ({ actorId: f.peer.agentId, sessionId: "session:peer-owner", projectId: "work:one", workerSessionId: "session:peer-owner" });
const outsiderContext = (f) => ({ actorId: f.outsider.agentId, sessionId: "session:two", projectId: "work:two", workerSessionId: "session:two" });
const localUserContext = { kind: "local_user", actorId: "user:local-macos", projectId: "work:one" };

test("storage routes declared ownership through project and session directories", async () => {
  const f = await fixture();
  try {
    const project = await f.service.create(workerContext(f), { title: "共享", scope: "project", content: "project", idempotencyKey: "layout:project" });
    const task = await f.service.create(workerContext(f), { title: "方案", content: "task", idempotencyKey: "layout:task" });
    const privateTask = await f.service.create(localUserContext, { title: "私有", scope: "session", visibility: "session_private", boundSessionId: "session:one", content: "session" });
    const projectChat = await f.service.create(localUserContext, { title: "讨论", scope: "session", visibility: "session_private", boundSessionId: "session:manager", content: "discussion" });
    f.store.upsertSession({ id: "session:solo", title: "独立会话", provider: "codex-app-server", sessionKind: "assistantChat", status: "idle" });
    attachRoute(f.store, f.workspace, "session:solo");
    const solo = await f.service.create({ ...localUserContext, projectId: null }, { title: "独立", scope: "session", visibility: "session_private", boundSessionId: "session:solo", content: "solo" });
    assert.match(project.versions[0].storageKey, /^projects\/One--p_one\/artifacts\//u);
    assert.match(task.versions[0].storageKey, /^projects\/One--p_one\/sessions\/[^/]+--s_one\/artifacts\//u);
    assert.match(privateTask.versions[0].storageKey, /^projects\/One--p_one\/sessions\/[^/]+--s_one\/artifacts\//u);
    assert.match(projectChat.versions[0].storageKey, /^projects\/One--p_one\/sessions\/[^/]+--s_mana\/artifacts\//u);
    assert.match(solo.versions[0].storageKey, /^sessions\/独立会话--s_solo\/artifacts\//u);
    const before = task.versions[0].storageKey;
    f.store.db.run("UPDATE projects SET name='重命名Work' WHERE id='work:one'");
    f.store.db.run("UPDATE sessions SET title='重命名会话' WHERE id='session:one'");
    const restarted = new ArtifactService({ store: f.store, contentRoot: f.service.contentRoot });
    await restarted.initialize({ performMaintenance: false });
    const published = await restarted.publishVersion(localUserContext, task.artifactId, { content: "task v2" });
    const next = published.artifact.versions.find(v => v.version === 2).storageKey;
    assert.equal(dirname(dirname(dirname(next))), dirname(dirname(dirname(before))));
    assert.match(next, /\/versions\/v000002\/方案.md$/u);
    const archive = await f.service.create(managerContext(f), { title: "archive.tar.gz", mimeType: "application/gzip", content: "compressed" });
    assert.equal(basename(archive.versions[0].storageKey), "archive.tar.gz");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("restoring a migrated directory accepts its physical name only for the bound session", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); });
  const artifacts = [{ artifactId: "artifact:old", projectId: "work:one", boundSessionId: "session:one" }];
  const row = { entity_kind: "session", entity_id: "session:one", directory_key: "prev", directory_name: "Legacy--t_prev" };
  for (const change of [{ entity_kind: "task" }, { entity_id: "session:two" },
    { directory_name: "../Legacy--t_prev" }, { directory_name: "Legacy--t_other" }]) {
    assert.throws(() => restoreArtifactStorageDirectories(f.store, [{ ...row, ...change }], artifacts),
      { code: "ARTIFACT_STORAGE_KEY_INVALID" });
  }
  restoreArtifactStorageDirectories(f.store, [row], artifacts);
  assert.deepEqual(artifactStorageDirectorySnapshots(f.store, artifacts), [row]);
});

test("short directory key collisions extend only the new identity and survive metadata renaming", async () => {
  const f = await fixture();
  try {
    const a = await f.service.create(managerContext(f), { artifactId: "artifact:abcd1111", title: "同名", content: "a" });
    const b = await f.service.create(managerContext(f), { artifactId: "artifact:abcd2222", title: "同名", content: "b" });
    assert.match(a.versions[0].storageKey, /同名--a_abcd\//u);
    assert.match(b.versions[0].storageKey, /同名--a_abcd2\//u);
    await f.service.updateMetadata(managerContext(f), a.artifactId, { title: "改名" });
    const current = f.store.getArtifact(a.artifactId);
    assert.ok(a.versions[0].storageKey.startsWith(resolveArtifactStorageContainer(f.store, current)));
    assert.equal(f.store.getArtifactVersion(a.artifactId, 1).storageKey, a.versions[0].storageKey);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("explicit migration is bounded, resumable, idempotent and retains corrupted legacy bytes", async () => {
  const f = await fixture();
  try {
    const artifacts = [];
    for (let index = 0; index < 3; index++) {
      const artifact = await f.service.create(managerContext(f), { title: `Batch${index}`, content: `body${index}` });
      artifacts.push({ artifact, key: await moveToLegacyObject(f, artifact) });
    }
    await writeFile(join(f.service.contentRoot, artifacts[2].key), "tampered");
    let after = null;
    const results = [];
    do {
      const batch = await f.service.migrateStorageLayout({ limit: 1, after });
      assert.ok(batch.results.length <= 1);
      results.push(...batch.results);
      after = batch.done ? null : batch.nextCursor;
    } while (after);
    assert.equal(results.filter(r => r.action === "filename_migrated").length, 3);
    assert.equal(results.filter(r => r.errorCode).length, 0);
    const movedKey = f.store.getArtifactVersion(artifacts[2].artifact.artifactId, 1).storageKey;
    assert.equal(await readFile(join(f.service.contentRoot, movedKey), "utf8"), "tampered");
    assert.equal((await f.service.migrateStorageLayout()).results.filter(r => r.action === "filename_migrated").length, 0);
    await assert.rejects(f.service.migrateStorageLayout({ limit: 501 }), { code: "ARTIFACT_INVALID_INPUT" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("ownership relocation rolls back every destination when a later version fails to commit", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(workerContext(f), { title: "Transfer", content: "v1", idempotencyKey: "move:create" });
    await f.service.publishVersion(localUserContext, artifact.artifactId, { content: "v2" });
    const before = f.store.listArtifactVersions(artifact.artifactId);
    const metadata = f.store.getArtifact(artifact.artifactId);
    const relocate = f.store.relocateArtifactVersion.bind(f.store);
    let calls = 0;
    f.store.relocateArtifactVersion = (...args) => {
      if (++calls === 2) throw Object.assign(new Error("injected"), { code: "INJECTED" });
      return relocate(...args);
    };
    await assert.rejects(f.service.transferOwnership(workerContext(f), artifact.artifactId, {
      scope: "project", expectedResourceVersion: metadata.resourceVersion, idempotencyKey: "move:fail"
    }), { code: "INJECTED" });
    assert.deepEqual(f.store.listArtifactVersions(artifact.artifactId), before);
    assert.equal(f.store.getArtifact(artifact.artifactId).scope, "session");
    assert.equal(f.store.listIncompleteArtifactContentOperations().length, 0);
    for (const version of before) assert.equal((await readFile(join(f.service.contentRoot, version.storageKey))).byteLength, version.byteLength);
    f.store.relocateArtifactVersion = relocate;
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("hierarchical storage rejects symlink ancestors for new writes, reads and migration", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Safe", content: "safe" });
    const directory = dirname(join(f.service.contentRoot, artifact.versions[0].storageKey));
    const moved = join(f.directory, "external-version");
    await rename(directory, moved);
    await symlink(moved, directory);
    assert.throws(() => safeArtifactStoragePath(f.service.contentRoot, artifact.versions[0].storageKey), { code: "ARTIFACT_STORAGE_KEY_INVALID" });
    await assert.rejects(f.service.localFile(managerContext(f), artifact.artifactId, pinnedReadOptions(artifact)), { code: "ARTIFACT_STORAGE_KEY_INVALID" });
    await unlink(directory);
    await rename(moved, directory);
    const projects = join(f.service.contentRoot, "projects");
    const movedProjects = join(f.directory, "external-projects");
    await rename(projects, movedProjects);
    await symlink(movedProjects, projects);
    await assert.rejects(f.service.create(managerContext(f), { title: "Blocked", content: "new" }), { code: "ARTIFACT_STORAGE_KEY_INVALID" });
    assert.equal(await readFile(join(movedProjects, artifact.versions[0].storageKey.slice("projects/".length)), "utf8"), "safe");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("hierarchical orphan audit retains unknown files and excludes in-flight content", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Audit", content: "body" });
    const root = dirname(join(f.service.contentRoot, artifact.versions[0].storageKey));
    const orphan = join(root, "orphan.bin");
    const inflight = join(root, "inflight.bin");
    await writeFile(orphan, "orphan");
    await writeFile(inflight, "inflight");
    f.store.createArtifactContentOperation({ operationId: "op:inflight", artifactId: artifact.artifactId, version: 2,
      contentHash: "a".repeat(64), tempPath: join(f.service.contentRoot, "tmp", "inflight.tmp"), finalPath: inflight, createdAt: new Date().toISOString() });
    const audited = await f.service.auditOrphanedContent();
    assert.deepEqual(audited.map(row => basename(row.storageKey)), ["orphan.bin"]);
    assert.equal(await readFile(orphan, "utf8"), "orphan");
    assert.equal(await readFile(inflight, "utf8"), "inflight");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

let artifactReadTurn = 0;
function pinnedReadOptions(artifact, reference = null, options = {}) {
  const selectedReference = reference ?? artifact.references?.find((candidate) => !candidate.revokedAt);
  const version = artifact.versions.find((candidate) => candidate.version === (selectedReference?.pinnedVersion ?? 1));
  return {
    version: version.version,
    contentHash: selectedReference?.pinnedHash ?? version.contentHash,
    referenceId: options.referenceId ?? selectedReference?.referenceId,
    turnExecutionId: options.turnExecutionId ?? `test-turn:${++artifactReadTurn}`,
    ...options
  };
}

test("the database Worker binds Git publication to the admitted event and pinned version", async () => {
  const f = await fixture();
  const service = new AsyncArtifactService({store:projectWorkspaceTestStore(f.store),contentRoot:f.service.contentRoot});
  try {
    await service.initialize({performMaintenance:false});
    execFileSync("git", ["-C", f.workspace, "init", "--quiet"]);
    f.store.createUserMessageDelivery({ deliveryId:"delivery:pinned", messageId:"message:pinned", sessionId:"session:one",
      binding:{bindingId:"binding:pinned",routingVersion:1,providerId:"claude-sdk",providerSessionId:"thread:worker"},
      agentId:f.worker.agentId, source:{type:"desktop"}, text:"我希望 README.md 被 Git 追踪。" });
    const event = f.store.getSessionEvent("user-message:message:pinned");
    const artifact = await f.service.create(managerContext(f), {title:"Spec",content:"pinned"});
    const input = {path:"README.md",version:1,contentHash:artifact.versions[0].contentHash,eventId:event.eventId,sequence:event.sequence};
    const context = {...workerContext(f),turnExecutionId:"delivery:pinned"};
    await assert.rejects(service.promoteToRepository(context, artifact.artifactId, {...input,path:"another.md"}),
      {code:"ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED"});
    await assert.rejects(readFile(join(f.workspace, "another.md")), {code:"ENOENT"});
    const result = await service.promoteToRepository(context, artifact.artifactId, input);
    assert.ok(result.promotionId);
    assert.equal(result.staged, false);
    assert.equal(await readFile(join(f.workspace, input.path),"utf8"), "pinned");
    const logs = f.store.listArtifactAudit("work:one",artifact.artifactId).filter(log=>log.action==="artifact.promoted_to_repository");
    assert.equal(logs.length,1);
  } finally {
    await service.close();
    await f.store.close();
    await rm(f.directory,{recursive:true,force:true});
  }
});

test("promotion records durable exact-path evidence without staging and the Git gate consumes it", async () => {
  const f = await fixture();
  try {
    const root = f.workspace;
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "--quiet");
    const hooks = git("rev-parse", "--git-path", "hooks").trim();
    const originalMarker = join(root, "original-hook-ran");
    await writeFile(join(root, hooks, "pre-commit"), `#!/bin/sh\nprintf ran > '${originalMarker}'\n`, { mode: 0o700 });
    f.store.createUserMessageDelivery({ deliveryId: "delivery:promotion", messageId: "message:promotion", sessionId: "session:one",
      binding: { bindingId: "binding:promotion", routingVersion: 1, providerId: "claude-sdk", providerSessionId: "thread:worker" },
      agentId: f.worker.agentId, source: { type: "desktop" }, text: "我希望 README.md 被 Git 追踪。" });
    const event = f.store.getSessionEvent("user-message:message:promotion");
    const artifact = await f.service.create(managerContext(f), { title: "Spec", content: "approved spec" });
    const input = { path: "README.md", version: 1, contentHash: artifact.versions[0].contentHash, eventId: event.eventId, sequence: event.sequence };
    await assert.rejects(() => f.service.promoteToRepository(workerContext(f), artifact.artifactId, input), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
    const context = { ...workerContext(f), turnExecutionId: "delivery:promotion" };
    await assert.rejects(() => f.service.promoteToRepository(context, artifact.artifactId, { ...input, path: "docs/README.md" }), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
    await assert.rejects(() => f.service.promoteToRepository({ ...context, turnExecutionId: "other-turn" }, artifact.artifactId, input),
      { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", reason: "turn_mismatch" });
    await assert.rejects(() => f.service.promoteToRepository(context, artifact.artifactId, { ...input, version: 99 }),
      { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
    await assert.rejects(readFile(join(root, input.path)), { code: "ENOENT" });
    const receipt = await f.service.promoteToRepository(context, artifact.artifactId, input);
    assert.equal(receipt.staged, false);
    assert.equal(git("ls-files"), "");
    assert.equal(await readFile(join(root, input.path), "utf8"), "approved spec");
    const restarted = new ArtifactService({ store: f.store, contentRoot: f.service.contentRoot });
    git("add", "--", input.path);
    const verifyPromotion = item => restarted.verifyRepositoryPromotion(item);
    assert.equal((await inspectArtifactMarkdownCommit(root, { verifyPromotion })).ok, true);
    await writeFile(join(root, input.path), "unauthorized replacement");
    git("add", "--", input.path);
    assert.equal((await inspectArtifactMarkdownCommit(root, { verifyPromotion })).ok, false);
    const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "promoted");
    await assert.rejects(assertManagedArtifactGitOperation(root, ["commit"], { verifyPromotion }), { code: "GIT_ARTIFACT_POLICY_REJECTED" });
    await writeFile(join(root, input.path), "approved spec");
    git("add", "--", input.path);
    await assertManagedArtifactGitOperation(root, ["commit"], { verifyPromotion });
    commit();
    assert.equal(git("log", "-1", "--format=%s").trim(), "promoted");
    assert.equal(await readFile(originalMarker, "utf8"), "ran");
    await mkdir(join(root, ".corptie"));
    await writeFile(join(root, ".corptie", "ignored.txt"), "ignored");
    assert.equal(git("ls-files", "--", ".corptie"), "");
    await writeFile(join(root, "unapproved.md"), "unapproved");
    git("add", "-N", "--", "unapproved.md");
    assert.doesNotThrow(() => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--no-gpg-sign", "--only", "unapproved.md", "-m", "direct Git remains independent"));
    assert.equal(f.store.listArtifactAudit("work:one", artifact.artifactId).filter(event => event.action === "artifact.promoted_to_repository").length, 1);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a Worktree decision can approve the exact existing Markdown version without a Session turn", async () => {
  const f = await fixture();
  try {
    const root = join(f.directory, "decision-project");
    await mkdir(join(root, "docs"), { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "--quiet");
    const content = "approved from the Worktree panel\n";
    const path = "docs/panel.md";
    await writeFile(join(root, path), content);
    const artifact = await f.service.create(localUserContext, {
      title: "panel.md", content, visibility: "project_private"
    });
    const version = artifact.versions.find((candidate) => candidate.version === artifact.currentVersion);
    const input = {
      repositoryPath: root,
      path,
      version: version.version,
      contentHash: createHash("sha256").update(content).digest("hex"),
      decisionId: "job:one:blocker:one:docs/panel.md:track"
    };

    const receipt = await f.service.promoteExistingRepositoryFileFromUserDecision(
      localUserContext, artifact.artifactId, input
    );
    assert.equal(receipt.idempotentReplay, false);
    const replay = await f.service.promoteExistingRepositoryFileFromUserDecision(
      localUserContext, artifact.artifactId, input
    );
    assert.equal(replay.idempotentReplay, true);
    git("add", "--", path);
    const result = await inspectArtifactMarkdownCommit(root, {
      verifyPromotion: (candidate) => f.service.verifyRepositoryPromotion(candidate)
    });
    assert.equal(result.ok, true);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a graph tracking decision promotes exact receipts only along confirmed same-repository targets before publication", async () => {
  const f = await fixture();
  try {
    const directory = await realpath(f.directory);
    const main = join(directory, "graph-main"), source = join(directory, "graph-source"), unrelated = join(directory, "graph-unrelated");
    await mkdir(main);
    const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(main, "init", "-b", "main"); git(main, "config", "user.name", "Graph"); git(main, "config", "user.email", "graph@example.invalid");
    await writeFile(join(main, "base.txt"), "base\n"); git(main, "add", "base.txt"); git(main, "commit", "-m", "base");
    const base = git(main, "rev-parse", "HEAD");
    git(main, "worktree", "add", "-b", "source", source); git(main, "worktree", "add", "-b", "unrelated", unrelated);
    const content = "exactly approved graph Markdown\n", path = "graph.md";
    await writeFile(join(source, path), content);
    const artifact = await f.service.create(localUserContext, { title: "graph.md", content, visibility: "project_private" });
    const version = artifact.versions[0];
    const identity = await inspectGitWorkspace(main);
    const job = { id: "graph:receipt", repositoryId: identity.repositoryId, status: "paused", phase: "awaiting_commit_policy_resolution",
      details: { plan: { orchestration: { version: 1, steps: [{ sourceWorktreeIds: ["source"], targetWorktreeId: "main" }] }, items: [{ worktreeId: "source", path: source }] },
        graphExecution: { phase: "committing", index: 0, reviewedItems: [{ worktreeId: "source", path: source }, { worktreeId: "main", path: main }, { worktreeId: "unrelated", path: unrelated }] },
        commitPolicyBlocker: { id: "blocker", version: 1, worktreeId: "source", files: [{ path, contentHash: createHash("sha256").update(content).digest("hex") }] } } };
    f.store.getWorktreeIntegrationJob = () => job;
    const decisionId = `${job.id}:blocker:1:${path}:track`;
    const common = { path, version: version.version, contentHash: createHash("sha256").update(content).digest("hex") };
    await f.service.promoteExistingRepositoryFileFromUserDecision(localUserContext, artifact.artifactId, { ...common, repositoryPath: source, decisionId });
    const target = { ...common, repositoryPath: main, sourceRepositoryPath: source, integrationJobId: job.id, decisionId: `${decisionId}:target:${main}` };
    await f.service.promoteExistingRepositoryFileFromUserDecision(localUserContext, artifact.artifactId, target);
    await assert.rejects(() => f.service.promoteExistingRepositoryFileFromUserDecision(localUserContext, artifact.artifactId,
      { ...target, repositoryPath: unrelated, decisionId: `${decisionId}:target:${unrelated}` }), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
    await assert.rejects(() => f.service.promoteExistingRepositoryFileFromUserDecision(localUserContext, artifact.artifactId,
      { ...target, decisionId: "forged" }), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
    git(source, "add", path); git(source, "commit", "-m", "approved graph doc");
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
    await manager.assertIntegrationTreePolicy(main, git(source, "rev-parse", "HEAD"), base);
    assert.equal(git(main, "ls-files", path), "");
    assert.equal(git(main, "rev-parse", "HEAD"), base);
    await writeFile(join(source, path), "changed after consent");
    await assert.rejects(() => f.service.promoteExistingRepositoryFileFromUserDecision(localUserContext, artifact.artifactId, target), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("binary documents export outside projects, materialize inside managed storage, and require exact tracking promotion", async () => {
  const f = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "artifact-document-export-"));
  try {
    const root = f.workspace;
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "--quiet");
    f.store.createWorkspace({ kind: "linkedLocal", ownership: "userManaged", rootPath: root });
    const content = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0xfe]);
    const artifact = await f.service.create(managerContext(f), { title: "Report.pdf", content, mimeType: "application/pdf" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "acceptance_evidence", versionPolicy: "fixed", version: 1 });
    const fixed = { version: 1, contentHash: artifact.versions[0].contentHash, referenceId: reference.referenceId };
    for (const confirmedRepositoryWrite of [false, true]) {
      await assert.rejects(f.service.exportArtifact(localUserContext, artifact.artifactId, { ...fixed, destinationPath: join(root, "outputs", "Report.pdf"), confirmed: true, confirmedRepositoryWrite }), { code: "ARTIFACT_PROJECT_EXPORT_FORBIDDEN" });
    }
    await assert.rejects(f.service.backupProject(localUserContext, { destinationPath: join(root, "outputs", "backup"), confirmed: true }), { code: "ARTIFACT_PROJECT_EXPORT_FORBIDDEN" });
    assert.deepEqual((await readdir(root)).filter(name => name !== ".git"), []);
    const exported = await f.service.exportArtifact(localUserContext, artifact.artifactId, { ...fixed, destinationPath: join(outside, "Report.pdf"), confirmed: true });
    assert.deepEqual(await readFile(exported.destinationPath), content);
    assert.equal(exported.repositoryWrite, false);
    const local = await f.service.materialize(workerContext(f), artifact.artifactId, { ...fixed, path: "artifacts/Report.pdf" });
    assert.deepEqual(await readFile(local.path), content);
    assert.equal(local.gitIgnored, true);
    assert.equal(git("status", "--porcelain"), "");
    f.store.createUserMessageDelivery({ deliveryId: "delivery:pdf-promotion", messageId: "message:pdf-promotion", sessionId: "session:one",
      binding: { bindingId: "binding:pdf-promotion", routingVersion: 1, providerId: "claude-sdk", providerSessionId: "thread:worker" },
      agentId: f.worker.agentId, source: { type: "desktop" }, text: "请将 docs/Report.pdf 纳入版本控制。" });
    const event = f.store.getSessionEvent("user-message:message:pdf-promotion");
    await assert.rejects(f.service.promoteToRepository(workerContext(f), artifact.artifactId, { ...fixed, path: "docs/Report.pdf", eventId: event.eventId, sequence: event.sequence }), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
    const promoted = await f.service.promoteToRepository({ ...workerContext(f), turnExecutionId: "delivery:pdf-promotion" }, artifact.artifactId,
      { ...fixed, path: "docs/Report.pdf", eventId: event.eventId, sequence: event.sequence });
    assert.deepEqual(await readFile(join(root, promoted.path)), content);
    assert.equal(promoted.staged, false);
    assert.equal(git("ls-files"), "");
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

async function materializeFixture(t) {
  const f = await fixture();
  t.after(async () => { f.store.close(); await rm(f.directory, { recursive: true, force: true }); });
  execFileSync("git", ["-C", f.workspace, "init", "--quiet"]);
  const service = new AsyncArtifactService({ store: projectWorkspaceTestStore(f.store), contentRoot: f.service.contentRoot });
  await service.initialize({ performMaintenance: false });
  service.readVersionBytes = () => assert.fail("The entire Artifact must not be read into memory");
  return { f, service, context: workerContext(f) };
}

async function checkWorkingCopy(t, f, api, artifact, name) {
  const baseline = process.memoryUsage().arrayBuffers;
  let peak = baseline;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); }, 2);
  let result;
  try {
    result = await callArtifactDynamicTool(api, { tool: "corptie_artifact_materialize", actorId: f.worker.agentId,
      metadata: { sessionId: "session:one" }, arguments: { artifact_id: artifact.artifactId, version: 1,
        content_hash: artifact.contentHash, path: "artifacts/" + name } });
  } finally { clearInterval(sample); }
  t.diagnostic("materialize bytes=" + artifact.byteLength + " sampled peak ArrayBuffer growth=" + (peak - baseline));
  assert.ok(peak - baseline < 8 * 1024 * 1024);
  assert.equal(result.byteLength, artifact.byteLength);
  assert.equal(result.contentHash, artifact.contentHash);
  assert.equal(result.gitIgnored, true);
  assert.equal(result.gitTracked, false);
  assert.equal(result.storageKey, undefined);
  assert.equal(result.content, undefined);
  assert.equal(result.path, join(await realpath(f.workspace), ".corptie", "artifacts", name));
  const source = join(f.service.contentRoot, f.store.getArtifactVersion(artifact.artifactId, 1).storageKey);
  const copy = await stat(result.path, { bigint: true });
  assert.equal(copy.size, BigInt(artifact.byteLength));
  assert.notEqual(copy.ino, (await stat(source, { bigint: true })).ino);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(result.path)) hash.update(chunk);
  assert.equal(hash.digest("hex"), artifact.contentHash);
  return result.path;
}

test("both materializers stream at and above 16 MiB while Git promotion stays bounded", async t => {
  const { f, service, context } = await materializeFixture(t);
  const limit = 16 * 1024 * 1024;
  for (const size of [limit, limit + 1, 64 * 1024 * 1024]) {
    const name = "data-" + size + ".bin";
    const stage = await service.stageFile(context, name);
    await writeFile(stage.path, "binary sample");
    await truncate(stage.path, size);
    const artifact = await service.create(context, { title: name, stagedFileId: stage.file_id, idempotencyKey: name });
    assert.equal(artifact.byteLength, size);
    await checkWorkingCopy(t, f, size === limit + 1 ? f.service : service, artifact, name);
    if (size > limit) {
      const deliveryId = "delivery:" + name;
      f.store.createUserMessageDelivery({ deliveryId, messageId: "message:" + name, sessionId: "session:one",
        binding: { bindingId: "binding:" + name, routingVersion: 1, providerId: "claude-sdk", providerSessionId: "thread:worker" },
        agentId: f.worker.agentId, source: { type: "desktop" }, text: "请将 " + name + " 纳入版本控制。" });
      const event = f.store.getSessionEvent("user-message:message:" + name);
      const user = { ...context, turnExecutionId: deliveryId };
      const input = { path: name, version: 1, eventId: event.eventId, sequence: event.sequence };
      await assert.rejects(service.promoteToRepository(user, artifact.artifactId, input), { code: "ARTIFACT_EXPORT_LIMIT" });
      await assert.rejects(f.service.promoteToRepository(user, artifact.artifactId, input), { code: "ARTIFACT_PROMOTION_TOO_LARGE" });
    }
  }
  assert.equal(execFileSync("git", ["-C", f.workspace, "status", "--porcelain"], { encoding: "utf8" }), "");
});

test("ffprobe can read a 18023112-byte MP4 working copy", { skip: !process.env.CORPTIE_TEST_MEDIA }, async t => {
  const { f, service, context } = await materializeFixture(t);
  const name = "clip.mp4";
  const stage = await service.stageFile(context, name);
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=64x64",
    "-frames:v", "1", "-c:v", "mpeg4", "-y", stage.path]);
  // A legal free-space box keeps the sample decodable at the reported size.
  const bytes = 18023112;
  const padding = Buffer.alloc(8);
  padding.writeUInt32BE(bytes - (await stat(stage.path)).size);
  padding.write("free", 4);
  const handle = await open(stage.path, "a");
  try { await handle.writeFile(padding); await handle.truncate(bytes); }
  finally { await handle.close(); }
  const artifact = await service.create(context, { title: name, stagedFileId: stage.file_id, idempotencyKey: name });
  assert.equal(artifact.byteLength, bytes);
  const path = await checkWorkingCopy(t, f, service, artifact, name);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height",
    "-of", "json", path], { encoding: "utf8" }));
  assert.deepEqual(probe.streams[0], { codec_name: "mpeg4", width: 64, height: 64 });
  t.diagnostic("ffprobe " + JSON.stringify(probe.streams[0]));
});

test("materialization checks integrity and live authority before publication, and never replaces a racing target", async t => {
  const { f, service, context } = await materializeFixture(t);
  const artifact = await f.service.create(managerContext(f), { title: "Sample", content: "original" });
  const input = { version: 1, path: "artifacts/test.bin" };
  const destination = join(f.workspace, ".corptie", input.path);
  const directory = dirname(destination);
  await assert.rejects(service.materialize(context, artifact.artifactId, { path: input.path }), { code: "ARTIFACT_INVALID_INPUT" });
  await assert.rejects(service.materialize(outsiderContext(f), artifact.artifactId, input), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(callArtifactDynamicTool(service, { tool: "corptie_artifact_materialize", actorId: f.worker.agentId,
    metadata: { sessionId: "session:one" }, arguments: { artifact_id: artifact.artifactId, version: 1,
      path: input.path, content_hash: "0".repeat(64) } }), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  assert.deepEqual(await readdir(directory), []);
  const onPublish = action => {
    let calls = 0;
    return service.materialize({ ...context, revalidateUser: async () => {
      if (++calls === 2) {
        await assert.rejects(stat(destination), { code: "ENOENT" });
        await action();
      }
    } }, artifact.artifactId, input);
  };
  await assert.rejects(onPublish(() => { throw Object.assign(new Error("revoked"), { code: "ARTIFACT_READ_FORBIDDEN" }); }),
    { code: "ARTIFACT_READ_FORBIDDEN" });
  assert.deepEqual(await readdir(directory), []);
  if (process.platform !== "win32") {
    await symlink(f.directory, join(directory, "escape"));
    await assert.rejects(service.materialize(context, artifact.artifactId, { version: 1, path: "artifacts/escape/out.bin" }),
      { code: "ARTIFACT_PATH_UNSAFE" });
    await assert.rejects(stat(join(f.directory, "out.bin")), { code: "ENOENT" });
    await unlink(join(directory, "escape"));
    const moved = directory + "-moved";
    await assert.rejects(onPublish(async () => { await rename(directory, moved); await mkdir(directory); }), { code: "ARTIFACT_PATH_UNSAFE" });
    assert.deepEqual(await readdir(moved), []);
  }
  await assert.rejects(onPublish(() => writeFile(destination, "other file")), { code: "ARTIFACT_DESTINATION_EXISTS" });
  assert.equal(await readFile(destination, "utf8"), "other file");
  assert.deepEqual(await readdir(directory), ["test.bin"]);
  assert.equal(f.store.listArtifactAudit("work:one", artifact.artifactId).filter(event => event.action === "artifact.materialized").length, 0);
  const source = join(f.service.contentRoot, artifact.versions[0].storageKey);
  await truncate(source, 3);
  await assert.rejects(service.materialize(context, artifact.artifactId, { version: 1, path: "artifacts/short.bin" }),
    { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  assert.deepEqual(await readdir(directory), ["test.bin"]);
});

test("a partial write followed by ENOSPC leaves no named copy or temporary file", async t => {
  const { f } = await materializeFixture(t);
  const state = await ensureRepositoryLocalState(await realpath(f.workspace), { scope: "worktreeLocal" });
  await assert.rejects(safeFiles().streamLocalStateFile(state.root, "artifacts/test.bin", state.nativeReceipt, async fd => {
    writeSync(fd, "partial");
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  }), { code: "ENOSPC" });
  assert.deepEqual(await readdir(join(f.workspace, ".corptie", "artifacts")), []);
});

test("materialization binds the Session workspace, verifies fixed content and leaves Git untouched", async () => {
  const f = await fixture();
  try {
    const root = f.workspace;
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "--quiet");
    const artifact = await f.service.create(managerContext(f), { title: "Materialize", content: "fixed body" });
    const input = { version: 1, contentHash: artifact.versions[0].contentHash, path: "artifacts/report.md" };
    await assert.rejects(() => f.service.materialize(workerContext(f), artifact.artifactId, { ...input, version: 99 }), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
    for (const path of ["../escape.md", "/tmp/escape.md", "a/../../escape.md", ".git/config", ".gitignore", "report.pdf", "outputs/report.pdf", "runtime/report.pdf", "artifacts", "artifacts/"]) {
      await assert.rejects(() => f.service.materialize(workerContext(f), artifact.artifactId, { ...input, path }), { code: "ARTIFACT_PATH_INVALID" });
    }
    const result = await callArtifactDynamicTool(f.service, { tool: "corptie_artifact_materialize", actorId: f.worker.agentId,
      metadata: { sessionId: "session:one" }, arguments: { artifact_id: artifact.artifactId, version: 1, content_hash: input.contentHash, path: input.path } });
    assert.equal(await readFile(result.path, "utf8"), "fixed body");
    assert.equal(result.gitIgnored, true);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("ls-files"), "");
    await assert.rejects(() => f.service.materialize(workerContext(f), artifact.artifactId, input), /ARTIFACT_DESTINATION_EXISTS/);
    assert.equal(f.store.listArtifactAudit("work:one", artifact.artifactId).filter(event => event.action === "artifact.materialized").length, 1);
    git("add", "--force", ".corptie/artifacts/report.md");
    await assert.rejects(() => f.service.materialize(workerContext(f), artifact.artifactId, { ...input, path: "artifacts/another.md" }), { code: "ARTIFACT_CORPTIE_TRACKED" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Session ownership migration preserves populated legacy versions, references, audits and schema dependents", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Legacy", content: "historical v1" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "implementation_spec", versionPolicy: "fixed", version: 1
    });
    await f.service.publishVersion(managerContext(f), artifact.artifactId, { content: "historical v2" });
    const tables = ["artifacts", "artifact_references", "artifact_audit_events"];
    const snapshot = () => Object.fromEntries([...tables, "artifact_versions"].map(table => [table, f.store.selectAll(`SELECT * FROM ${table}`)]));
    const before = snapshot();
    const dependents = f.store.selectAll("SELECT name, sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name IN ('artifacts','artifact_references','artifact_audit_events') AND sql IS NOT NULL ORDER BY name");
    // The pre-v49 schema did not have this external trigger on logical_sessions.
    const ownerGuard = f.store.selectOne("SELECT sql FROM sqlite_schema WHERE name='session_private_artifact_owner'").sql;
    f.store.db.run("DROP TRIGGER session_private_artifact_owner");
    f.store.db.run("PRAGMA foreign_keys=OFF");
    for (const table of tables) {
      const schema = f.store.selectOne("SELECT sql FROM sqlite_master WHERE name=?", [table]).sql;
      const objects = f.store.selectAll("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL", [table]);
      const legacy = `${table}_legacy_test`;
      f.store.db.run(schema.replace(new RegExp(`CREATE TABLE [\"\\x60]?${table}[\"\\x60]?`, "i"), `CREATE TABLE ${legacy}`).replace(/\bproject_id\s+TEXT\b/i, "project_id TEXT NOT NULL"));
      f.store.db.run(`INSERT INTO ${legacy} SELECT * FROM ${table}`);
      f.store.db.run(`DROP TABLE ${table}`);
      f.store.db.run(`ALTER TABLE ${legacy} RENAME TO ${table}`);
      for (const object of objects) f.store.db.run(object.sql);
      assert.equal(f.store.selectAll(`PRAGMA table_info(${table})`).find(column => column.name === "project_id").notnull, 1);
    }
    f.store.db.run("UPDATE artifacts SET project_id='work:missing-legacy' WHERE artifact_id=?", [artifact.artifactId]);
    f.store.db.run("PRAGMA foreign_keys=ON");
    const invalid = snapshot();
    assert.throws(() => f.store.migrateSessionOwnedArtifacts(), /foreign key failure/);
    assert.deepEqual(snapshot(), invalid);
    assert.equal(f.store.selectOne("PRAGMA foreign_keys").foreign_keys, 1);
    for (const table of tables) assert.equal(f.store.selectAll(`PRAGMA table_info(${table})`).find(column => column.name === "project_id").notnull, 1);
    f.store.db.run("UPDATE artifacts SET project_id='work:one' WHERE artifact_id=?", [artifact.artifactId]);
    f.store.migrateSessionOwnedArtifacts();
    f.store.db.run(ownerGuard);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(f.store.selectAll("SELECT name, sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name IN ('artifacts','artifact_references','artifact_audit_events') AND sql IS NOT NULL ORDER BY name"), dependents);
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
    for (const table of tables) assert.equal(f.store.selectAll(`PRAGMA table_info(${table})`).find(column => column.name === "project_id").notnull, 0);
    assert.equal((await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference))).content, "historical v1");
    const after = snapshot();
    f.store.migrateSessionOwnedArtifacts();
    assert.deepEqual(snapshot(), after);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("assistantChat owns private Artifacts without a Project and cannot borrow another Session grant", async () => {
  const f = await fixture();
  try {
    for (const id of ["chat:a", "chat:b"]) f.store.upsertSession({ id, title: id, provider: "codex-app-server", status: "running", sessionKind: "assistantChat", agentId: f.manager.agentId });
    for (const id of ["chat:a", "chat:b"]) attachRoute(f.store, f.workspace, id);
    const a = { actorId: f.manager.agentId, sessionId: "chat:a" };
    const b = { actorId: f.manager.agentId, sessionId: "chat:b" };
    const created = await f.service.create(a, { title: "Chat notes", content: "private ownership", idempotencyKey: "chat-create" });
    assert.equal(created.projectId, null);
    assert.equal(created.scope, "session");
    assert.equal(created.boundSessionId, "chat:a");
    assert.equal((await f.service.create(a, { title: "Chat notes", content: "private ownership", idempotencyKey: "chat-create" })).artifactId, created.artifactId);
    await assert.rejects(f.service.get(b, created.artifactId, pinnedReadOptions(created)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(f.service.get(workerContext(f), created.artifactId, pinnedReadOptions(created)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const ownReference = f.service.createReference(a, created.artifactId, { sessionId: "chat:a", relation: "research_evidence" });
    assert.throws(() => f.service.revokeReference(b, ownReference.referenceId, "claim"), { code: "ARTIFACT_REFERENCE_READ_ONLY" });
    assert.ok(f.service.revokeReference(a, ownReference.referenceId, "organized elsewhere").revokedAt);
    const projectArtifact = await f.service.create(managerContext(f), { title: "Project read", content: "shared read" });
    assert.throws(() => f.service.createReference(a, projectArtifact.artifactId, { sessionId: "chat:a", relation: "research_evidence" }),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(() => f.service.updateMetadata(b, created.artifactId, { title: "forbidden" }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    assert.equal((await f.service.updateMetadata(a, created.artifactId, { title: "Updated" })).title, "Updated");
    const patched = await f.service.patch(a, created.artifactId, { version: 1, contentHash: created.versions[0].contentHash, idempotencyKey: "chat-patch", edits: [{ oldText: "private", newText: "session" }] });
    assert.equal(patched.version, 2);
    assert.ok(f.store.listArtifactAudit(null, created.artifactId).some(event => event.action === "artifact.patched"));
    assert.equal(f.store.listArtifactAudit("work:one", created.artifactId).length, 0);
    f.service.revokeArtifact(a, created.artifactId, "test deletion");
    f.service.restoreArtifact(a, created.artifactId);
    await assert.rejects(() => f.service.create(a, { title: "bad", scope: "project", idempotencyKey: "bad" }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    f.store.migrateSessionOwnedArtifacts();
    assert.equal(f.store.getArtifact(created.artifactId).currentVersion, 2);
    assert.equal(f.store.selectAll("PRAGMA foreign_key_check(artifacts)").length, 0);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Artifact patch is compact, fixed-base, durable, and rejects drift or ambiguous edits", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Patch", content: "alpha\nbeta\n", scope: "project" });
    const input = { version: 1, contentHash: artifact.versions[0].contentHash,
      idempotencyKey: "patch:one", edits: [{ oldText: "alpha", newText: "gamma" }] };
    const first = await f.service.patch(managerContext(f), artifact.artifactId, input);
    assert.equal(first.version, 2);
    const read = await f.service.get(workerContext(f), artifact.artifactId, { version: first.version,
      contentHash: first.contentHash, turnExecutionId: "patch:read" });
    assert.equal(read.content, "gamma\nbeta\n");
    const restarted = new ArtifactService({ store: f.store, contentRoot: join(f.directory, "data", "artifacts") });
    await restarted.initialize();
    assert.equal((await restarted.patch(managerContext(f), artifact.artifactId, input)).idempotentReplay, true);
    await assert.rejects(() => f.service.patch(managerContext(f), artifact.artifactId, { ...input, edits: [{ oldText: "alpha", newText: "wrong" }] }), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => f.service.patch(managerContext(f), artifact.artifactId, { ...input, idempotencyKey: "stale" }), { code: "ARTIFACT_PATCH_CONFLICT" });
    await assert.rejects(() => f.service.patch(managerContext(f), artifact.artifactId, { ...input, version: 2, contentHash: first.contentHash, idempotencyKey: "ambiguous", edits: [{ oldText: "a", newText: "z" }] }), { code: "ARTIFACT_PATCH_AMBIGUOUS" });
    const next = { version: 2, contentHash: first.contentHash, idempotencyKey: "race", edits: [{ oldText: "beta", newText: "delta" }] };
    const results = await Promise.all([f.service.patch(managerContext(f), artifact.artifactId, next), restarted.patch(managerContext(f), artifact.artifactId, next)]);
    assert.ok(results.every(result => result.version === 3));
    assert.equal(f.store.getArtifact(artifact.artifactId).currentVersion, 3);
    assert.equal(f.store.listArtifactAudit("work:one", artifact.artifactId).filter(row => row.action === "artifact.patched").length, 2);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker patch repins its own projection and rejects another TaskSession's private Artifact", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create(workerContext(f), { title: "Private", content: "old", idempotencyKey: "private:create" });
    const artifact = created.artifact ?? created;
    const version = artifact.versions?.[0] ?? f.store.getArtifactVersion(artifact.artifactId, 1);
    const input = { version: 1, contentHash: version.contentHash, idempotencyKey: "private:patch", edits: [{ oldText: "old", newText: "new" }] };
    await assert.rejects(() => f.service.patch(peerContext(f), artifact.artifactId, input), { code: "ARTIFACT_READ_ONLY" });
    const result = await f.service.patch(workerContext(f), artifact.artifactId, input);
    assert.equal(result.version, 2);
    assert.ok(f.store.listArtifactReferences({ artifactId: artifact.artifactId }).some(ref => ref.pinnedVersion === 2));
    assert.equal((await f.service.patch(workerContext(f), artifact.artifactId, input)).idempotentReplay, true);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("ownership transfer preserves immutable content and requires write access to both scopes", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create(workerContext(f), { title: "Ownership", content: "fixed", idempotencyKey: "ownership:create" });
    const id = created.artifactId;
    const version = f.store.getArtifactVersion(id, 1);
    await assert.rejects(() => f.service.create(managerContext(f), {
      title: "Forbidden private creation", visibility: "session_private", boundSessionId: "session:one", content: "forbidden"
    }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    await assert.rejects(() => f.service.publishAndRepin(managerContext(f), id, { logicalSessionId: "session:one", sessionId: "session:one", content: "forbidden" }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const input = { scope: "project", expectedResourceVersion: f.store.getArtifact(id).resourceVersion, idempotencyKey: "ownership:share" };
    await assert.rejects(() => f.service.transferOwnership(peerContext(f), id, input), { code: "ARTIFACT_READ_ONLY" });
    await assert.rejects(() => f.service.transferOwnership(managerContext(f), id, input), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const shared = await f.service.transferOwnership(workerContext(f), id, input);
    assert.equal(shared.scope, "project");
    assert.equal((await f.service.transferOwnership(workerContext(f), id, input)).idempotentReplay, true);
    await assert.rejects(() => f.service.transferOwnership(workerContext(f), id, { ...input, scope: "session" }), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => f.service.transferOwnership(workerContext(f), id, { ...input, idempotencyKey: "stale" }), { code: "ARTIFACT_RESOURCE_VERSION_CONFLICT" });
    await f.service.updateMetadata(peerContext(f), id, { title: "Shared edit" });
    const back = { scope: "session", expectedResourceVersion: f.store.getArtifact(id).resourceVersion, idempotencyKey: "ownership:private" };
    await assert.rejects(() => f.service.transferOwnership(workerContext(f), id, { ...back, sessionId: "session:peer-owner" }), { code: "ARTIFACT_READ_ONLY" });
    assert.equal((await f.service.transferOwnership(workerContext(f), id, back)).sessionId, "session:one");
    await assert.rejects(() => f.service.updateMetadata(peerContext(f), id, { title: "Denied" }), { code: "ARTIFACT_READ_ONLY" });
    const transferred = f.store.getArtifactVersion(id, 1);
    assert.deepEqual({ ...transferred, storageKey: version.storageKey }, version);
    assert.match(transferred.storageKey, /\/sessions\/[^/]+--s_one\/artifacts\/Ownership--a_/u);
    assert.equal(f.store.listArtifactAudit("work:one", id).filter(row => row.action === "artifact.ownership_changed").length, 2);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("private handoff remains pinned across ownership changes and revokes independently", async () => {
  const f = await fixture();
  try {
    const file = await f.service.create(workerContext(f), {
      title: "Handoff", content: "visible v1", idempotencyKey: "handoff-private"
    });
    const id = file.artifactId;
    await assert.rejects(f.service.backupProject(managerContext(f), {
      destinationPath: join(f.directory, "peer-private-backup"), confirmed: true
    }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const grant = f.service.createReference(localUserContext, id, {
      logicalSessionId: "session:peer-owner", relation: "handoff", version: 1, versionPolicy: "fixed"
    });
    assert.equal(grant.sessionId, "session:peer-owner");
    const read = (version, referenceId) => f.service.get(peerContext(f), id, {
      version, referenceId, turnExecutionId: "turn:handoff"
    });
    await f.service.publishVersion(localUserContext, id, { content: "private v2" });
    assert.equal((await read(1, grant.referenceId)).content, "visible v1");
    await assert.rejects(read(2, grant.referenceId), { code: "ARTIFACT_VERSION_NOT_PINNED" });
    await assert.rejects(read(2), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const target = await f.service.transferOwnership(localUserContext, id, {
      scope: "session", logicalSessionId: "session:manager", expectedResourceVersion: f.store.getArtifact(id).resourceVersion,
      idempotencyKey: "handoff-owner"
    });
    assert.equal(target.sessionId, "session:manager");
    const replay = await read(1, grant.referenceId);
    assert.equal(replay.content, "visible v1");
    assert.equal(replay.turnBudget.uniquePagesUsed, 1);
    await assert.rejects(f.service.get(workerContext(f), id, { version: 2, turnExecutionId: "turn:old" }),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const other = f.service.createReference(localUserContext, id, {
      logicalSessionId: "session:peer-owner", relation: "test_plan", version: 1
    });
    f.service.revokeReference(localUserContext, grant.referenceId, "withdraw");
    await assert.rejects(read(1, grant.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.equal((await read(1, other.referenceId)).content, "visible v1");
    f.service.revokeReference(localUserContext, other.referenceId, "withdraw");
    await assert.rejects(read(1), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.equal((await f.service.get(managerContext(f), id, { version: 2, turnExecutionId: "turn:owner" })).content, "private v2");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a reservation never claims historical private files or reactivates an old audience", async () => {
  const f = await fixture();
  try {
    const workerSessionId = "session:reserved";
    f.store.createWorkerSession({ id: workerSessionId, title: "Reserved", projectId: "work:one", mainAgentId: f.worker.agentId });
    const { artifactId } = await f.service.create(workerContext(f), {
      title: "Historical", content: "fixed v1", idempotencyKey: "historical-private"
    });
    const grant = relation => f.service.createReference(localUserContext, artifactId, {
      workerSessionId: "session:peer-owner", relation, version: 1
    });
    const active = grant("handoff");
    const withdrawn = f.service.revokeReference(localUserContext, grant("test_plan").referenceId, "withdrawn");
    await f.service.publishVersion(localUserContext, artifactId, { content: "private v2" });
    const stored = f.store.getArtifactVersion(artifactId, 1);
    // An unresolved historical owner has no projection. Its creator and its
    // independently granted readers must not become the replacement owner.
    f.store.updateArtifact(artifactId, { boundSessionId: null });
    const original = f.store.getArtifact(artifactId);
    assert.deepEqual(f.service.listForSession(localUserContext, null, workerSessionId), []);
    assert.deepEqual(f.service.listForWorkerSession(localUserContext, workerSessionId), []);
    assert.deepEqual(f.store.resourceArtifactPage({ projectId: "work:one", workerSessionId }), []);
    const catalog = new ClientResourceDatabase(f.store, true);
    assert.equal(catalog.list(new URLSearchParams({ projectId: "work:one" })).counts.all, 0);
    assert.throws(() => catalog.detail(artifactId, 1, active.referenceId), { code: "RESOURCE_NOT_FOUND" });
    for (const sourceSessionId of [workerSessionId, "session:one", "session:peer-owner"])
      assert.deepEqual(catalog.list(new URLSearchParams({ sourceSessionId })).items, []);
    const inspector = new ClientInspectorAPI({ artifacts: f.service, databaseStore: createClientInspectorDatabase(f.store) });
    const inspect = (session, resource, input) => inspector.read({ deviceId: "mobile" }, session, resource, input);
    const peer = "session:peer-owner";
    const cards = await inspect(peer, "artifacts", { offset: 0 });
    assert.equal(cards.items.length, 1);
    const card = cards.items[0];
    assert.equal(card.currentVersion, 1);
    assert.equal(card.previewByteLength, stored.byteLength);
    assert.deepEqual(card.versions.map(v => v.version), [1]);
    assert.deepEqual(card.references.map(r => r.referenceId), [active.referenceId]);
    const pin = { id: artifactId, referenceId: active.referenceId, version: 1, readId: "historical-pin" };
    assert.equal((await inspect(peer, "artifact", pin)).content, "fixed v1");
    await assert.rejects(inspect(peer, "artifact", { ...pin, version: 2 }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
    await assert.rejects(inspect(peer, "artifact", { ...pin, referenceId: withdrawn.referenceId }),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(inspect("session:one", "artifact", pin), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(inspect(workerSessionId, "artifact", pin), { code: "SESSION_NOT_FOUND" });
    assert.deepEqual(f.store.listArtifactReferences({ sessionId: null }), []);
    assert.equal(f.store.countArtifactsByProject("work:one"), 0);
    assert.deepEqual(f.service.list(localUserContext, { currentProjectOnly: true }), []);
    await assert.rejects(f.service.transferOwnership(localUserContext, artifactId, {
      scope: "project", expectedResourceVersion: original.resourceVersion, idempotencyKey: "no-promotion"
    }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const read = (actor, referenceId, version = 1) => f.service.get(actor, artifactId, {
      referenceId, version, turnExecutionId: "turn:historical-private"
    });
    assert.equal((await read(peerContext(f), active.referenceId)).content, "fixed v1");
    await assert.rejects(read(peerContext(f), active.referenceId, 2), { code: "ARTIFACT_VERSION_NOT_PINNED" });
    await assert.rejects(read(peerContext(f), withdrawn.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(read(managerContext(f), active.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(read(localUserContext, active.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.deepEqual(f.store.getArtifact(artifactId), original);
    assert.deepEqual(f.store.getArtifactReference(withdrawn.referenceId), withdrawn);
    assert.deepEqual(f.store.getArtifactVersion(artifactId, 1), stored);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a missing projection leaves historical latest-approved pins and revocations intact", async () => {
  const f = await fixture();
  try {
    const { artifactId } = await f.service.create(managerContext(f), { title: "Reference history", content: "v1" });
    const create = relation => f.service.createReference(managerContext(f), artifactId, {
      workerSessionId: "session:one", relation, versionPolicy: "latest_approved"
    });
    const active = f.store.getArtifactReference(create("handoff").referenceId);
    const revoked = f.service.revokeReference(managerContext(f), create("test_plan").referenceId, "withdrawn");
    retireWorkerFixture(f.store, "session:one");
    const published = await f.service.publishVersion(managerContext(f), artifactId, { content: "v2" });
    assert.deepEqual(published.affected, []);
    assert.deepEqual(f.store.getArtifactReference(active.referenceId), active);
    assert.deepEqual(f.store.getArtifactReference(revoked.referenceId), revoked);
    assert.equal(f.store.countArtifactsReferencedByWorkerSession("session:one"), 0);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Task deletion removes exclusive files, promotes or retains bound Artifacts explicitly", async () => {
  const f = await fixture();
  try {
    const revoked = await f.service.create(workerContext(f), {
      title: "Delete with Task", content: "delete", visibility: "session_private",
      idempotencyKey: "task-delete-artifact-delete"
    });
    for (const context of [workerContext(f), peerContext(f), managerContext(f)]) {
      await assert.rejects(f.service.disposeBoundArtifactsForWorkerSessionDeletion(context, "session:one", "delete"),
        { code: "TASK_DELETE_FORBIDDEN" });
    }
    const path = join(f.service.contentRoot,revoked.versions[0].storageKey);
    assert.equal(await readFile(path,"utf8"),"delete");
    const kept = await f.service.create(workerContext(f), {title:"Kept",visibility:"session_private",content:"pinned",idempotencyKey:"delete-keep"});
    const shared = await f.service.create(workerContext(f), {title:"Shared",visibility:"session_private",content:"shared",idempotencyKey:"delete-shared"});
    const original = await f.service.create(localUserContext, {title:"Original",scope:"session",boundSessionId:"session:one",
      visibility:"session_private",content:"original"});
    f.store.records.artifactRetention.savePins("keep","user","","work:one",[{artifactId:kept.artifactId,version:1}]);
    f.store.records.artifactRetention.savePins("message","session:peer-owner","msg","work:one",[{artifactId:shared.artifactId,version:1}]);
    const result = await f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "delete");
    assert.deepEqual(result.artifactIds,[revoked.artifactId]);
    assert.ok(!f.store.getArtifact(revoked.artifactId));
    await assert.rejects(readFile(path), {code:"ENOENT"});
    for (const artifact of [kept,shared,original]) {
      assert.equal(f.store.getArtifact(artifact.artifactId).visibility,"session_private");
      assert.ok((await readFile(join(f.service.contentRoot,artifact.versions[0].storageKey))).length);
    }
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);

    const promoted = await f.service.create(workerContext(f), {
      title: "Promote with Task", content: "promote", visibility: "session_private",
      idempotencyKey: "task-delete-artifact-promote"
    });
    await f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "project");
    const promotedRecord = f.store.getArtifact(promoted.artifactId);
    assert.equal(promotedRecord.visibility, "project_private");
    assert.equal(promotedRecord.scope, "project");
    assert.equal(promotedRecord.boundSessionId, null);

    const retained = await f.service.create(workerContext(f), {
      title: "Retain with Task", content: "retain", visibility: "session_private",
      idempotencyKey: "task-delete-artifact-retain"
    });
    await f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "retain");
    assert.equal(f.store.getArtifact(retained.artifactId).boundSessionId, "session:one");
    assert.equal(f.store.getArtifact(retained.artifactId).status, "active");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

for (const partial of ["none", "legacy", "interrupted"]) test(`Task disposal isolates same-version Artifact operations (${partial})`, async () => {
  const f = await fixture();
  try {
    const artifacts = [];
    for (let i = 0; i < 3; i++) artifacts.push(await f.service.create(workerContext(f), {
      title: `Report ${i}`, content: `evidence ${i}`,
      visibility: "session_private", idempotencyKey: `disposal-report-${i}`
    }));
    const ids = artifacts.map(a => a.artifactId);
    const version = f.store.getArtifact(ids[0]).resourceVersion;
    assert.ok(ids.every(id => f.store.getArtifact(id).resourceVersion === version));
    if (partial === "legacy") {
      // Reproduce the already-committed first transfer from the old colliding key.
      await f.service.transferOwnership(localUserContext, ids[0], {
        scope: "project", expectedResourceVersion: version,
        idempotencyKey: `task-deletion:session:one:${version}`
      });
    }
    if (partial === "interrupted") {
      const transfer = f.service.transferOwnership.bind(f.service);
      let calls = 0;
      f.service.transferOwnership = (...args) => {
        if (++calls === 2) throw Object.assign(new Error("temporary failure"), { code: "TEST_INTERRUPTED" });
        return transfer(...args);
      };
      await assert.rejects(f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "project"), { code: "TEST_INTERRUPTED" });
      f.service.transferOwnership = transfer;
    }
    await f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "project");
    assert.deepEqual(await f.service.disposeBoundArtifactsForWorkerSessionDeletion(localUserContext, "session:one", "project"), { disposition: "project", artifactIds: [] });
    for (const id of ids) {
      assert.equal(f.store.getArtifact(id).scope, "project");
      assert.equal(f.store.getArtifact(id).boundSessionId, null);
      assert.equal(f.store.listArtifactAudit("work:one", id).filter(a => a.action === "artifact.ownership_changed").length, 1);
      assert.equal((await f.service.verifyIntegrity(id)).ok, true);
    }
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Project private content is hashed, atomically stored outside repositories, paged, and usage-audited", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Implementation", summary: "Private design", visibility: "project_private", content: "secret specification" });
    assert.equal(artifact.currentVersion, 1);
    assert.equal(artifact.versions[0].contentHash, undefined);
    assert.match(artifact.versions[0].storageKey, /^projects\/One--p_one\/artifacts\/Implementation--a_[^/]+\/versions\/v000001\/Implementation.md$/u);
    const stored = await readFile(join(f.directory, "data", "artifacts", artifact.versions[0].storageKey), "utf8");
    assert.equal(stored, "secret specification");
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      sessionId: "session:manager", relation: "implementation_spec"
    });
    const page = await f.service.get(managerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      referenceId: reference.referenceId, limit: 6
    }));
    assert.equal(page.content, "secret");
    assert.equal(page.range.nextOffset, 6);
    assert.equal(f.store.selectOne("SELECT operation FROM artifact_usage_events").operation, "get");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Artifact and Reference writes participate in the durable State invalidation stream", async () => {
  const f = await fixture();
  try {
    let dirtyNotifications = 0;
    f.store.setStateDirtyListener(() => { dirtyNotifications += 1; });
    const before = f.store.stateRevision();
    const artifact = await f.service.create(managerContext(f), {
      title: "Live cache spec", visibility: "project_private", content: "v1"
    });
    f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "implementation_spec", versionPolicy: "fixed"
    });

    const invalidations = f.store.stateChangesAfter(before).filter((change) => (
      change.entityType === "artifact" && change.entityId === artifact.artifactId
    ));
    assert.ok(invalidations.length >= 3, "Artifact row, version, and Reference must all invalidate clients");
    assert.ok(invalidations.every((change) => change.operation === "upsert"));
    assert.equal(dirtyNotifications, 2, "create and Reference commits must each wake State SSE delivery");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Benchmark pinned evidence performs one complete authority read with fixed Reference provenance", async () => {
  const f = await fixture();
  try {
    const content = "完整 fixed implementation specification 🧪";
    const artifact = await f.service.create(managerContext(f), { title: "Fixed spec", visibility: "project_private", content, approvalStatus: "approved" });
    f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "implementation_spec", required: true, versionPolicy: "fixed", version: 1 });
    const evidence = await f.service.readPinnedEvidence(workerContext(f), artifact.artifactId, { version: 1 });
    assert.equal(evidence.content, content);
    assert.equal(evidence.byteLength, Buffer.byteLength(content));
    assert.equal(evidence.contentHash, createHash("sha256").update(content).digest("hex"));
    assert.equal(evidence.approvalStatus, "approved");
    assert.equal(evidence.relation, "implementation_spec");
    assert.equal(evidence.versionPolicy, "fixed");
    assert.match(evidence.readReceiptId, /^artifact_usage:/);
    assert.deepEqual(f.store.selectOne("SELECT byte_offset, byte_length, operation FROM artifact_usage_events WHERE usage_id=?", [evidence.readReceiptId]), { byte_offset: 0, byte_length: Buffer.byteLength(content), operation: "get" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("direct desktop access checks the version, hash and live user scope without creating a reference", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); });
  const content = "no session attachment";
  const artifact = await f.service.create(localUserContext, { title: "Notes", content });
  const id = artifact.artifactId;
  const contentHash = createHash("sha256").update(content).digest("hex");
  const receipt = await f.service.localFile(localUserContext, id, { version: 1, contentHash });
  assert.equal(receipt.contentHash, contentHash);
  assert.equal(receipt.referenceId, null);
  assert.deepEqual(f.store.listArtifactReferences({ artifactId: id }), []);
  await assert.rejects(f.service.localFile(localUserContext, id, {}), { code: "ARTIFACT_INVALID_INPUT" });
  await assert.rejects(f.service.localFile(localUserContext, id, { version: 2 }), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  await assert.rejects(f.service.localFile(localUserContext, id, { version: 1, contentHash: "0".repeat(64) }),
    { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  for (const referenceId of ["", "artifact_reference:absent"]) {
    await assert.rejects(f.service.localFile(localUserContext, id, { version: 1, referenceId }),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  }
  for (const context of [workerContext(f), { ...localUserContext, projectId: "work:two" }]) {
    await assert.rejects(f.service.localFile(context, id, { version: 1 }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  }
  let checks = 0;
  const context = { ...localUserContext, revalidateUser() {
    if (++checks === 2) f.service.revokeArtifact(localUserContext, id, "revoked while opening");
  } };
  await assert.rejects(f.service.localFile(context, id, { version: 1 }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});

test("local file lookup reuses the stored Artifact object without reading or materializing another file", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), {
      title: "Implementation Notes",
      visibility: "project_private",
      content: "# Existing content",
      mimeType: "text/markdown"
    });
    await assert.rejects(
      () => f.service.localFile(managerContext(f), artifact.artifactId, {
        version: 1, contentHash: artifact.versions[0].contentHash
      }),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" }
    );
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "implementation_spec", versionPolicy: "fixed", version: 1
    });
    const localOptions = {
      version: 1, contentHash: artifact.versions[0].contentHash, referenceId: reference.referenceId
    };
    const objectsDirectory = dirname(join(f.service.contentRoot, artifact.versions[0].storageKey));
    const before = await readdir(objectsDirectory);

    await assert.rejects(f.service.localFile(managerContext(f), artifact.artifactId, localOptions),
      { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const receipt = await f.service.localFile(workerContext(f), artifact.artifactId, localOptions);
    const after = await readdir(objectsDirectory);

    assert.equal(receipt.path, join(f.directory, "data", "artifacts", artifact.versions[0].storageKey));
    assert.equal(receipt.suggestedFilename, "Implementation Notes.md");
    assert.equal(receipt.mimeType, "text/markdown");
    assert.deepEqual(after, before);

    await chmod(receipt.path, 0o000);
    await assert.rejects(
      () => f.service.localFile(workerContext(f), artifact.artifactId, localOptions),
      { code: "ARTIFACT_LOCAL_FILE_PERMISSION_DENIED" }
    );
    await chmod(receipt.path, 0o600);
    await unlink(receipt.path);
    await assert.rejects(
      () => f.service.localFile(workerContext(f), artifact.artifactId, localOptions),
      { code: "ARTIFACT_LOCAL_FILE_NOT_FOUND" }
    );

    const trackedDirectory = await f.service.create(managerContext(f), {
      title: "Invalid tracked path",
      visibility: "repository_tracked",
      repositoryLocator: f.directory,
      confirmedRepositoryTracked: true
    });
    const trackedReference = f.service.createReference(managerContext(f), trackedDirectory.artifactId, {
      workerSessionId: "session:one", relation: "implementation_spec", versionPolicy: "fixed", version: 1
    });
    await assert.rejects(
      () => f.service.localFile(workerContext(f), trackedDirectory.artifactId, {
        version: 1,
        contentHash: trackedDirectory.versions[0].contentHash,
        referenceId: trackedReference.referenceId
      }),
      { code: "ARTIFACT_LOCAL_FILE_NOT_FILE" }
    );
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("actual Artifact filenames retain Unicode titles and complete extensions across document and binary formats", async () => {
  const f = await fixture();
  try {
    const formats = [
      ["text/html; charset=utf-8", "html"], ["text/markdown", "md"], ["application/pdf", "pdf"],
      ["application/msword", "doc"],
      ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
      ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
      ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
      ["image/png", "png"], ["application/zip", "zip"], ["application/octet-stream", "bin"]
    ];
    for (const [mimeType, extension] of formats) {
      const artifact = await f.service.create(managerContext(f), { title: "可直接打开的文档", content: Buffer.from([0, 255, 42]), mimeType });
      const version = artifact.versions[0];
      assert.equal(basename(version.storageKey), `可直接打开的文档.${extension}`);
      assert.match(version.storageKey, /\/versions\/v000001\//u);
      assert.deepEqual(await readFile(join(f.service.contentRoot, version.storageKey)), Buffer.from([0, 255, 42]));
      const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "handoff" });
      const receipt = await f.service.localFile(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference));
      assert.equal(basename(receipt.path), receipt.suggestedFilename);
      assert.equal(basename(receipt.path), `可直接打开的文档.${extension}`);
    }
    const source = join(f.directory, "原始文件.docx");
    await writeFile(source, Buffer.from([80, 75, 3, 4]));
    const imported = await f.service.importLocalFile(managerContext(f), { path: source });
    assert.equal(basename(imported.artifact.versions[0].storageKey), "原始文件.docx");
    assert.equal(imported.artifact.versions[0].mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("concurrent equal titles and equal content get distinct normal files and preserve every version", async () => {
  const f = await fixture();
  try {
    const artifacts = await Promise.all(Array.from({ length: 8 }, () => f.service.create(managerContext(f), {
      title: "共同文档.html", mimeType: "text/html", content: "<p>same bytes</p>"
    })));
    const keys = artifacts.map(a => a.versions[0].storageKey);
    assert.equal(new Set(keys).size, 8);
    assert.ok(keys.every(key => basename(key) === "共同文档.html"));
    assert.equal(new Set(keys.map(dirname)).size, 8);
    const published = await f.service.publishVersion(managerContext(f), artifacts[0].artifactId, { content: "<p>version 2</p>", mimeType: "text/html" });
    assert.equal(new Set(published.artifact.versions.map(v => v.storageKey)).size, 2);
    for (const key of keys) assert.equal(await readFile(join(f.service.contentRoot, key), "utf8"), "<p>same bytes</p>");
    assert.equal((await f.service.verifyIntegrity(artifacts[0].artifactId)).ok, true);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("filenames replace Chinese punctuation and parentheses with underscores and migrate old bracket suffixes", async () => {
  const f = await fixture();
  try {
    const input = { title: "方案（最终版）：验收，说明《附件》。", content: "html", mimeType: "text/html" };
    const first = await f.service.create(managerContext(f), input);
    const second = await f.service.create(managerContext(f), input);
    for (const artifact of [first, second]) {
      const name = basename(artifact.versions[0].storageKey);
      assert.match(name, /^方案_最终版_/u);
      assert.doesNotMatch(name.replace(/[._-]/gu, ""), /\p{P}/u);
      assert.ok(name.endsWith(".html"));
    }
    assert.equal(basename(second.versions[0].storageKey), basename(first.versions[0].storageKey));
    const old = await f.service.create(managerContext(f), { title: "Legacy", content: "same", mimeType: "text/html" });
    const oldKey = "files/Legacy (2).html";
    await mkdir(dirname(join(f.service.contentRoot, oldKey)), { recursive: true });
    await rename(join(f.service.contentRoot, old.versions[0].storageKey), join(f.service.contentRoot, oldKey));
    f.store.relocateArtifactVersion(old.artifactId, 1, old.versions[0].storageKey, oldKey);
    assert.equal((await f.service.migrateStoredFilenames()).filter(r => r.action === "filename_migrated").length, 1);
    const migrated = f.store.getArtifactVersion(old.artifactId, 1);
    assert.equal(basename(migrated.storageKey), "Legacy.html");
    assert.match(migrated.storageKey, /\/versions\/v000001\//u);
    assert.equal(migrated.contentHash, old.versions[0].contentHash);
    assert.deepEqual(await f.service.migrateStoredFilenames(), []);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

async function moveToLegacyObject(f, artifact) {
  const version = artifact.versions[0];
  const hash = createHash("sha256").update(await readFile(join(f.service.contentRoot, version.storageKey))).digest("hex");
  const key = join("objects", hash.slice(0, 2), hash);
  await mkdir(dirname(join(f.service.contentRoot, key)), { recursive: true });
  await rename(join(f.service.contentRoot, version.storageKey), join(f.service.contentRoot, key));
  f.store.relocateArtifactVersion(artifact.artifactId, version.version, version.storageKey, key);
  return key;
}

test("startup and reads preserve shared legacy objects; explicit migration preserves hashes and pins", async () => {
  const f = await fixture();
  try {
    const a = await f.service.create(managerContext(f), { title: "迁移文档", content: "original" });
    const b = await f.service.create(managerContext(f), { title: "其他文档", content: "original" });
    const pin = f.service.createReference(managerContext(f), a.artifactId, { workerSessionId: "session:one", relation: "handoff" });
    const oldKey = await moveToLegacyObject(f, a);
    await unlink(join(f.service.contentRoot, b.versions[0].storageKey));
    f.store.relocateArtifactVersion(b.artifactId, 1, b.versions[0].storageKey, oldKey);
    const restarted = new ArtifactService({ store: f.store, contentRoot: f.service.contentRoot });
    assert.equal((await restarted.initialize()).filter(r => r.action === "filename_migrated").length, 0);
    assert.equal(f.store.getArtifactVersion(a.artifactId, 1).storageKey, oldKey);
    const migrated = await restarted.migrateStoredFilenames();
    assert.equal(migrated.filter(r => r.action === "filename_migrated").length, 2);
    assert.equal(basename(f.store.getArtifactVersion(a.artifactId, 1).storageKey), "迁移文档.md");
    assert.equal(basename(f.store.getArtifactVersion(b.artifactId, 1).storageKey), "其他文档.md");
    await assert.rejects(readFile(join(f.service.contentRoot, oldKey)), { code: "ENOENT" });
    assert.equal(f.store.getArtifactReference(pin.referenceId).pinnedHash, a.versions[0].contentHash);
    assert.equal((await restarted.get(workerContext(f), a.artifactId, pinnedReadOptions(a, pin))).content, "original");
    const before = f.store.listArtifactVersions(a.artifactId);
    assert.deepEqual(await restarted.migrateStoredFilenames(), []);
    assert.deepEqual(f.store.listArtifactVersions(a.artifactId), before);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("failed migration preserves original content; reads never move it and explicit retry succeeds", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Retry", content: "original" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "handoff" });
    const oldKey = await moveToLegacyObject(f, artifact);
    const relocate = f.store.relocateArtifactVersion.bind(f.store);
    f.store.relocateArtifactVersion = () => { throw Object.assign(new Error("injected"), { code: "INJECTED" }); };
    assert.equal((await f.service.migrateStoredFilenames())[0].errorCode, "INJECTED");
    assert.equal(f.store.getArtifactVersion(artifact.artifactId, 1).storageKey, oldKey);
    assert.equal(await readFile(join(f.service.contentRoot, oldKey), "utf8"), "original");
    assert.equal(f.store.listIncompleteArtifactContentOperations().length, 0);
    f.store.relocateArtifactVersion = relocate;
    const [one, two] = await Promise.all([1, 2].map(() => f.service.localFile(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference))));
    assert.equal(one.path, two.path);
    assert.equal(one.path, join(f.service.contentRoot, oldKey));
    assert.equal((await f.service.migrateStoredFilenames())[0].action, "filename_migrated");
    assert.equal(basename(f.store.getArtifactVersion(artifact.artifactId, 1).storageKey), "Retry.md");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("named-file recovery removes a pre-commit migration orphan even when the old version exists", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Committed", content: "original" });
    const orphan = join(f.service.contentRoot, "files", "Uncommitted.md");
    await mkdir(dirname(orphan), { recursive: true });
    await writeFile(orphan, "original");
    f.store.createArtifactContentOperation({ operationId: "op:migration", artifactId: artifact.artifactId,
      version: 1, contentHash: artifact.versions[0].contentHash, tempPath: join(f.service.contentRoot, "tmp", "missing.tmp"),
      finalPath: orphan, createdAt: new Date().toISOString() });
    assert.equal((await f.service.recoverContentOperations())[0].action, "rolled_back_orphan");
    await assert.rejects(readFile(orphan), { code: "ENOENT" });
    assert.equal(await readFile(join(f.service.contentRoot, artifact.versions[0].storageKey), "utf8"), "original");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("renaming an Artifact changes metadata only and leaves immutable version paths untouched", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "旧名称", content: "v1", mimeType: "text/html" });
    await f.service.publishVersion(managerContext(f), artifact.artifactId, { content: "v2", mimeType: "text/html" });
    const before = f.store.listArtifactVersions(artifact.artifactId);
    const relocate = f.store.relocateArtifactVersion.bind(f.store);
    f.store.relocateArtifactVersion = () => { throw new Error("Title edits must not relocate content"); };
    const updated = await f.service.updateMetadata(managerContext(f), artifact.artifactId, { title: "新名称" });
    assert.equal(updated.title, "新名称");
    assert.deepEqual(f.store.listArtifactVersions(artifact.artifactId), before);
    f.store.relocateArtifactVersion = relocate;
    assert.equal((await f.service.verifyIntegrity(artifact.artifactId)).ok, true);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("filenames stay bounded and inside private storage; symlink collisions never overwrite external files", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.service.contentRoot, "files"));
    const outside = join(f.directory, "outside.html");
    await writeFile(outside, "keep");
    await symlink(outside, join(f.service.contentRoot, "files", "Report.html"));
    const artifact = await f.service.create(managerContext(f), { title: "../../Report", content: "<p>new</p>", mimeType: "text/html" });
    assert.equal(basename(artifact.versions[0].storageKey), "Report.html");
    assert.ok(!artifact.versions[0].storageKey.startsWith("files/"));
    assert.equal(await readFile(outside, "utf8"), "keep");
    const long = await f.service.create(managerContext(f), { title: "中".repeat(200), content: "long", mimeType: "text/html" });
    assert.ok(Buffer.byteLength(basename(long.versions[0].storageKey)) <= 200);
    const dotted = await f.service.create(managerContext(f), { title: "报告v1.2", content: "pdf", mimeType: "application/pdf" });
    assert.equal(basename(dotted.versions[0].storageKey), "报告v1.2.pdf");
    const custom = await f.service.create(managerContext(f), { title: "Drawing.custom", content: "custom", mimeType: "application/x-custom" });
    assert.equal(basename(custom.versions[0].storageKey), "Drawing.custom");
    const longSuffix = await f.service.create(managerContext(f), { title: `Unknown.${"x".repeat(300)}`, content: "unknown", mimeType: "application/x-custom" });
    assert.ok(Buffer.byteLength(basename(longSuffix.versions[0].storageKey)) <= 200);
    assert.ok(longSuffix.versions[0].storageKey.endsWith(".bin"));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Sessions share project Artifacts within their Project and require targeted private grants", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Security", visibility: "project_private", content: "security requirement" });
    // An ordinary work-scope read needs no grant targeted to somebody else.
    assert.equal((await f.service.get(workerContext(f), artifact.artifactId, {
      version: 1, turnExecutionId: "shared-read"
    })).content, "security requirement");
    assert.throws(() => f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:two", relation: "security_requirement" }), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" });
    const securityReference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "security_requirement", required: true, versionPolicy: "fixed" });
    assert.equal((await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, securityReference))).content, "security requirement");
    const unrelated = await f.service.create(managerContext(f), { title: "Unrelated", visibility: "project_private", content: "other" });
    const unrelatedReference = f.service.createReference(managerContext(f), unrelated.artifactId, { workerSessionId: "session:one", relation: "research_evidence" });
    await assert.rejects(() => f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, securityReference, {
      referenceId: unrelatedReference.referenceId
    })), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN", statusCode: 404 });

    const taskPrivate = await f.service.create(localUserContext, {
      title: "Task private", visibility: "session_private", boundSessionId: "session:one", content: "project item only"
    });
    await assert.rejects(f.service.get(peerContext(f), taskPrivate.artifactId, pinnedReadOptions(taskPrivate)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const taskReference = f.service.createReference(localUserContext, taskPrivate.artifactId, { workerSessionId: "session:one", relation: "implementation_spec" });
    assert.equal((await f.service.get(workerContext(f), taskPrivate.artifactId, pinnedReadOptions(taskPrivate, taskReference))).content, "project item only");

    const sessionPrivate = await f.service.create(localUserContext, {
      title: "Session private", visibility: "session_private", boundSessionId: "session:manager", content: "manager only"
    });
    await assert.rejects(f.service.get(workerContext(f), sessionPrivate.artifactId, pinnedReadOptions(sessionPrivate)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const sessionReference = f.service.createReference(managerContext(f), sessionPrivate.artifactId, { sessionId: "session:one", relation: "research_evidence" });
    assert.equal((await f.service.get(workerContext(f), sessionPrivate.artifactId, pinnedReadOptions(sessionPrivate, sessionReference))).content, "manager only");

    const repositoryTracked = await f.service.create(managerContext(f), {
      title: "Tracked", visibility: "repository_tracked", repositoryLocator: "docs/tracked.md", confirmedRepositoryTracked: true
    });
    const trackedReference = f.service.createReference(managerContext(f), repositoryTracked.artifactId, { workerSessionId: "session:one", relation: "research_evidence" });
    assert.equal((await f.service.get(workerContext(f), repositoryTracked.artifactId, pinnedReadOptions(repositoryTracked, trackedReference))).content, null);

    await assert.rejects(() => f.service.changeVisibility(managerContext(f), artifact.artifactId, "session_private", { confirmed: true }), { code: "ARTIFACT_SESSION_REQUIRED" });
    await assert.rejects(() => f.service.changeVisibility(managerContext(f), artifact.artifactId, "repository_tracked", { confirmed: true }), { code: "ARTIFACT_VISIBILITY_TRANSITION_FORBIDDEN" });
    await assert.rejects(f.service.get(outsiderContext(f), artifact.artifactId, pinnedReadOptions(artifact)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(() => f.service.updateMetadata(outsiderContext(f), artifact.artifactId, { title: "forbidden" }), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" });
    assert.ok(!f.service.list(outsiderContext(f)).some(item => item.artifactId === artifact.artifactId));
    assert.ok(!(await f.service.search(outsiderContext(f), "security")).results.some(item => item.artifact.artifactId === artifact.artifactId));
    f.store.upsertSession({ id: "session:chat", title: "Chat", provider: "codex-app-server", status: "running", sessionKind: "assistantChat", agentId: f.manager.agentId });
    attachRoute(f.store, f.workspace, "session:chat");
    const chat = { actorId: f.manager.agentId, sessionId: "session:chat" };
    await assert.rejects(f.service.get(chat, artifact.artifactId, pinnedReadOptions(artifact)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.ok(!f.service.list(chat).some(item => item.artifactId === artifact.artifactId));
    await assert.rejects(() => f.service.updateMetadata(managerContext(f), taskPrivate.artifactId, { title: "forbidden" }), { code: "ARTIFACT_WRITE_FORBIDDEN" });
    const sharedByWorker = await f.service.create(workerContext(f), {
      title: "Shared by Worker", visibility: "project_private", scope: "project",
      content: "shared", idempotencyKey: "shared-by-worker"
    });
    assert.equal(sharedByWorker.scope, "project");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Project Artifacts are collaboratively writable while other private content requires a grant", async () => {
  const f = await fixture();
  try {
    const shared = await f.service.create(workerContext(f), {
      title: "Provider startup design",
      summary: "Shared readiness contract",
      content: "Provider initialization must not block the frontend.",
      scope: "project",
      kind: "architecture",
      categoryPath: "architecture/provider/startup",
      tags: ["provider", "readiness"],
      aliases: ["Provider启动方案"],
      keywords: ["not ready", "bootstrap"],
      idempotencyKey: "shared-provider-startup"
    });
    assert.equal(shared.scope, "project");
    assert.equal(shared.createdByActorId, "session:one");
    const edited = await f.service.updateMetadata(peerContext(f), shared.artifactId, {
      summary: "Shared Provider readiness and startup contract",
      tags: ["provider", "readiness", "frontend"]
    });
    assert.equal(edited.access.write, true);
    const published = await f.service.publishVersion(peerContext(f), shared.artifactId, {
      content: "Provider initializes in the background after the frontend connects."
    });
    assert.equal(published.version.version, 2);
    f.service.revokeArtifact(workerContext(f), shared.artifactId, "replace shared draft");
    const deleted = f.service.list(peerContext(f), { includeRevoked: true })
      .find((candidate) => candidate.artifactId === shared.artifactId);
    assert.equal(deleted.status, "revoked");
    assert.equal(deleted.access.write, true);
    assert.equal(f.service.restoreArtifact(peerContext(f), shared.artifactId).status, "active");

    const privateArtifact = await f.service.create(workerContext(f), {
      title: "Private implementation notes",
      content: "Owned by work item one",
      scope: "session",
      idempotencyKey: "private-implementation-notes"
    });
    const privateVersion = privateArtifact.versions[0];
    await assert.rejects(f.service.get(peerContext(f), privateArtifact.artifactId, {
      version: privateVersion.version,
      contentHash: privateVersion.contentHash,
      turnExecutionId: `test-turn:${++artifactReadTurn}`
    }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(
      () => f.service.updateMetadata(peerContext(f), privateArtifact.artifactId, { summary: "unauthorized" }),
      { code: "ARTIFACT_READ_ONLY" }
    );
    await assert.rejects(
      () => f.service.publishVersion(peerContext(f), privateArtifact.artifactId, { content: "unauthorized" }),
      { code: "ARTIFACT_NOT_FOUND" }
    );
    assert.throws(
      () => f.service.revokeArtifact(peerContext(f), privateArtifact.artifactId, "unauthorized"),
      { code: "ARTIFACT_READ_ONLY" }
    );
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker private publish appends an immutable version and atomically repins its fixed Task Reference", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create(workerContext(f), {
      title: "Private evolving design", content: "version one",
      idempotencyKey: "private-evolving-design", versionPolicy: "fixed",
      approvalStatus: "draft", relation: "implementation_spec", required: false
    });
    const originalVersion = created.versions[0];
    const originalReference = created.references[0];
    const listedDraft = f.service.listForWorkerSession(workerContext(f), "session:one")
      .find((artifact) => artifact.artifactId === created.artifactId);
    assert.equal(listedDraft.versions[0].approvalStatus, "draft");
    assert.equal(listedDraft.references[0].required, false);
    assert.equal(listedDraft.references[0].relation, "implementation_spec");
    const input = {
      content: "version two", summary: "Updated design", mimeType: "text/markdown",
      expectedResourceVersion: created.resourceVersion,
      expectedPinnedVersion: originalReference.pinnedVersion,
      expectedPinnedHash: originalReference.pinnedHash,
      referenceId: originalReference.referenceId,
      idempotencyKey: "publish-private-v2"
    };
    const published = await f.service.publishVersion(workerContext(f), created.artifactId, input);
    assert.equal(published.version.version, 2);
    assert.equal(published.reference.pinnedVersion, 2);
    assert.equal(published.reference.pinnedHash, published.version.contentHash);
    assert.equal(published.operationStatus, "completed");
    assert.equal(published.idempotentReplay, false);
    assert.equal(published.version.createdByActorId, "session:one");
    assert.equal(f.store.getArtifactVersion(created.artifactId, 1).contentHash, originalVersion.contentHash);
    assert.equal((await f.service.get(workerContext(f), created.artifactId, {
      version: 1, contentHash: originalVersion.contentHash,
      turnExecutionId: `test-turn:${++artifactReadTurn}`
    })).content, "version one");

    const replay = await f.service.publishVersion(workerContext(f), created.artifactId, input);
    assert.equal(replay.version.version, 2);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(f.store.listArtifactVersions(created.artifactId).length, 2);
    await assert.rejects(() => f.service.publishVersion(workerContext(f), created.artifactId, {
      ...input, content: "conflicting retry"
    }), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => f.service.publishVersion(workerContext(f), created.artifactId, {
      ...input, idempotencyKey: "stale-publish"
    }), { code: "ARTIFACT_RESOURCE_VERSION_CONFLICT" });
    assert.equal(f.store.listArtifactVersions(created.artifactId).length, 2);
    await assert.rejects(() => f.service.publishVersion(peerContext(f), created.artifactId, {
      ...input, idempotencyKey: "peer-publish"
    }), { code: "ARTIFACT_NOT_FOUND" });
    assert.equal(f.store.listArtifactVersions(created.artifactId).length, 2);
    assert.equal(f.store.getArtifactReference(originalReference.referenceId).pinnedVersion, 2);
    const actions = f.service.listForWorkerSession(workerContext(f), "session:one")[0].availableActions;
    assert.ok(actions.includes("publish_and_repin"));
    assert.equal(f.store.listArtifactAudit("work:one", created.artifactId)
      .some((event) => event.action === "artifact.reference_repinned"
        && event.actorId === "session:one"), true);
    f.service.revokeReference(workerContext(f), published.reference.referenceId, "test revoked pin");
    await assert.rejects(() => f.service.publishVersion(workerContext(f), created.artifactId, {
      content: "version three", expectedResourceVersion: published.artifact.resourceVersion,
      expectedPinnedVersion: 2, expectedPinnedHash: published.version.contentHash,
      idempotencyKey: "publish-without-active-reference"
    }), { code: "ARTIFACT_REFERENCE_PIN_CONFLICT" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker private publish rolls back version and repin together when the Reference update fails", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create(workerContext(f), {
      title: "Atomic private design", content: "v1", idempotencyKey: "atomic-private-design"
    });
    const reference = created.references[0];
    const originalUpdate = f.store.updateArtifactReference.bind(f.store);
    f.store.updateArtifactReference = () => {
      const error = new Error("injected reference failure");
      error.code = "INJECTED_REFERENCE_FAILURE";
      throw error;
    };
    await assert.rejects(() => f.service.publishVersion(workerContext(f), created.artifactId, {
      content: "v2", expectedResourceVersion: created.resourceVersion,
      expectedPinnedVersion: reference.pinnedVersion, expectedPinnedHash: reference.pinnedHash,
      idempotencyKey: "atomic-private-v2"
    }), { code: "INJECTED_REFERENCE_FAILURE" });
    f.store.updateArtifactReference = originalUpdate;
    assert.equal(f.store.listArtifactVersions(created.artifactId).length, 1);
    assert.equal(f.store.getArtifact(created.artifactId).currentVersion, 1);
    assert.equal(f.store.getArtifactReference(reference.referenceId).pinnedVersion, 1);
    assert.equal(f.store.getArtifactWorkerPublishOperation("session:one", "atomic-private-v2"), null);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Artifact metadata search matches taxonomy and excludes body-only terms", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), {
      title: "Runtime readiness architecture",
      summary: "Frontend connection boundary",
      content: "The Python Provider bootstrap continues after the application becomes usable.",
      scope: "project",
      kind: "architecture",
      categoryPath: "architecture/provider/startup",
      tags: ["provider", "readiness"],
      aliases: ["启动解耦文档"],
      keywords: ["not ready", "background initialization"]
    });

    assert.equal((await f.service.search(peerContext(f), "bootstrap")).count, 0);
    for (const query of ["Runtime", "启动解耦文档", "background initialization"]) {
      const result = await f.service.search(peerContext(f), query);
      assert.equal(result.results[0].artifact.artifactId, artifact.artifactId);
      assert.equal(result.results[0].artifact.access.write, true);
    }
    const filtered = await f.service.search(peerContext(f), "Provider", {
      kinds: ["architecture"], categoryPrefix: "architecture/provider", tags: ["readiness"]
    });
    assert.equal(filtered.count, 1);
    assert.equal(filtered.results[0].artifact.categoryPath, "architecture/provider/startup");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Task Artifact summary loading batches 1,000 referenced Artifacts without N+1 queries", async () => {
  const f = await fixture();
  try {
    f.store.runInTransaction(() => {
      for (let index = 0; index < 1_000; index += 1) {
        const artifactId = `artifact:bulk-${index}`;
        const hash = index.toString(16).padStart(64, "0");
        f.store.createArtifactMetadata({
          artifactId, projectId: "work:one", title: `Bulk ${index}`, summary: "draft",
          visibility: "session_private", scope: "session", kind: "other", categoryPath: "",
          tags: [], aliases: [], keywords: [], boundSessionId: "session:one",
          actorId: "session:one", createdAt: "2026-09-01T00:00:00.000Z"
        });
        f.store.createArtifactVersion({
          artifactId, version: 1, contentHash: hash, byteLength: 0, mimeType: "text/markdown",
          storageKey: null, sourceSessionId: "session:one", supersedesVersion: null,
          approvalStatus: "draft", actorId: "session:one", createdAt: "2026-09-01T00:00:00.000Z"
        });
        f.store.updateArtifact(artifactId, { currentVersion: 1, approvedVersion: null });
        f.store.createArtifactReference({
          referenceId: `artifact_reference:bulk-${index}`, artifactId, projectId: "work:one",
          sessionId: "session:one", relation: "implementation_spec", required: false,
          versionPolicy: "fixed", pinnedVersion: 1, pinnedHash: hash,
          actorId: "session:one", authorizedAt: "2026-09-01T00:00:00.000Z"
        });
      }
    });
    const pageStarted = performance.now();
    const page = f.service.listForWorkerSession(localUserContext, "session:one", { limit: 100, offset: 0 });
    const pageElapsed = performance.now() - pageStarted;
    assert.equal(page.length, 100);
    assert.ok(pageElapsed < 250, `paged Task Artifact list took ${pageElapsed.toFixed(2)}ms`);
    const started = performance.now();
    const artifacts = f.service.listForWorkerSession(localUserContext, "session:one");
    const elapsed = performance.now() - started;
    assert.equal(artifacts.length, 1_000);
    assert.equal(artifacts.every((artifact) => artifact.references[0].required === false
      && artifact.versions[0].approvalStatus === "draft"), true);
    assert.ok(elapsed < 1_000, `batched Task Artifact list took ${elapsed.toFixed(2)}ms`);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker creates one Session-private Artifact and explicit pinned Reference atomically with Session as actor", async () => {
  const f = await fixture();
  try {
    const created = await callArtifactDynamicTool(f.service, {
      tool: "corptie_artifact_create",
      actorId: f.worker.agentId,
      metadata: {
        sessionId: "session:one", projectId: "work:one",
        workerSessionId: "session:one", sessionKind: "worker"
      },
      arguments: {
        title: "Worker evidence", summary: "Completed verification", source: { type: "text", text: "evidence body" },
        idempotency_key: "worker-evidence-1"
      }
    });
    assert.equal(created.visibility, "session_private");
    assert.equal(created.boundSessionId, "session:one");
    assert.equal(Object.hasOwn(created, "boundTaskId"), false);
    assert.equal(created.sourceSessionId, "session:one");
    assert.equal(created.createdByActorId, "session:one");
    assert.equal(created.currentVersion, 1);
    assert.equal(created.idempotentReplay, false);
    assert.equal(created.references.length, 1);
    const reference = created.references[0];
    assert.equal(reference.projectId, "work:one");
    assert.equal(reference.sessionId, "session:one");
    assert.equal(Object.hasOwn(reference, "taskId"), false);
    assert.equal(reference.relation, "acceptance_evidence");
    assert.equal(reference.required, false);
    assert.equal(reference.versionPolicy, "fixed");
    assert.equal(reference.pinnedVersion, 1);
    assert.equal(reference.pinnedHash, created.versions[0].contentHash);
    assert.equal(reference.authorizedByActorId, "session:one");
    assert.deepEqual(
      new Set(f.store.listArtifactAudit("work:one", created.artifactId).map((event) => event.action)),
      new Set(["artifact.created", "artifact.reference_created", "artifact.worker_created_and_referenced"])
    );
    assert.ok(f.store.listArtifactAudit("work:one", created.artifactId).every((event) =>
      event.actorId === "session:one" && event.sessionId === "session:one" && event.workerSessionId === "session:one"
    ));
    assert.equal((await f.service.get(workerContext(f), created.artifactId, pinnedReadOptions(created, reference))).content, "evidence body");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker Artifact creation is Session-scoped idempotent and rejects conflicting or model-expanded scope", async () => {
  const f = await fixture();
  try {
    const input = {
      title: "Stable output", content: "same content", idempotencyKey: "stable-key",
      relation: "handoff", required: true, versionPolicy: "latest_approved"
    };
    const first = await f.service.create(workerContext(f), input);
    const replay = await f.service.create(workerContext(f), input);
    assert.equal(replay.artifactId, first.artifactId);
    assert.equal(replay.references[0].referenceId, first.references[0].referenceId);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifacts").count, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_references").count, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_worker_create_operations").count, 1);
    await assert.rejects(() => f.service.create(workerContext(f), { ...input, content: "changed" }), {
      code: "ARTIFACT_IDEMPOTENCY_CONFLICT", statusCode: 409
    });
    await assert.rejects(() => f.service.create(workerContext(f), {
      ...input, idempotencyKey: "cross-task", boundSessionId: "session:two"
    }), { code: "ARTIFACT_WORKER_SCOPE_FORBIDDEN" });
    await assert.rejects(() => f.service.create(workerContext(f), {
      ...input, idempotencyKey: "session-scope", boundSessionId: "session:one"
    }), { code: "ARTIFACT_WORKER_SCOPE_FORBIDDEN" });
    await assert.rejects(() => f.service.create({ ...workerContext(f), projectId: "work:two" }, {
      ...input, idempotencyKey: "cross-project"
    }), { code: "ARTIFACT_PROJECT_FORBIDDEN" });
    await assert.rejects(() => f.service.create({ ...workerContext(f), workerSessionId: "session:two" }, {
      ...input, idempotencyKey: "claimed-task"
    }), { code: "ARTIFACT_TASK_FORBIDDEN" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("parallel Worker Sessions owned by one Agent create Artifacts within their authoritative Tasks", async () => {
  const f = await fixture();
  try {
    f.store.createWorkerSession({
      id: "session:parallel-owner",
      projectId: "work:one",
      title: "Parallel",
      mainAgentId: f.worker.agentId
    });
    f.store.upsertSession({
      id: "session:parallel-owner",
      title: "Parallel Worker",
      provider: "codex-app-server",
      status: "running",
      sessionKind: "worker",
      agentId: f.worker.agentId,
      projectId: "work:one",
      workerSessionId: "session:parallel-owner"
    });
    f.store.bindSessionToWorkerSession("session:parallel-owner", "session:parallel-owner", "work:one");
    attachRoute(f.store, f.workspace, "session:parallel-owner");
    f.core.bindSession({ agentId: f.worker.agentId, sessionId: "session:parallel-owner" });
    assert.equal(f.store.getAgent(f.worker.agentId).currentSessionId, "session:parallel-owner");

    const original = await f.service.create(workerContext(f), {
      title: "Original Worker output",
      content: "original",
      idempotencyKey: "parallel-agent-original-worker"
    });
    const parallel = await f.service.create({
      actorId: f.worker.agentId,
      sessionId: "session:parallel-owner",
      projectId: "work:one",
      workerSessionId: "session:parallel-owner"
    }, {
      title: "Parallel Worker output",
      content: "parallel",
      idempotencyKey: "parallel-agent-second-worker"
    });

    assert.equal(original.projectId, "work:one");
    assert.equal(original.boundSessionId, "session:one");
    assert.equal(original.references[0].sessionId, "session:one");
    assert.equal(parallel.projectId, "work:one");
    assert.equal(parallel.boundSessionId, "session:parallel-owner");
    assert.equal(parallel.references[0].sessionId, "session:parallel-owner");
    const parallelContext = {
      actorId: f.worker.agentId,
      sessionId: "session:parallel-owner",
      projectId: "work:one",
      workerSessionId: "session:parallel-owner"
    };
    const [originalPage, parallelPage] = await Promise.all([
      f.service.get(workerContext(f), original.artifactId, pinnedReadOptions(original)),
      f.service.get(parallelContext, parallel.artifactId, pinnedReadOptions(parallel))
    ]);
    assert.equal(originalPage.content, "original");
    assert.equal(parallelPage.content, "parallel");
    await assert.rejects(f.service.get(workerContext(f), parallel.artifactId, pinnedReadOptions(parallel)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(f.service.get(parallelContext, original.artifactId, pinnedReadOptions(original)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(() => f.service.updateMetadata(parallelContext, original.artifactId, { title: "forbidden" }), { code: "ARTIFACT_READ_ONLY" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Artifact authorization rejects a stale Provider binding for the exact logical Session route", async () => {
  const f = await fixture();
  try {
    const logical = f.store.getLogicalSession("session:one");
    const exactContext = {
      ...workerContext(f),
      logicalSessionId: logical.logicalSessionId,
      providerBindingId: logical.activeBinding.bindingId
    };
    assert.deepEqual(f.service.list(exactContext), []);
    assert.throws(() => f.service.list({
      ...exactContext,
      providerBindingId: "binding:stale"
    }), { code: "ARTIFACT_SESSION_BINDING_INVALID", statusCode: 409 });
    retireWorkerFixture(f.store, logical.logicalSessionId);
    assert.throws(() => f.service.list(exactContext), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("fixed-triple pages preserve UTF-8 boundaries, raw base64 offsets, hashes, pending pins, and revocation", async () => {
  const f = await fixture();
  try {
    const content = "A😀中B\0C";
    const artifact = await f.service.create(managerContext(f), {
      title: "Encoding", visibility: "project_private", content, mimeType: "text/plain"
    });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "test_plan", versionPolicy: "latest_approved"
    });
    const turnExecutionId = "turn:utf8-fixed";
    const first = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      limit: 6, format: "text", turnExecutionId
    }));
    assert.equal(first.content, "A😀");
    assert.equal(first.range.byteLength, 5);
    const second = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      offset: first.range.nextOffset, limit: 6, format: "text", turnExecutionId
    }));
    assert.equal(`${first.content}${second.content}`, content);
    const eof = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      offset: Buffer.byteLength(content), limit: 6, format: "text", turnExecutionId
    }));
    assert.equal(eof.content, "");
    assert.equal(eof.range.byteLength, 0);
    assert.equal(eof.complete, true);
    await assert.rejects(f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      offset: 2, limit: 6, format: "text", turnExecutionId: "turn:unaligned-text"
    })), { code: "ARTIFACT_RANGE_INVALID" });
    const replay = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      limit: 6, format: "text", turnExecutionId
    }));
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.readReceiptId, first.readReceiptId);

    const binary = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      offset: 2, limit: 4, format: "base64", turnExecutionId: "turn:base64"
    }));
    assert.deepEqual(Buffer.from(binary.content, "base64"), Buffer.from(content).subarray(2, 6));
    await assert.rejects(f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      contentHash: "f".repeat(64)
    })), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });

    const published = await f.service.publishVersion(managerContext(f), artifact.artifactId, {
      content: "new body", mimeType: "text/plain", approvalStatus: "approved"
    });
    const pending = f.store.getArtifactReference(reference.referenceId);
    assert.equal(pending.pinnedVersion, 1);
    assert.equal(pending.pendingVersion, 2);
    const oldPage = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference));
    assert.equal(oldPage.pendingUpdate.contentHash, published.version.contentHash);
    f.service.revokeReference(managerContext(f), reference.referenceId, "no longer authorized");
    await assert.rejects(f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      limit: 6, format: "text", turnExecutionId
    })), {
      code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN"
    });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("durable page replay is charged once and reads the current file when its contents change", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), {
      title: "Durable replay", visibility: "project_private", content: "immutable page", mimeType: "text/plain"
    });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "test_plan", versionPolicy: "fixed", version: 1
    });
    const options = pinnedReadOptions(artifact, reference, {
      turnExecutionId: "turn:durable-service", format: "base64", limit: 8
    });
    const first = await f.service.get(workerContext(f), artifact.artifactId, options);
    const bindingId = f.store.getLogicalSession("session:one").activeBinding.bindingId;
    const usageBefore = f.store.getArtifactTurnReadUsage(
      "session:one", bindingId, options.turnExecutionId
    );
    f.service.readCoordinator = new ArtifactReadCoordinator({ store: f.store });
    const replay = await f.service.get(workerContext(f), artifact.artifactId, options);
    assert.equal(replay.readReceiptId, first.readReceiptId);
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(
      f.store.getArtifactTurnReadUsage("session:one", bindingId, options.turnExecutionId),
      usageBefore
    );
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_read_receipts").count, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_usage_events WHERE operation='get'").count, 1);

    const storedPath = join(f.directory, "data", "artifacts", artifact.versions[0].storageKey);
    await writeFile(storedPath, "new");
    const changed = await f.service.get(workerContext(f), artifact.artifactId, options);
    assert.equal(Buffer.from(changed.content, "base64").toString(), "new");
    assert.equal(changed.totalBytes, 3);
    assert.equal(changed.readReceiptId, first.readReceiptId);
    await writeFile(storedPath, Buffer.concat([Buffer.alloc(20, 97), Buffer.from([0xff, 98])]));
    const grown = await f.service.get(workerContext(f), artifact.artifactId,
      { ...options, contentHash: undefined, limit: 32, format: "text" });
    assert.equal(grown.totalBytes, 22);
    assert.equal(grown.content, "a".repeat(20) + "\uFFFDb");

  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("streamed fixed pages meet latency and bounded-memory envelopes without whole-body caching", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), {
      title: "Performance body",
      visibility: "project_private",
      content: "x".repeat(128 * 1_024),
      mimeType: "application/octet-stream"
    });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "test_plan", versionPolicy: "fixed", version: 1
    });
    const version = artifact.versions[0];
    const path = join(f.directory, "data", "artifacts", version.storageKey);
    const measure = async (limit, count) => {
      const samples = [];
      for (let index = 0; index < count; index += 1) {
        const started = performance.now();
        await readVerifiedArtifactPage({ path, version, offset: 0, limit, format: "base64" });
        samples.push(performance.now() - started);
      }
      samples.sort((left, right) => left - right);
      return samples[Math.ceil(samples.length * 0.95) - 1];
    };
    const rssBefore = process.memoryUsage().rss;
    // A wider sample prevents one external-volume fsync outlier from being
    // mislabeled as p95 while still exercising durable receipts on every read.
    const p95Page16KiB = await measure(16 * 1_024, 60);
    const p95Page64KiB = await measure(64 * 1_024, 60);
    const replayTurn = "turn:perf:replay";
    await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      limit: 16 * 1_024, format: "base64", turnExecutionId: replayTurn
    }));
    const replay = await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      limit: 16 * 1_024, format: "base64", turnExecutionId: replayTurn
    }));
    const cache = f.service.readCoordinator.snapshot();
    assert.equal(replay.deduplicated, true);
    assert.ok(p95Page16KiB < 20, `16 KiB page p95=${p95Page16KiB}ms`);
    assert.ok(p95Page64KiB < 30, `64 KiB page p95=${p95Page64KiB}ms`);
    assert.ok(cache.cachedPages <= 256);
    assert.ok(cache.cachedBytes <= 16 * 1_024 * 1_024);
    assert.ok(process.memoryUsage().rss - rssBefore < 64 * 1_024 * 1_024);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("read receipt and usage commit atomically and a failed audit releases the Turn reservation", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), {
      title: "Atomic read", visibility: "project_private", content: "atomic body"
    });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      workerSessionId: "session:one", relation: "test_plan", versionPolicy: "fixed", version: 1
    });
    const original = f.store.recordArtifactUsage.bind(f.store);
    f.store.recordArtifactUsage = () => {
      throw Object.assign(new Error("injected usage failure"), { code: "INJECTED_USAGE_FAILURE" });
    };
    const turnExecutionId = "turn:atomic-read-failure";
    await assert.rejects(
      f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, { turnExecutionId })),
      { code: "INJECTED_USAGE_FAILURE" }
    );
    f.store.recordArtifactUsage = original;
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_read_receipts").count, 0);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_usage_events").count, 0);
    const bindingId = f.store.getLogicalSession("session:one").activeBinding.bindingId;
    const usage = f.store.getArtifactTurnReadUsage("session:one", bindingId, turnExecutionId);
    assert.deepEqual({ bytes: usage.uniqueBytes, pages: usage.uniquePages }, { bytes: 0, pages: 0 });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker Artifact Reference failure rolls back metadata, version, audit, idempotency, and unreferenced content", async () => {
  const f = await fixture();
  try {
    const original = f.store.createArtifactReference.bind(f.store);
    f.store.createArtifactReference = () => {
      const error = new Error("injected reference failure");
      error.code = "INJECTED_REFERENCE_FAILURE";
      throw error;
    };
    await assert.rejects(() => f.service.create(workerContext(f), {
      title: "Atomic failure", content: "must fully roll back", idempotencyKey: "retry-after-failure"
    }), { code: "INJECTED_REFERENCE_FAILURE" });
    f.store.createArtifactReference = original;
    for (const table of ["artifacts", "artifact_versions", "artifact_references", "artifact_audit_events", "artifact_worker_create_operations"]) {
      assert.equal(f.store.selectOne(`SELECT COUNT(*) AS count FROM ${table}`).count, 0, table);
    }
    const failedOperation = f.store.selectOne("SELECT final_path FROM artifact_content_operations");
    await assert.rejects(readFile(failedOperation.final_path), { code: "ENOENT" });
    assert.equal(f.store.selectOne("SELECT status FROM artifact_content_operations").status, "rolled_back");
    const retried = await f.service.create(workerContext(f), {
      title: "Atomic failure", content: "must fully roll back", idempotencyKey: "retry-after-failure"
    });
    assert.equal(retried.references.length, 1);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker Artifact creation rejects missing or stale authoritative Session bindings", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.create(workerContext(f), {
      title: "No key", content: "content"
    }), { code: "ARTIFACT_INVALID_INPUT" });
    retireWorkerFixture(f.store, "session:one");
    await assert.rejects(() => f.service.create(workerContext(f), {
      title: "Stale", content: "content", idempotencyKey: "stale"
    }), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifacts").count, 0);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Artifact binding is rejected once Task deletion has started", async () => {
  const f = await fixture();
  try {
    f.store.markWorkerSessionDeletion("session:one", "deleting");
    await assert.rejects(
      () => f.service.create(localUserContext, {
        title: "Too late",
        visibility: "session_private",
        boundSessionId: "session:one",
        content: "must not race deletion"
      }),
      { code: "ARTIFACT_REFERENCE_TARGET_FORBIDDEN", statusCode: 403 }
    );
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifacts").count, 0);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("started Tasks pin latest-approved references until an explicit audited acknowledgement", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Spec", visibility: "project_private", content: "version one" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "implementation_spec", required: true, versionPolicy: "latest_approved" });
    const published = await f.service.publishVersion(managerContext(f), artifact.artifactId, { content: "version two" });
    const pending = f.store.getArtifactReference(reference.referenceId);
    assert.equal(pending.pinnedVersion, 1);
    assert.equal(pending.pendingVersion, 2);
    assert.equal((await f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, pending))).content, "version one");
    assert.deepEqual(published.affected.map((item) => item.action), ["approval_required"]);
    const acknowledged = f.service.acknowledgePendingReference(managerContext(f), reference.referenceId);
    assert.equal((await f.service.get(workerContext(f), published.artifact.artifactId, pinnedReadOptions(published.artifact, acknowledged))).content, "version two");
    assert.ok(f.store.listArtifactAudit("work:one", artifact.artifactId).some((event) => event.action === "artifact.reference_update_acknowledged"));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Reference revocation remains stable and audited without removing inherent Project Session read access", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Handoff", visibility: "project_private", content: "handoff" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "handoff", versionPolicy: "fixed" });
    f.service.revokeReference(managerContext(f), reference.referenceId, "No longer needed");
    await assert.rejects(() => f.service.get(workerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference)), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.equal(await readFile(join(f.directory, "data", "artifacts", artifact.versions[0].storageKey), "utf8"), "handoff");
    assert.equal(f.store.getArtifactReference(reference.referenceId).revocationReason, "No longer needed");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("metadata failure rolls back an unreferenced content object and records a recoverable operation", async () => {
  const f = await fixture();
  try {
    const original = f.store.createArtifactVersion.bind(f.store);
    f.store.createArtifactVersion = () => { const error = new Error("injected database failure"); error.code = "INJECTED_DB_FAILURE"; throw error; };
    await assert.rejects(() => f.service.create(managerContext(f), { title: "Failure", visibility: "project_private", content: "must roll back" }), { code: "INJECTED_DB_FAILURE" });
    f.store.createArtifactVersion = original;
    const failedOperation = f.store.selectOne("SELECT final_path FROM artifact_content_operations");
    await assert.rejects(readFile(failedOperation.final_path), { code: "ENOENT" });
    assert.equal(f.store.selectOne("SELECT status FROM artifact_content_operations").status, "rolled_back");
    assert.equal(f.store.listArtifactsByProject("work:one", { includeRevoked: true }).length, 0);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("crash recovery removes prepared orphan files but preserves committed version content", async () => {
  const f = await fixture();
  try {
    const orphan = join(f.directory, "data", "artifacts", "tmp", "orphan.tmp");
    await writeFile(orphan, "orphan");
    f.store.createArtifactContentOperation({ operationId: "op:orphan", artifactId: "artifact:missing", version: 1, contentHash: "a".repeat(64), tempPath: orphan, finalPath: join(f.directory, "data", "artifacts", "objects", "aa", "a".repeat(64)), createdAt: "2026-08-23T00:00:00Z" });
    const recovered = await f.service.recoverContentOperations();
    assert.deepEqual(recovered, [{ operationId: "op:orphan", action: "rolled_back_orphan" }]);
    assert.equal(f.store.selectOne("SELECT status FROM artifact_content_operations WHERE operation_id='op:orphan'").status, "rolled_back");
    const orphanHash = "b".repeat(64);
    const orphanObject = join(f.directory, "data", "artifacts", "objects", "bb", orphanHash);
    await mkdir(join(f.directory, "data", "artifacts", "objects", "bb"), { recursive: true });
    await writeFile(orphanObject, "detached object", { flag: "wx" });
    const orphaned = await f.service.auditOrphanedContent();
    assert.equal(orphaned[0].storageKey, join("objects", "bb", orphanHash));
    assert.equal(f.store.listArtifactStorageAudit()[0].details.retained, true);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Session context is metadata-only and provider-neutral tools expose identical list/get/search contracts", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Research", summary: "bounded summary", visibility: "project_private", content: "body must not be injected" });
    f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "research_evidence", required: true, versionPolicy: "fixed" });
    const index = f.service.indexForSession(f.store.getSession("session:one"));
    assert.equal(index.items[0].contentHash, artifact.versions[0].contentHash);
    assert.equal(index.items[0].required, true);
    assert.doesNotMatch(JSON.stringify(index), /body must not be injected/);
    assert.deepEqual(artifactDynamicTools.slice(0, 3).map((tool) => tool.name), ["corptie_artifact_list", "corptie_artifact_get", "corptie_artifact_search"]);
    for (const tool of artifactDynamicTools) assert.equal(tool.inputSchema.additionalProperties, false);
    const getSchema = artifactDynamicTools.find((tool) => tool.name === "corptie_artifact_get").inputSchema;
    assert.deepEqual(getSchema.required, ["artifact_id", "version"]);
    assert.equal(getSchema.properties.limit.maximum, 65_536);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker context excludes unreferenced Project artifacts without revoking Project access", async () => {
  const f = await fixture();
  try {
    const unrelated = await f.service.create(managerContext(f), {
      title: "Agent 页面与 Agent–Session 权限模型统一设计",
      summary: "Finished design for another Task", content: "reference body"
    });
    const workerSession = f.store.getSession("session:one");
    const projectChatSession = f.store.getSession("session:manager");
    assert.ok(!f.service.indexForSession(workerSession).items.some((item) => item.artifactId === unrelated.artifactId));
    assert.ok(f.service.indexForSession(projectChatSession).items.some((item) => item.artifactId === unrelated.artifactId));
    const sessionReference = f.service.createReference(managerContext(f), unrelated.artifactId, {
      sessionId: "session:manager", relation: "handoff", required: false, versionPolicy: "fixed"
    });
    assert.ok(sessionReference.referenceId);
    assert.equal(f.service.indexForSession(projectChatSession).items.find((item) => item.artifactId === unrelated.artifactId).contextRelation,
      "session_reference");

    f.service.createReference(managerContext(f), unrelated.artifactId, {
      workerSessionId: "session:one", relation: "implementation_spec", required: false, versionPolicy: "fixed"
    });
    const referenced = f.service.indexForSession(workerSession).items.find((item) => item.artifactId === unrelated.artifactId);
    assert.equal(referenced.contextRelation, "session_reference");
    assert.deepEqual(referenced.relations, ["implementation_spec"]);
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Worker Artifact indexes never expose another Task's private Artifact", async () => {
  const f = await fixture();
  try {
    const own = await f.service.create(workerContext(f), {
      title: "Own Task evidence", content: "own", idempotencyKey: "own-index"
    });
    const peer = await f.service.create(peerContext(f), {
      title: "Peer Task secret", content: "peer", idempotencyKey: "peer-index"
    });
    const workerIndex = f.service.indexForSession(f.store.getSession("session:one"));
    const peerIndex = f.service.indexForSession(f.store.getSession("session:peer-owner"));

    assert.ok(workerIndex.items.some((item) => item.artifactId === own.artifactId));
    assert.ok(!workerIndex.items.some((item) => item.artifactId === peer.artifactId));
    assert.ok(peerIndex.items.some((item) => item.artifactId === peer.artifactId));
    assert.ok(!peerIndex.items.some((item) => item.artifactId === own.artifactId));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("repository-tracked registration requires confirmation and never creates private content", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.create(managerContext(f), { title: "Git doc", visibility: "repository_tracked", repositoryLocator: "docs/spec.md" }), { code: "ARTIFACT_CONFIRMATION_REQUIRED" });
    const artifact = await f.service.create(managerContext(f), { title: "Git doc", visibility: "repository_tracked", repositoryLocator: "docs/spec.md", confirmedRepositoryTracked: true });
    assert.equal(artifact.versions[0].storageKey, null);
    assert.equal(artifact.repositoryLocator, "docs/spec.md");
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, {
      sessionId: "session:manager", relation: "implementation_spec"
    });
    const detail = await f.service.get(managerContext(f), artifact.artifactId, pinnedReadOptions(artifact, reference, {
      referenceId: reference.referenceId
    }));
    assert.equal(detail.version, 1);
    assert.equal(detail.content, null);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("verified backup restores corrupted content and rejects cross-Project restore", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Backup", visibility: "project_private", content: "verified backup content" });
    const backupPath = join(f.directory, "backup-bundle");
    const receipt = await f.service.backupProject(managerContext(f), { destinationPath: backupPath, confirmed: true });
    assert.equal(receipt.artifactCount, 1);
    const storedPath = join(f.directory, "data", "artifacts", artifact.versions[0].storageKey);
    await writeFile(storedPath, "corrupted");
    assert.equal((await f.service.verifyIntegrity(artifact.artifactId)).ok, false);
    const restored = await f.service.restoreProject(managerContext(f), { sourcePath: backupPath, confirmed: true });
    assert.equal(restored.verifiedContentObjects, 1);
    assert.equal(await readFile(storedPath, "utf8"), "verified backup content");
    await assert.rejects(() => f.service.restoreProject({ kind: "local_user", actorId: "local", projectId: "work:two" }, { sourcePath: backupPath, confirmed: true }), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("backup restores original directory snapshots, immutable versions and references into a fresh store", async () => {
  const source = await fixture();
  const destination = await fixture();
  try {
    const artifact = await source.service.create(managerContext(source), { artifactId: "artifact:abcd1111", title: "Original", content: "v1" });
    await source.service.publishVersion(managerContext(source), artifact.artifactId, { content: "v2" });
    await source.service.updateMetadata(managerContext(source), artifact.artifactId, { title: "Renamed" });
    const pin = source.service.createReference(managerContext(source), artifact.artifactId, { workerSessionId: "session:one", relation: "handoff", version: 1 });
    const history = source.service.createReference(managerContext(source), artifact.artifactId, {
      workerSessionId: "session:peer-owner", relation: "test_plan", version: 1
    });
    const revoked = source.service.revokeReference(managerContext(source), history.referenceId, "withdrawn before backup");
    retireWorkerFixture(destination.store, "session:peer-owner");
    const backupPath = join(source.directory, "directory-backup");
    await source.service.backupProject(managerContext(source), { destinationPath: backupPath, confirmed: true });
    const restored = await destination.service.restoreProject(managerContext(destination), { sourcePath: backupPath, confirmed: true });
    assert.equal(restored.restoredArtifacts, 1);
    assert.equal(destination.store.getArtifact(artifact.artifactId).title, "Renamed");
    assert.deepEqual(destination.store.listArtifactVersions(artifact.artifactId), source.store.listArtifactVersions(artifact.artifactId));
    assert.equal(destination.store.getArtifactReference(pin.referenceId).pinnedHash, pin.pinnedHash);
    const restoredHistory = destination.store.getArtifactReference(history.referenceId);
    assert.equal(restoredHistory.revokedAt, revoked.revokedAt);
    assert.equal(restoredHistory.revokedByActorId, revoked.revokedByActorId);
    assert.equal(restoredHistory.revocationReason, revoked.revocationReason);
    assert.equal(destination.store.countArtifactsReferencedByWorkerSession("session:peer-owner"), 0);
    const later = destination.service.revokeReference(managerContext(destination), pin.referenceId, "withdrawn after backup");
    await destination.service.restoreProject(managerContext(destination), { sourcePath: backupPath, confirmed: true });
    assert.deepEqual(destination.store.getArtifactReference(pin.referenceId), later);
    assert.equal((await destination.service.verifyIntegrity(artifact.artifactId)).ok, true);
    const published = await destination.service.publishVersion(managerContext(destination), artifact.artifactId, { content: "v3" });
    assert.match(published.artifact.versions.find(v => v.version === 3).storageKey, /Original--a_abcd\/versions\/v000003\/Renamed.md$/u);
  } finally {
    await source.store.close(); await destination.store.close();
    await rm(source.directory, { recursive: true, force: true }); await rm(destination.directory, { recursive: true, force: true });
  }
});

test("restore rejects unsafe directory identities without modifying existing files", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Backup", content: "original" });
    const backupPath = join(f.directory, "unsafe-backup");
    await f.service.backupProject(managerContext(f), { destinationPath: backupPath, confirmed: true });
    const manifestPath = join(backupPath, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.storageDirectories[0].directory_name = "../escape";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await assert.rejects(f.service.restoreProject(managerContext(f), { sourcePath: backupPath, confirmed: true }), { code: "ARTIFACT_STORAGE_KEY_INVALID" });
    assert.equal(await readFile(join(f.service.contentRoot, artifact.versions[0].storageKey), "utf8"), "original");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});


for (const disposition of ["delete","project","retain"]) test(`parent deletion disposes only its child's Artifacts with ${disposition} and preserves Session provenance`,async()=>{
  const f=await fixture();
  try{
    f.store.createWorkerSession({id:"session:delete-child",projectId:"work:one",title:"Deletechild",parentWorkerSessionId:"session:peer-owner",mainAgentId:f.worker.agentId},{},{});
    f.store.createSession({id:"session:delete-child",provider:"claude-sdk",title:"Child",sessionKind:"worker",agentId:f.worker.agentId,
      projectId:"work:one",workerSessionId:"session:delete-child"});
    attachRoute(f.store, f.workspace, "session:delete-child");
    const artifact=await f.service.create(localUserContext,{title:"Delete_child_artifact",scope:"session",boundSessionId:"session:delete-child",content:"payload",idempotencyKey:`parent-delete-${disposition}`});
    const foreign=await f.service.create(peerContext(f),{title:"Keep_parent_artifact",content:"keep",idempotencyKey:"parent-keep"});
    const operation=f.store.beginWorkerSessionDeletionOperation("session:delete-child",{actor:{type:"parent_session",id:"session:peer-owner"},target:{version:1,workerSessionId:"session:delete-child",projectId:"work:one",parentWorkerSessionId:"session:peer-owner",artifactIds:[artifact.artifactId]}},`parent-dispose:${disposition}`);
    f.store.updateWorkerSessionDeletionOperation(operation.operationId,{state:"running"});
    const context={kind:"parent_task_deletion",actorId:"session:peer-owner",operationId:operation.operationId};
    await assert.rejects(f.service.disposeBoundArtifactsForWorkerSessionDeletion(context,"session:peer-owner",disposition),{code:"TASK_DELETE_FORBIDDEN"});
    const result=await f.service.disposeBoundArtifactsForWorkerSessionDeletion(context,"session:delete-child",disposition);
    assert.deepEqual(result.artifactIds,disposition==="delete" ? [] : [artifact.artifactId]);
    assert.equal(f.store.getArtifact(foreign.artifactId).status,"active");
    const next=f.store.getArtifact(artifact.artifactId);
    assert.equal(next.status,"active");
    if(disposition==="project") {
      assert.equal(next.scope,"project");
      const pin=pinnedReadOptions(artifact);
      assert.equal((await f.service.get(peerContext(f),artifact.artifactId,pin)).content,"payload");
    }
    if(disposition!=="project") assert.equal(next.boundSessionId,"session:delete-child");
    const audit=f.store.listArtifactAudit("work:one",artifact.artifactId);
    if(disposition==="project") assert.ok(audit.some(row=>row.actorId==="session:peer-owner"));
  }finally{await f.store.close();await rm(f.directory,{recursive:true,force:true});}
});

test("message image previews pin legacy links, enforce work scope and recheck revocation", async () => {
  const f = await fixture();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  try {
    const artifact = await f.service.create(managerContext(f), { title: 'Screenshot', content: png, mimeType: 'image/png' });
    const input = { sessionId: 'session:manager', session: f.store.getSession('session:manager'), artifactId: artifact.artifactId,
      version: null, contentHash: null, messageCreatedAt: '2026-08-23T12:00:01.000Z' };
    const preview = await f.service.readMessageImage(input);
    assert.deepEqual(preview.data, png); assert.equal(preview.version, 1); assert.equal(preview.pixelWidth, 1);
    f.service.clock = () => '2026-08-24T12:00:00.000Z';
    await f.service.publishVersion(managerContext(f), artifact.artifactId, { content: Buffer.concat([png, Buffer.from([0])]), mimeType: 'image/png' });
    assert.equal((await f.service.readMessageImage(input)).version, 1);
    await assert.rejects(f.service.readMessageImage({ ...input, messageCreatedAt: '2026-08-22T12:00:00.000Z' }));
    await assert.rejects(f.service.readMessageImage({ ...input, sessionId: 'session:two' }));
    await assert.rejects(f.service.readMessageImage({ ...input, version: 1, contentHash: '0'.repeat(64) }),
      { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
    f.service.revokeArtifact(managerContext(f), artifact.artifactId, 'test');
    await assert.rejects(f.service.readMessageImage(input));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("upgrading populated hash pins keeps the authorized version and reads the current file at its path", async () => {
  const f = await fixture();
  try {
    const artifact = await f.service.create(managerContext(f), { title: "Upgrade", content: "before" });
    const reference = f.service.createReference(managerContext(f), artifact.artifactId, { workerSessionId: "session:one", relation: "handoff" });
    const version = artifact.versions[0];
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run(`ALTER TABLE artifact_versions ADD COLUMN content_hash TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE artifact_references ADD COLUMN pinned_hash TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE artifact_references ADD COLUMN pending_hash TEXT;
      CREATE UNIQUE INDEX idx_artifact_versions_storage ON artifact_versions(artifact_id,content_hash);
      DELETE FROM data_migrations WHERE migration_id='artifact-path-versions-v2';
      PRAGMA user_version=25`);
    f.store.migrate();
    for (const table of ["artifact_versions", "artifact_references"]) {
      assert.ok(f.store.selectAll(`PRAGMA table_info(${table})`).every(row => !row.name.endsWith("_hash")));
    }
    assert.equal(f.store.getArtifactReference(reference.referenceId).pinnedVersion, version.version);
    assert.equal(f.store.getArtifactVersion(artifact.artifactId, version.version).storageKey, version.storageKey);
    await writeFile(join(f.service.contentRoot, version.storageKey), "after, with more bytes");
    const read = await f.service.get(workerContext(f), artifact.artifactId, {
      referenceId: reference.referenceId, version: version.version, turnExecutionId: "path-upgrade"
    });
    assert.equal(read.content, "after, with more bytes");
    assert.equal(read.totalBytes, Buffer.byteLength(read.content));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});


test("worker creation returns the same exact authorization reference on retry", async () => {
  const f = await fixture();
  try {
    const input = { title: "Screenshot", content: "fixed content", idempotencyKey: "reference-replay" };
    const created = await f.service.create(workerContext(f), input);
    assert.ok(created.referenceId);
    assert.equal(f.store.getArtifactReference(created.referenceId).artifactId, created.artifactId);
    const replay = await f.service.create(workerContext(f), input);
    assert.equal(replay.referenceId, created.referenceId);
    assert.equal(replay.artifactId, created.artifactId);
    assert.equal(replay.idempotentReplay, true);
    await assert.rejects(() => f.service.create(workerContext(f), { ...input, content: "changed" }),
      { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
  } finally { f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

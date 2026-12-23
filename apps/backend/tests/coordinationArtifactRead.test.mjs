import { retireWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createReadStream } from "node:fs";
import { publicTurnFailureMessage } from "../src/domain/providerFailureText.mjs";
import { documentPinScanner, linkedArtifactVersions } from "../src/application/messageResourceLinks.mjs";
import { access, copyFile, link, mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { ArtifactService } from "../src/application/artifactService.mjs";
import { AsyncArtifactService } from "../src/application/asyncArtifactService.mjs";
import { createArtifactFileDomain } from "../src/store/artifactFileDomain.mjs";
import { callArtifactDynamicTool } from "../src/application/artifactDynamicTools.mjs";
import { artifactAuthorityDTO } from "../src/application/artifactAuthorityPort.mjs";
import { handleSessionArtifactHttp } from "../src/application/sessionArtifactHttp.mjs";
import { ClientResourceAPI } from "../src/application/clientResourceAPI.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";
import { inspectorFileImporter } from "../src/application/clientInspectorFiles.mjs";
import { createClientInspectorDatabase } from "../src/store/clientInspectorDatabase.mjs";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";
import { acceptReliableMessage } from "../src/application/clientReliableMessages.mjs";
import { normalizeConversationMessage } from "../src/application/conversationMessage.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { readSessionSync } from "../src/store/sessionSyncRead.mjs";
import { ClientResourceDatabase } from "../src/store/clientResourceDatabase.mjs";
import { expectedImagePin, pinnedImagePath } from "../src/application/attachmentPin.mjs";
import { messageDomainHandlers } from "../src/store/messageDomainCommands.mjs";
import { startQueueMessage } from "../src/store/messageQueue.mjs";
import { CoordinationReadService } from "../src/application/coordinationReadService.mjs";

async function fixture(t, provider = "codex-app-server", Service = AsyncArtifactService) {
  const dir = await mkdtemp(join(tmpdir(), "coordination-document-"));
  const store = new CorptieStore({ dataRoot: dir, dbPath: join(dir,"state.sqlite"), configPath: join(dir, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ initializeRuntimeIndexes: false });
  const port = projectWorkspaceTestStore(store);
  let artifacts;
  t.after(async () => {
    try { await artifacts?.close?.(); }
    finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
  });
  artifacts = new Service({ store: Service === AsyncArtifactService ? port : store, contentRoot: store.layout.artifactsDirectory });
  const agent = store.createAgent({ name: "Reader", provider });
  const project = store.createProject({ name: "Documents", contributorAgentIds: [agent.agentId] });
  const core = new CollaborationCore(store);
  function open(name) {
    const sessionId = `session:${name}`;
    const worker = store.createWorkerSession({ id: sessionId, projectId: project.id, title: name, mainAgentId: agent.agentId });
    store.createSession({ id: sessionId, agentId: agent.agentId, provider, title: name, sessionKind: "worker", projectId: project.id, workerSessionId: worker.id });
    store.createLogicalSessionRoute({ logicalSessionId: worker.id, legacySessionId: sessionId,
      providerId: provider, providerThreadId: name, providerSessionId: name, boundCwd: dir, sessionName: name,
      sessionKind:"worker",projectId:project.id });
    core.bindSession({ sessionId, agentId: agent.agentId });
    const route = store.getLogicalSessionByLegacySessionId(sessionId);
    return { sessionId, logicalSessionId: route.logicalSessionId, bindingId: route.activeBinding.bindingId };
  }
  const main = open("main");
  const task = store.getWorkerSession(main.logicalSessionId);
  await artifacts.initialize({ performMaintenance: false });
  const read = new CoordinationReadService({ store:port, artifacts });
  const context = { sessionId: main.sessionId, logicalSessionId: main.logicalSessionId, providerBindingId: main.bindingId };
  const create = content => artifacts.create(context, { title: "Technical design", scope: "project", content, idempotencyKey: `create:${Math.random()}` });
  const body = (targetId, reference = main, options = {}) => read.execute(reference, task.id,
    { tool: "read_resource", targetType: "artifact", targetId, section: "body", cursor: options.cursor },
    { turnExecutionId: "turn:document", ...options });
  return { dir, store, artifacts, read, main, task, project, open, context, create, body };
}

// Image tests instrument the synchronous storage and authorization boundaries directly.
const imageFixture = t => fixture(t, "codex-app-server", ArtifactService);

const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const screenshotHash = createHash("sha256").update(screenshot).digest("hex");

function screenshotTool(f, key, metadata = f.context) {
  return callArtifactDynamicTool(f.artifacts, {
    metadata, tool: "corptie_artifact_create",
    arguments: { title: "fixed.png", source: { type: "image", base64: screenshot.toString("base64") },
      mime_type: "image/png", idempotency_key: key }
  });
}

// Count calls at the local database adapter, excluding the counter queries,
// transaction control and file I/O. No SQL text or bindings leave this fixture.
async function countArtifactSQL(store, operation) {
  const db = store.db;
  const changes = () => db.get("SELECT total_changes() AS n").n;
  const before = changes(), methods = ["get", "all", "iterate", "run"];
  const original = new Map(methods.map(name => [name, db[name]]));
  const counts = { reads: 0, writes: 0, taskLookups: 0, grantLookups: 0, bindingChecks: 0, joinedGrants: 0, rowsChanged: 0 };
  for (const [name, fn] of original) {
    db[name] = function (sql, ...args) {
      if (name !== "run") {
        counts.reads++;
        if (/\bFROM\s+tasks\b/i.test(sql)) counts.taskLookups++;
        if (/\b(?:FROM|JOIN)\s+artifact_(?:versions|references)\b/i.test(sql)) counts.grantLookups++;
        if (/FROM\s+logical_sessions\s+l\s+JOIN\s+sessions\s+s\b/i.test(sql)
            && /JOIN\s+provider_thread_bindings\s+b\b/i.test(sql)) counts.bindingChecks++;
        if (/JOIN\s+artifact_references\s+r\s+ON\s+r.reference_id\s*=\s*\?/i.test(sql)
            && /JOIN\s+artifact_versions\s+v\b/i.test(sql)) counts.joinedGrants++;
      } else if (/^\s*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i.test(sql)) counts.writes++;
      return fn.call(this, sql, ...args);
    };
  }
  let result;
  try { result = await operation(); }
  finally { for (const [name, fn] of original) db[name] = fn; }
  counts.rowsChanged = changes() - before;
  return { result, counts };
}

test("isolated PNG tool replay preserves the fixed reference, original bytes and read/write budget", async t => {
  const f = await imageFixture(t);
  const create = () => screenshotTool(f, "png-retry");
  const first = await countArtifactSQL(f.store, create);
  // Simulate a lost response after storage commits and before the reply is published.
  const replay = await countArtifactSQL(f.store, create);
  t.diagnostic(JSON.stringify({ first: first.counts, replay: replay.counts }));
  const { artifactId, referenceId } = first.result;
  assert.ok(artifactId && referenceId);
  assert.equal(first.result.version, 1);
  assert.equal(first.result.contentHash, screenshotHash);
  assert.equal(first.result.versions[0].storageKey, undefined);
  assert.ok(first.result.audit.every(event => !("details" in event)));
  assert.equal(replay.result.idempotentReplay, true);
  assert.equal(replay.result.artifactId, artifactId);
  assert.equal(replay.result.referenceId, referenceId);
  assert.equal(replay.result.versions.length, 1);
  assert.equal(replay.result.references.filter(r => r.referenceId === referenceId).length, 1);
  assert.equal(replay.counts.writes, 0);
  assert.equal(replay.counts.rowsChanged, 0);
  await assert.rejects(f.artifacts.create(f.context, { title: "fixed.png", mimeType: "image/png",
    content: Buffer.concat([screenshot, Buffer.of(0)]), idempotencyKey: "png-retry" }),
  { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
  const page = await callArtifactDynamicTool(f.artifacts, {
    tool: "corptie_artifact_get", metadata: f.context, turnExecutionId: "turn:png",
    arguments: { artifact_id: artifactId, reference_id: referenceId, version: 1, format: "base64" }
  });
  assert.equal(page.artifactId, artifactId);
  assert.equal(page.version, 1);
  assert.deepEqual(Buffer.from(page.content, "base64"), screenshot);
  assert.equal(page.complete, true);
  const api = new ClientResourceAPI({ store: f.store, artifacts: f.artifacts });
  for (const deviceId of ["desktop", "paired-tablet", "paired-phone"]) {
    const read = await api.read({ deviceId }, artifactId, new URLSearchParams({
      version: "1", referenceId, hash: screenshotHash, readId: "png-" + deviceId, offset: "0"
    }));
    assert.equal(read.artifactId, artifactId);
    assert.equal(read.version, 1);
    assert.equal(read.referenceId, referenceId);
    assert.equal(read.contentHash, screenshotHash);
    assert.equal(read.encoding, "base64");
    assert.deepEqual(Buffer.from(read.content, "base64"), screenshot);
  }
  assert.equal(first.result.versions[0].contentHash, screenshotHash);
  assert.equal(replay.result.versions[0].contentHash, screenshotHash);
  assert.equal(page.contentHash, screenshotHash);
  assert.equal(first.counts.bindingChecks, 1, "the Worker must recheck the active binding in its commit transaction");
  assert.equal(first.counts.taskLookups, 0);
});

test("local private PNG import and paired reads retain the same grant across a lost reply and refuse a swapped audience", async t => {
  const f = await imageFixture(t);
  const { dir, main, project, store, artifacts } = f;
  const other = f.open("other");
  assert.notEqual(main.logicalSessionId, other.logicalSessionId);
  const local = { kind: "local_user", projectId: project.id, actorId: "macos-local-user" };
  const path = join(dir, "mac.png");
  await writeFile(path, screenshot);
  const input = { title: "mac.png", path, logicalSessionId: main.logicalSessionId, visibility: "session_private",
    idempotencyKey: "local-png-receipt", relation: "handoff", versionPolicy: "fixed", required: true };
  const save = () => artifacts.importLocalFile(local, input);
  const first = await countArtifactSQL(store, save);
  const retried = await countArtifactSQL(store, save);
  const { artifact, receipt } = first.result;
  const { artifactId, referenceId, version, contentHash } = artifact;
  assert.ok(artifactId && referenceId);
  assert.equal(artifact.boundSessionId, main.sessionId);
  assert.equal(artifact.references[0].logicalSessionId, main.logicalSessionId);
  assert.equal(artifact.references[0].pinnedHash, screenshotHash);
  assert.equal(artifact.references[0].required, true);
  assert.equal(contentHash, screenshotHash);
  assert.equal(receipt.contentHash, contentHash);
  assert.equal(version, 1);
  assert.equal(retried.result.artifact.idempotentReplay, true);
  assert.equal(retried.result.artifact.artifactId, artifactId);
  assert.equal(retried.result.artifact.referenceId, referenceId);
  assert.equal(retried.counts.writes, 0);
  assert.equal(retried.counts.rowsChanged, 0);
  assert.equal(store.listArtifactVersions(artifactId).length, 1);
  assert.equal(store.listArtifactReferences({ artifactId }).length, 1);
  assert.equal(store.getArtifactReference(referenceId).sessionId, main.sessionId);
  assert.equal(Object.hasOwn(store.getArtifactReference(referenceId), "taskId"), false);
  const sameLength = Buffer.from(screenshot);
  sameLength[sameLength.length - 1] ^= 1;
  await writeFile(path, sameLength);
  await assert.rejects(save(), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
  await writeFile(path, screenshot);
  for (const changes of [{ required: false }, { logicalSessionId: other.logicalSessionId }, { relation: "test_plan" }])
    await assert.rejects(artifacts.importLocalFile(local, { ...input, ...changes }), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
  const inspector = new ClientInspectorAPI({ artifacts, databaseStore: createClientInspectorDatabase(store) });
  const page = (deviceId, owner = main, changes = {}) => inspector.read({ deviceId }, owner.logicalSessionId, "artifact",
    { id: artifactId, referenceId, version, contentHash, readId: "image-" + deviceId, offset: 0, ...changes });
  for (const device of ["ipad", "iphone"]) {
    const result = await page(device);
    assert.equal(result.artifactId, artifactId);
    assert.equal(result.referenceId, referenceId);
    assert.equal(result.version, version);
    assert.equal(result.contentHash, contentHash);
    assert.deepEqual(Buffer.from(result.content, "base64"), screenshot);
    assert.doesNotMatch(JSON.stringify(result), /sourcePath|storageKey|permissionSnapshot|providerBindingId/);
  }
  const peer = await inspector.readScope(other.logicalSessionId, { deviceId: "ipad" });
  await assert.rejects(page("ipad", other), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(page("ipad", other, { referenceId: undefined }), { code: "ARTIFACT_NOT_FOUND" });
  await assert.rejects(page("ipad", main, { version: 2 }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
  await assert.rejects(page("ipad", main, { contentHash: "a".repeat(64), readId: "wrong-hash" }),
    { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  await assert.rejects(inspector.perform(peer, "artifact.unreference", { id: referenceId, confirmed: true }),
    { code: "ARTIFACT_REFERENCE_NOT_FOUND" });
  await assert.rejects(inspector.perform(peer, "artifact.reference", { id: artifactId, version, relation: "handoff" }),
    { code: "ARTIFACT_REFERENCE_TARGET_FORBIDDEN" });
  assert.equal(store.getArtifactReference(referenceId).revokedAt, null);
  const grant = artifacts.createReference(local, artifactId, { logicalSessionId: main.logicalSessionId, relation: "test_plan", version });
  artifacts.revokeReference(local, referenceId, "withdraw");
  await assert.rejects(save(), { code: "ARTIFACT_IDEMPOTENCY_STATE_INVALID" });
  await assert.rejects(page("ipad"), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  assert.equal((await page("iphone", main, { referenceId: grant.referenceId, readId: "new-grant" })).contentHash, contentHash);
  retireWorkerFixture(store, main.logicalSessionId);
  // Retirement invalidates the paired device’s Session scope before reading a grant.
  await assert.rejects(page("ipad", main, { referenceId: grant.referenceId }), { code: "SESSION_NOT_FOUND" });
  await assert.rejects(save(), { code: "ARTIFACT_REFERENCE_TARGET_FORBIDDEN" });
  t.diagnostic(JSON.stringify({ localPrivateCreate: first.counts, localPrivateRetry: retried.counts }));
});

test("inspector worker without a Task keeps imports private and pages by authorized Session without per-row reads", async t => {
  const f = await imageFixture(t);
  const { store, artifacts, project } = f;
  const owner = store.createOwnedSession({ logicalSessionId: "logical:mobile", projectId: project.id, title: "Mobile",
    sessionKind: "worker", agentId: store.getSession(f.main.sessionId).agentId, providerId: "codex-app-server" });
  const inspector = new ClientInspectorAPI({ artifacts, databaseStore: createClientInspectorDatabase(store),
    importFile: inspectorFileImporter({ store: { dataRoot: f.dir }, artifacts }) });
  const scope = await inspector.readScope(owner.logicalSessionId, { deviceId: "paired" });
  assert.equal(scope.session.workerSessionId, owner.logicalSessionId);
  const file = { fileName: "fixed.png", dataBase64: screenshot.toString("base64") };
  const create = () => inspector.perform(scope, "artifact.import", file, "same-import-key");
  const first = await create();
  assert.deepEqual(Object.keys(first).sort(), ["artifactId", "contentHash", "referenceId", "version"]);
  assert.equal(first.contentHash, screenshotHash);
  assert.deepEqual(await create(), first);
  const saved = store.getArtifact(first.artifactId);
  assert.equal(saved.visibility, "session_private");
  assert.equal(saved.boundSessionId, owner.historicalSessionId);
  const one = await countArtifactSQL(store, () => inspector.artifactPage(scope, 0));
  assert.equal(one.result.items.length, 1);
  assert.equal(one.result.items[0].references[0].logicalSessionId, owner.logicalSessionId);
  assert.equal(one.result.items[0].references[0].referenceId, first.referenceId);
  assert.ok(!JSON.stringify(one.result).includes("storageKey"));
  const local = { kind: "local_user", projectId: project.id };
  const measureProject = () => countArtifactSQL(store, () => artifacts.list(local, { currentProjectOnly: true, limit: 21 }));
  const projectOne = await measureProject();
  assert.equal(projectOne.result.length, 1);
  assert.equal(projectOne.result[0].references[0].referenceId, first.referenceId);
  const shared = await artifacts.create(local, { title: "Shared", content: "same project", visibility: "project_private" });
  const source = await artifacts.create(local, { title: "Private", content: "another session", visibility: "session_private",
    logicalSessionId: f.main.logicalSessionId, idempotencyKey: "foreign" });
  const refs = [];
  for (let i = 0; i < 20; i++) {
    const item = await inspector.perform(scope, "artifact.create",
      { title: "Page " + i, content: "draft", relation: "handoff", versionPolicy: "fixed" }, "page-" + i);
    refs.push(item.referenceId);
  }
  const many = await countArtifactSQL(store, () => inspector.artifactPage(scope, 0));
  assert.equal(many.counts.reads, one.counts.reads);
  assert.equal(many.counts.writes, 0);
  assert.equal(many.result.items.length, 20);
  assert.equal(many.result.nextOffset, 20);
  const tail = await inspector.artifactPage(scope, many.result.nextOffset);
  assert.equal(tail.nextOffset, null);
  const all = [...many.result.items, ...tail.items];
  assert.deepEqual(new Set(all.map(row => row.references[0].referenceId)), new Set([first.referenceId, ...refs]));
  assert.ok(!all.some(row => [source.artifactId, shared.artifactId].includes(row.artifactId)));
  const sharedRead = await inspector.read({ deviceId: "paired" }, owner.logicalSessionId, "artifact",
    { id: shared.artifactId, version: 1, readId: "shared-read" });
  assert.equal(sharedRead.content, "same project");
  const stale = { ...scope, routingVersion: scope.routingVersion + 1 };
  await assert.rejects(inspector.perform(stale, "artifact.import", file, "stale-key"), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
  await inspector.perform(scope, "artifact.revoke", { id: first.artifactId, confirmed: true });
  await assert.rejects(inspector.perform(scope, "artifact.supersede", { id: first.artifactId, confirmed: true }),
    { code: "ARTIFACT_REVOKED" });
  assert.equal(store.getArtifact(first.artifactId).status, "revoked");
  await assert.rejects(inspector.read({ deviceId: "paired" }, owner.logicalSessionId, "artifact", {
    id: first.artifactId, referenceId: first.referenceId, version: 1, contentHash: screenshotHash, readId: "withdrawn"
  }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  const projectPage = await measureProject();
  assert.equal(projectPage.result.length, 21);
  assert.equal(projectPage.counts.reads, projectOne.counts.reads);
  assert.equal(projectPage.counts.writes, 0);
  t.diagnostic(JSON.stringify({ inspectorOne: one.counts, inspectorFullPage: many.counts,
    projectOne: projectOne.counts, projectFullPage: projectPage.counts }));
});

test("local Session creation rolls back on lost grant or owner change before commit", async t => {
  const f = await imageFixture(t);
  const { store, artifacts, main, project } = f;
  const local = { kind: "local_user", actorId: "desktop", projectId: project.id };
  const input = { title: "fixed.png", mimeType: "image/png", content: screenshot, idempotencyKey: "atomic-grant",
    logicalSessionId: main.logicalSessionId, visibility: "session_private" };
  const insert = store.createArtifactReference.bind(store);
  store.createArtifactReference = () => { throw Object.assign(new Error("grant unavailable"), { code: "INJECTED_GRANT_FAILURE" }); };
  try { await assert.rejects(artifacts.create(local, input), { code: "INJECTED_GRANT_FAILURE" }); }
  finally { store.createArtifactReference = insert; }
  const original = artifacts.createDatabaseSteps.bind(artifacts);
  artifacts.createDatabaseSteps = function* (...args) {
    const phases = original(...args);
    let step = phases.next();
    while (!step.done) {
      const prepared = yield step.value;
      if (step.value.kind === "content") {
        store.db.run("UPDATE logical_sessions SET routing_version=routing_version+1 WHERE logical_session_id=?", [main.logicalSessionId]);
      }
      step = phases.next(prepared);
    }
    return step.value;
  };
  try { await assert.rejects(artifacts.create(local, input), { code: "ARTIFACT_SESSION_BINDING_INVALID" }); }
  finally { artifacts.createDatabaseSteps = original; }
  for (const table of ["artifacts", "artifact_versions", "artifact_references"])
    assert.equal(store.db.get("SELECT COUNT(*) AS n FROM " + table).n, 0);
  const other = store.createProject({ name: "Foreign", contributorAgentIds: [store.getSession(main.sessionId).agentId] });
  await assert.rejects(artifacts.create({ ...local, projectId: other.id }, input), { code: "ARTIFACT_REFERENCE_TARGET_FORBIDDEN" });
  await assert.rejects(artifacts.create(local, { ...input, boundSessionId: f.main.sessionId }), { code: "ARTIFACT_SCOPE_INVALID" });
  const [created, replay] = await Promise.all([artifacts.create(local, input), artifacts.create(local, input)]);
  assert.equal(created.referenceId, replay.referenceId);
  assert.equal(replay.idempotentReplay, true);
});

test("Mac sync PNG survives a lost admission receipt, projects to mobile and cannot outlive its grant", async t => {
  const f = await imageFixture(t);
  const { store, main, artifacts } = f;
  const session = store.getSession(main.sessionId);
  const reference = { ...main, metadata: { session } };
  const resources = new ChatResourceService({ store, artifacts, environmentRoot: f.dir });
  const { artifactId, referenceId } = await screenshotTool(f, "png-message");
  const pin = { artifactId, referenceId, version: 1, contentHash: screenshotHash };
  const binding = store.getLogicalSession(main.logicalSessionId).activeBinding;
  await resources.initialize();
  t.after(() => resources.close());
  const sourcePath = join(f.dir, "fixed.png");
  await writeFile(sourcePath, screenshot);
  const request = { ...pin, importId: "loopback-fixed-1", sha256: screenshotHash, sourcePath };
  const imported = await resources.importImage(reference, request);
  await rm(sourcePath);
  assert.deepEqual(await resources.importImage(reference, request), imported);
  assert.equal(imported.originalPath, null);
  assert.equal(imported.referenceId, referenceId);
  await assert.rejects(resources.importImage(reference, { ...request, referenceId: "artifact_reference:other" }),
    { code: "CHAT_IMAGE_IMPORT_CONFLICT" });
  const beforeSend = readSessionSync(store, session.id, null).revision;
  const identity = { deviceId: "mac-loopback" };
  const input = { schemaVersion: 1, requestId: "png-message-send", createdAt: new Date().toISOString(),
    text: "fixed", imageUploadIds: ["png-message-send-0"], imagePins: [pin] };
  const sync = { commandId: input.requestId, clientMessageId: "png-message-id", createdAt: input.createdAt };
  let imports = 0, admissions = 0;
  messageDomainHandlers.initializeReliableMessageSchema(store);
  const api = {
    reliableMessagesInFlight: new Map(), reliableAdmissions: new Map(),
    captureActiveMessageBinding: () => ({ reference, sessionId: session.id, assertCurrent() {
      assert.equal(store.getLogicalSession(main.logicalSessionId).activeBinding.bindingId, binding.bindingId);
    } }),
    messageStore: { readReliableMessageIntent: (...args) => messageDomainHandlers.readReliableMessageIntent(store, ...args) },
    images: { available: () => true, import: (_, image, owner, grant) =>
      resources.importImageData(owner, Buffer.from(image.dataBase64, "base64"), image.fileName, grant) },
    imageUploads: { resolve() { imports++; return { fileName: "fixed.png", dataBase64: screenshot.toString("base64") }; }, remove() {} },
    pruneExpiredReceipts() {},
    async admitReliableMessage(sessionId, message, source) {
      admissions++;
      const content = await resources.bindMessageImages(reference, normalizeConversationMessage(message));
      const result = messageDomainHandlers.admitUserMessage(store, { sessionId, binding, messageId: source.messageId,
        deliveryId: "delivery:png", agentId: session.agentId, text: content.text, content,
        source: { ...source, messageContent: content } });
      assert.equal(result.inserted, true);
      throw Object.assign(new Error("simulated lost commit acknowledgement"), { committed: true });
    }
  };
  const send = (value = input) => acceptReliableMessage(api, identity, main.logicalSessionId, value, () => identity, sync);
  const receipt = await send();
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.sessionId, main.logicalSessionId);
  api.reliableMessagesInFlight.clear(); // restart: only the durable receipt is available
  const replay = await countArtifactSQL(store, send);
  assert.equal(replay.result.messageId, receipt.messageId);
  assert.equal(replay.counts.writes, 0);
  assert.equal(imports, 1);
  assert.equal(admissions, 1);
  await assert.rejects(send({ ...input, imagePins: [{ ...pin, referenceId: "artifact_reference:swapped" }] }),
    { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(send({ ...input, imagePins: [] }), { code: "INVALID_MESSAGE" });
  const dto = publicClientMessage(store.getSessionItem(session.id, receipt.messageId));
  const [image] = dto.images;
  assert.equal(image.managedPath, imported.managedPath);
  const queued = readSessionSync(store, session.id, beforeSend);
  assert.ok(queued.changes.some(row => row.ops.some(op => op.op === "queue.update" && op.hiddenItemId === receipt.messageId)));
  assert.equal(startQueueMessage(store, store.getAgentTask(receipt.messageId)), true);
  const snapshot = await countArtifactSQL(store, () => readSessionSync(store, session.id, null));
  const delta = await countArtifactSQL(store, () => readSessionSync(store, session.id, queued.revision));
  const projected = snapshot.result.page.items.find(row => row.id === receipt.messageId);
  const change = delta.result.changes.flatMap(row => row.ops).find(op => op.messageId === receipt.messageId);
  assert.deepEqual(projected.images, dto.images);
  assert.deepEqual(change.item.images, dto.images);
  assert.equal(delta.result.revision, snapshot.result.revision);
  assert.deepEqual(readSessionSync(store, session.id, delta.result.revision), { revision: delta.result.revision });
  for (const measured of [snapshot, delta]) {
    assert.equal(measured.counts.grantLookups, 0);
    assert.equal(measured.counts.writes, 0);
  }
  const expectedPin = expectedImagePin(new URLSearchParams(pin));
  const protectedRead = await countArtifactSQL(store, () => resources.readImage(reference, image.managedPath, { expectedPin }));
  assert.deepEqual(protectedRead.result.data, screenshot);
  assert.equal(protectedRead.counts.grantLookups, 2, "one indexed grant check on each side of file I/O");
  assert.equal(protectedRead.counts.reads, 2);
  assert.equal(protectedRead.counts.joinedGrants, 2);
  assert.equal(protectedRead.counts.writes, 0);
  await assert.rejects(resources.readImage(reference, image.managedPath, { expectedPin: { ...pin, version: 2 } }),
    { code: "INVALID_MESSAGE" });
  for (const [key, value] of Object.entries(pin)) assert.equal(image[key], value);
  assert.ok(!("originalPath" in image) && !("storageKey" in image) && !JSON.stringify(dto).includes(f.dir));
  const catalog = new ClientResourceAPI({ store, artifacts });
  const query = new URLSearchParams({ version: "1", referenceId, hash: screenshotHash, readId: "tablet-png" });
  for (const deviceId of ["paired-tablet", "paired-phone"]) {
    const mobile = await catalog.read({ deviceId }, artifactId, query);
    assert.equal(mobile.referenceId, image.referenceId);
    assert.equal(mobile.contentHash, image.contentHash);
    assert.equal(mobile.version, image.version);
    assert.deepEqual(Buffer.from(mobile.content, "base64"), screenshot);
    const original = await resources.readImage(reference, image.managedPath);
    assert.deepEqual(original.data, screenshot);
  }
  const wrong = new URLSearchParams(query);
  wrong.set("referenceId", "artifact_reference:other");
  await assert.rejects(catalog.read(identity, artifactId, wrong), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  wrong.append("referenceId", referenceId);
  await assert.rejects(catalog.read(identity, artifactId, wrong), { code: "INVALID_QUERY" });
  await assert.rejects(resources.readImage({ ...reference, sessionId: "session:wrong" }, image.managedPath),
    { code: "CHAT_IMAGE_FORBIDDEN" });
  await assert.rejects(resources.importImageData(reference, screenshot, "fixed.png", { ...pin, contentHash: "0".repeat(64) }),
    { code: "INVALID_MESSAGE" });
  const user = { kind: "local_user", projectId: f.project.id };
  const exportRequest = { action: "export_chunk", offset: 0, referenceId, hash: screenshotHash, version: 1, confirmed: true,
    expectedRevision: store.getArtifact(artifactId).resourceVersion };
  const exported = await catalog.command(identity, artifactId, exportRequest);
  assert.equal(exported.referenceId, referenceId);
  assert.deepEqual(Buffer.from(exported.dataBase64, "base64"), screenshot);
  await assert.rejects(catalog.command(identity, artifactId, { ...exportRequest, hash: "0".repeat(64) }),
    { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  artifacts.revokeReference(user, referenceId, "removed");
  await assert.rejects(catalog.read(identity, artifactId, query), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(catalog.command(identity, artifactId, { action: "publish", content: "replacement",
    version: 1, referenceId, hash: screenshotHash, expectedRevision: store.getArtifact(artifactId).resourceVersion }),
  { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(resources.readImage(reference, image.managedPath), { code: "CHAT_IMAGE_FORBIDDEN" });
  await assert.rejects(resources.bindMessageImages(reference, dto), { code: "CHAT_IMAGE_FORBIDDEN" });
  await assert.rejects(resources.importImage(reference, request), { code: "CHAT_IMAGE_FORBIDDEN" });
  await assert.rejects(catalog.command(identity, artifactId, { ...exportRequest,
    expectedRevision: store.getArtifact(artifactId).resourceVersion }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  t.diagnostic(JSON.stringify({ receiptReplay: replay.counts, admissions, imports, snapshot: snapshot.counts,
    delta: delta.counts, protectedRead: protectedRead.counts }));
});

test("PNG fixed locator remains reachable past the first 100 grants without per-grant Task reads", async t => {
  const f = await imageFixture(t);
  const { artifactId, referenceId } = await screenshotTool(f, "png-old-grant");
  const db = new ClientResourceDatabase(f.store, true);
  const measure = () => countArtifactSQL(f.store, () => db.detail(artifactId, 1, referenceId));
  const initial = await measure();
  for (let index = 0; index < 102; index++) {
    f.store.createArtifactReference({ referenceId: "artifact_reference:recent-" + index, artifactId, projectId: f.project.id,
      sessionId: f.main.sessionId, relation: "handoff", required: true, versionPolicy: "fixed", pinnedVersion: 1,
      actorId: "local-user", authorizedAt: "2099-12-01T00:00:00.000Z" });
  }
  const page = await measure();
  assert.equal(page.result.referencesTruncated, true);
  assert.equal(page.result.references.length, 100);
  assert.equal(page.result.references[0].id, referenceId);
  assert.equal(page.counts.reads, initial.counts.reads);
  assert.equal(page.counts.taskLookups, 0);
  assert.equal(page.counts.writes, 0);
  f.artifacts.revokeReference({ kind: "local_user", projectId: f.project.id }, referenceId, "removed");
  assert.throws(() => db.detail(artifactId, 1, referenceId), { code: "REFERENCE_NOT_FOUND" });
  assert.equal(db.detail(artifactId, 1).references.length, 100);
  t.diagnostic(JSON.stringify({ single: initial.counts, many: page.counts }));
});

test("worker and Session routes retain one projection grant without a legacy lookup", async t => {
  const f = await imageFixture(t);
  const { store, project, task, main, artifacts } = f;
  const { artifactId, referenceId, version, contentHash } = await screenshotTool(f, "historical-png");
  assert.equal(store.getArtifact(artifactId).boundSessionId, main.sessionId);
  assert.equal(store.getArtifactReference(referenceId).sessionId, main.sessionId);
  assert.equal(store.selectAll("PRAGMA table_info(artifacts)").some(c => c.name === "bound_task_id"), false);
  assert.equal(store.selectAll("PRAGMA table_info(artifact_references)").some(c => c.name === "task_id"), false);
  const page = async (prefix, path) => {
    let result;
    const handled = await handleSessionArtifactHttp({ request: { method: "GET" }, response: {}, service: artifacts,
      url: new URL("http://local" + prefix + path + "/artifacts?includeTotal=true"), prefix, actorId: "local-user",
      revalidate() {}, sendJson(_, status, body) { assert.equal(status, 200); result = body; } });
    assert.equal(handled, true);
    return result;
  };
  const workerPage = await countArtifactSQL(store, () => page("", "/worker-sessions/" + encodeURIComponent(task.id)));
  const canonical = await countArtifactSQL(store, () => page("/client/v1", "/sessions/" + encodeURIComponent(main.logicalSessionId)));
  t.diagnostic(JSON.stringify({ worker: workerPage.counts, canonical: canonical.counts }));
  assert.deepEqual(canonical.result, workerPage.result);
  assert.equal(canonical.result.totalCount, 1);
  assert.equal(canonical.result.artifacts[0].references[0].referenceId, referenceId);
  assert.equal(canonical.result.artifacts[0].versions[0].storageKey, undefined);
  assert.equal(workerPage.counts.reads, canonical.counts.reads);
  assert.equal(workerPage.counts.writes + canonical.counts.writes, 0);
  const input = { ...main, projectId: project.id, artifactId, referenceId, version, contentHash };
  assert.deepEqual((await artifacts.readMessageImage(input)).data, screenshot);
  retireWorkerFixture(store, main.logicalSessionId);
  await assert.rejects(artifacts.readMessageImage(input), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  assert.equal(store.countArtifactsReferencedByWorkerSession(task.id), 0);
});

test("path-based legacy publish receipts replay the exact request after ownership migration", async t => {
  const { store, artifacts, project, main } = await imageFixture(t);
  const actor = { kind: "local_user", projectId: project.id };
  const row = { artifactId: "artifact:migrated", projectId: project.id, actorId: main.sessionId, createdAt: "now" };
  store.createArtifactMetadata({ ...row, title: "Notes", scope: "session", visibility: "session_private", boundSessionId: main.sessionId });
  store.createArtifactVersion({ ...row, version: 2, byteLength: 5, mimeType: "text/markdown", approvalStatus: "approved" });
  store.updateArtifact(row.artifactId, { currentVersion: 2 });
  store.createArtifactReference({ ...row, referenceId: "ref", sessionId: main.sessionId, relation: "handoff", required: false,
    versionPolicy: "fixed", pinnedVersion: 2, authorizedAt: "now" });
  const contentHash = createHash("sha256").update("saved").digest("hex");
  const original = { artifactId: row.artifactId, taskId: "task:original", expectedResourceVersion: 1, expectedPinnedVersion: 1,
    contentHash, mimeType: "text/markdown", summary: "summary", approvalStatus: "approved", referenceId: "ref" };
  const actorScopeId = "local-actor:local-user", idempotencyKey = "original";
  // A migrated signature includes the original serialized selector. The live
  // authorization still resolves only the current logical owner and its grant.
  store.records.artifact.saveOwnershipReceipt("artifact-publish:" + actorScopeId, idempotencyKey,
    createHash("sha256").update(JSON.stringify(original)).digest("hex"), JSON.stringify({
      logical_session_id: main.logicalSessionId, legacy_task_id: original.taskId,
      project_id: project.id, artifact_id: row.artifactId, reference_id: "ref", version: 2
    }));
  assert.equal(store.getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey, "logical:other"), null);
  const replay = patch => artifacts.publishAndRepin(actor, row.artifactId, { ...main, idempotencyKey, content: "saved",
    referenceId: "ref", summary: "summary", expectedResourceVersion: 1, expectedPinnedVersion: 1, ...patch });
  const before = store.selectOne("SELECT total_changes() AS n").n;
  const result = await replay();
  assert.equal(result.idempotentReplay, true);
  assert.equal(result.contentHash, contentHash);
  for (const patch of [{ content: "changed" }, { referenceId: "other" }, { expectedPinnedHash: contentHash }])
    await assert.rejects(replay(patch), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
  assert.equal(store.selectOne("SELECT total_changes() AS n").n, before);

  artifacts.revokeReference(actor, "ref", "withdrawn");
  await assert.rejects(replay(), { code: "ARTIFACT_PUBLISH_NEEDS_REPAIR" });
});

test("native logical worker pins a private PNG and replays without any Task identity or lookup", async t => {
  const f = await imageFixture(t);
  const { store, project, artifacts } = f;
  const logicalSessionId = "logical:png-native";
  const agentId = store.getSession(f.main.sessionId).agentId;
  const owner = { logicalSessionId, projectId: project.id, sessionKind: "worker", agentId,
    title: "Native", providerId: "codex-app-server" };
  store.createOwnedSession(owner);
  const route = store.createLogicalSessionRoute({ ...owner, legacySessionId: logicalSessionId,
    providerThreadId: "thread:png-native", providerSessionId: "thread:png-native", boundCwd: f.dir });
  const native = { sessionId: logicalSessionId, logicalSessionId, providerBindingId: route.activeBinding.bindingId,
    routingVersion: route.routingVersion };
  const save = () => screenshotTool(f, "native-png", native);
  const first = await countArtifactSQL(store, save);
  const replay = await countArtifactSQL(store, save);
  t.diagnostic(JSON.stringify({ nativeCreate: first.counts, nativeReplay: replay.counts }));
  assert.equal(first.counts.taskLookups, 0);
  assert.equal(replay.counts.taskLookups, 0);
  assert.equal(replay.counts.writes, 0);
  assert.equal(replay.result.idempotentReplay, true);
  assert.equal(first.result.boundSessionId, logicalSessionId);
  assert.equal(Object.hasOwn(first.result, "boundTaskId"), false);
  const { artifactId, referenceId, version, contentHash } = first.result;
  const pin = { artifactId, referenceId, version, contentHash };
  for (const [key, value] of Object.entries(pin)) assert.equal(replay.result[key], value);
  const request = { ...pin, logicalSessionId, sessionId: logicalSessionId, projectId: project.id,
    bindingId: native.providerBindingId, routingVersion: native.routingVersion, forSubmission: true };
  assert.deepEqual((await artifacts.readMessageImage(request)).data, screenshot);
  for (const change of [{ projectId: "project:other" }, { sessionId: f.main.sessionId }, { ...f.main },
    { logicalSessionId: f.main.logicalSessionId }, { bindingId: "binding:old" }, { routingVersion: route.routingVersion + 1 }]) {
    await assert.rejects(artifacts.readMessageImage({ ...request, ...change }), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  }
  await assert.rejects(artifacts.get(f.context, artifactId, { ...pin, turnExecutionId: "turn:foreign" }),
    { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  const local = { kind: "local_user", projectId: project.id };
  const target = { logicalSessionId, relation: "handoff", version, versionPolicy: "fixed", reuseExisting: true };
  const grant = artifacts.createReference(local, artifactId, target);
  assert.equal(grant.logicalSessionId, logicalSessionId);
  assert.equal(artifacts.createReference(local, artifactId, target).referenceId, grant.referenceId);
  assert.throws(() => artifacts.createReference(local, artifactId, { ...target, sessionId: f.main.sessionId }),
    { code: "ARTIFACT_REFERENCE_TARGET_REQUIRED" });
  artifacts.revokeReference(local, referenceId, "removed");
  await assert.rejects(artifacts.readMessageImage(request), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  assert.deepEqual((await artifacts.readMessageImage({ ...request, referenceId: grant.referenceId })).data, screenshot);
  await assert.rejects(save(), { code: "ARTIFACT_IDEMPOTENCY_STATE_INVALID" });
});

test("an authenticated tool cannot silently follow a replacement Provider binding", async t => {
  const f = await imageFixture(t);
  const capture = { ...f.context, routingVersion: f.store.getLogicalSession(f.main.logicalSessionId).routingVersion };
  for (const mismatch of [{ sessionId: "session:other" }, { logicalSessionId: "logical:other" },
    { providerBindingId: "binding:replacement" }, { routingVersion: capture.routingVersion + 1 }]) {
    const invocationContext = { revalidate: () => ({ metadata: { ...capture, ...mismatch } }) };
    await assert.rejects(artifactAuthorityDTO({ ...capture, invocationContext }), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
    await assert.rejects(f.artifacts.create({ ...capture, invocationContext },
      { title: "wrong", content: screenshot, idempotencyKey: "wrong-route" }), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
  }
  assert.equal(f.store.listArtifactsByProject(f.project.id).length, 0);
});

test("an exact Session patch repins once, restores its receipt and refuses a revoked pin", async t => {
  const f = await imageFixture(t);
  const { main, project, store, artifacts } = f;
  const created = await artifacts.create(f.context, { content: "original", title: "Session text", idempotencyKey: "create-base" });
  const hash = text => createHash("sha256").update(text).digest("hex");
  const patch = (changes = {}) => callArtifactDynamicTool(artifacts, { metadata: f.context, tool: "corptie_artifact_patch",
    arguments: { artifact_id: created.artifactId, version: 1, reference_id: created.referenceId,
      content_hash: hash("original"), idempotency_key: "patch-base",
      edits: [{ old_text: "original", new_text: "edited" }], ...changes } });
  await assert.rejects(patch({ content_hash: hash("different") }), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  const result = await patch();
  assert.equal(result.referenceId, created.referenceId);
  assert.equal(result.version, 2);
  assert.equal(result.contentHash, hash("edited"));
  assert.equal(store.getArtifactReference(created.referenceId).pinnedVersion, 2);
  const retry = await countArtifactSQL(store, patch);
  assert.equal(retry.result.idempotentReplay, true);
  assert.equal(retry.result.contentHash, result.contentHash);
  assert.equal(retry.counts.writes, 0);
  artifacts.revokeReference({ kind: "local_user", projectId: project.id }, created.referenceId, "withdraw");
  await assert.rejects(patch(), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  assert.equal(store.listArtifactVersions(created.artifactId).length, 2);
});

test("project publication honors an explicit inspector grant even when the project is shared", async t => {
  const f = await imageFixture(t);
  const { artifacts, project, main, store } = f;
  const peer = f.open("peer");
  const local = { kind: "local_user", projectId: project.id };
  const shared = await artifacts.create(local, { title: "Project", content: "v1" });
  const grant = artifacts.createReference(local, shared.artifactId, {
    logicalSessionId: main.logicalSessionId, version: 1, relation: "handoff" });
  const inspector = new ClientInspectorAPI({ artifacts, databaseStore: createClientInspectorDatabase(store) });
  const publish = async (target, changes = {}) => inspector.perform(
    await inspector.readScope(target.logicalSessionId, { deviceId: "ipad" }), "artifact.publish", {
      id: shared.artifactId, referenceId: grant.referenceId, content: "v2",
      expectedPinnedVersion: 1, expectedPinnedHash: createHash("sha256").update("v1").digest("hex"), ...changes
    }, "shared-update");
  await assert.rejects(publish(peer), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(publish(main, { expectedPinnedVersion: 2 }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
  await assert.rejects(publish(main, { expectedPinnedHash: "0".repeat(64) }), { code: "ARTIFACT_REFERENCE_PIN_CONFLICT" });
  assert.equal(store.getArtifact(shared.artifactId).currentVersion, 1);
  assert.equal((await publish(main)).version.version, 2);
  assert.equal(store.getArtifactReference(grant.referenceId).pinnedVersion, 1);
  artifacts.revokeReference(local, grant.referenceId, "withdraw");
  await assert.rejects(publish(main), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  assert.equal(store.getArtifact(shared.artifactId).currentVersion, 2);
});

for (const change of ["route", "permissions", "ownership revision", "active Worker"]) test("isolated PNG cannot commit after a change to " + change, async t => {
  const f = await imageFixture(t);
  const createSteps = f.artifacts.createDatabaseSteps.bind(f.artifacts);
  let preparedID;
  // Exercise the real content and rollback phases. Change only this in-memory
  // fixture's execution binding between the file yield and transaction resume.
  f.artifacts.createDatabaseSteps = function* (...args) {
    const phases = createSteps(...args);
    let step = phases.next();
    while (!step.done) {
      const prepared = yield step.value;
      if (step.value.kind === "content") {
        preparedID = step.value.args[0];
        f.store.runInTransaction(() => {
          if (change === "ownership revision") {
            f.store.db.run("UPDATE logical_sessions SET ownership_revision=ownership_revision+1 WHERE logical_session_id=?",
              [f.main.logicalSessionId]);
            return;
          }
          if (change === "active Worker") {
            retireWorkerFixture(f.store, f.task.id);
            return;
          }
          if (change === "permissions") {
            f.store.db.run("UPDATE provider_thread_bindings SET permission_snapshot_json = ? " +
              "WHERE logical_session_id = ? AND state = 'active'", [JSON.stringify({ restricted: true }), f.main.logicalSessionId]);
            return;
          }
          f.store.db.run("UPDATE logical_sessions SET routing_version = routing_version + 1 WHERE logical_session_id = ?",
            [f.main.logicalSessionId]);
          f.store.db.run("UPDATE provider_thread_bindings SET routing_version = routing_version + 1, binding_id = ? " +
            "WHERE logical_session_id = ? AND state = 'active'", ["binding:new", f.main.logicalSessionId]);
        });
      }
      step = phases.next(prepared);
    }
    return step.value;
  };
  const key = "png-binding-cutover";
  await assert.rejects(screenshotTool(f, key), error =>
    ["ARTIFACT_SESSION_BINDING_INVALID", "ARTIFACT_TASK_FORBIDDEN", "SESSION_BINDING_CHANGED"].includes(error.code));
  assert.ok(preparedID);
  if (change === "active Worker") {
    assert.equal(f.store.getLogicalSession(f.main.logicalSessionId), null);
    assert.equal(f.store.getLogicalSessionByLegacySessionId(f.main.sessionId), null);
  }
  else assert.equal(f.store.getLogicalSessionByLegacySessionId(f.main.sessionId).activeBinding.bindingId,
    change === "route" ? "binding:new" : f.main.bindingId);
  for (const table of ["artifacts", "artifact_versions", "artifact_references", "artifact_worker_create_operations"]) {
    assert.equal(f.store.db.get("SELECT COUNT(*) AS n FROM " + table + " WHERE artifact_id = ?", [preparedID]).n, 0, table);
  }
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`retired Worker cannot reuse attachment receipts or submit an earlier pin (${provider})`, async t => {
    const f = await fixture(t, provider, ArtifactService);
    const { store, main, artifacts, context, task } = f;
    const { artifactId, referenceId, version, contentHash } = await screenshotTool(f, "authority");
    const pin = { artifactId, referenceId, version, contentHash };
    const image = { ...pin, managedPath: pinnedImagePath("fixture", pin) };
    const session = store.getSession(main.sessionId);
    const binding = store.getLogicalSession(main.logicalSessionId).activeBinding;
    const submit = { ...main, ...pin, projectId: f.project.id, routingVersion: binding.routingVersion, forSubmission: true };
    assert.deepEqual((await artifacts.readMessageImage(submit)).data, screenshot);
    const bindingFailure = { code: "ARTIFACT_SESSION_BINDING_INVALID" };
    store.db.run("UPDATE provider_thread_bindings SET routing_version=routing_version+1 WHERE binding_id=?", [main.bindingId]);
    await assert.rejects(screenshotTool(f, "authority"), bindingFailure);
    store.db.run("UPDATE provider_thread_bindings SET routing_version=? WHERE binding_id=?", [binding.routingVersion, main.bindingId]);
    store.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id=?", [task.id]);
    await assert.rejects(screenshotTool(f, "authority"), bindingFailure);
    for (const actor of [context, { sessionId: session.id }]) {
      await assert.rejects(artifacts.get(actor, artifactId, { ...pin, turnExecutionId: "turn:retired" }), bindingFailure);
    }
    await assert.rejects(artifacts.readMessageImage(submit), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
    const deliveryId = "delivery:retired", messageId = "message:retired";
    assert.throws(() => messageDomainHandlers.admitUserMessage(store, {
      sessionId: session.id, binding, deliveryId, messageId, agentId: session.agentId, text: "stale",
      content: { text: "stale", images: [image] }, source: { type: "desktop" }
    }), { code: "SESSION_UNAVAILABLE" });
    assert.equal(store.getMessageDelivery(deliveryId), null);
    assert.equal(store.getAgentTask(messageId), null);
    // Archiving retains historical reads. Detaching the projection removes its audience.
    assert.deepEqual((await artifacts.readMessageImage({ ...submit, forSubmission: false })).data, screenshot);
    retireWorkerFixture(store, task.id);
    await assert.rejects(artifacts.readMessageImage({ ...submit, forSubmission: false }),
      { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  });
}

test("isolated PNG rejects stale routes, swapped product sessions and revoked pins", async t => {
  const f = await imageFixture(t);
  const { artifactId, referenceId } = await screenshotTool(f, "png-authority");
  const input = { version: 1, referenceId, contentHash: screenshotHash, turnExecutionId: "turn:png-auth" };
  await assert.rejects(screenshotTool(f, "stale", { ...f.context, providerBindingId: "binding:retired" }),
    { code: "ARTIFACT_SESSION_BINDING_INVALID" });
  await assert.rejects(f.artifacts.get({ ...f.context, sessionId: "session:unrelated" }, artifactId, input),
    { code: "ARTIFACT_SESSION_BINDING_INVALID" });
  await assert.rejects(f.artifacts.get(f.context, artifactId, { ...input, version: 2 }),
    { code: "ARTIFACT_VERSION_NOT_PINNED" });
  f.artifacts.revokeReference({ kind: "local_user", projectId: f.project.id }, referenceId, "removed");
  await assert.rejects(f.artifacts.get(f.context, artifactId, input), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});

test("async image host rejects retained-length tampering and revocation during the PNG file read", async t => {
  const f = await imageFixture(t);
  const { artifactId, referenceId, version, contentHash } = await screenshotTool(f, "async-png");
  const request = { ...f.main, projectId: f.project.id, artifactId, referenceId, version, contentHash };
  const files = createArtifactFileDomain(f.store, f.artifacts, context => context);
  const host = new AsyncArtifactService({ contentRoot: f.artifacts.contentRoot, store: {
    query() { assert.fail("Unexpected query"); },
    command() { assert.fail("Image reads cannot mutate the store"); },
    readArtifactMessageImage: async input => files.readArtifactMessageImage(input)
  } });
  t.after(() => host.close());
  const original = await host.readMessageImage(request);
  assert.equal(original.contentHash, screenshotHash);
  assert.equal(original.path, undefined);
  assert.deepEqual(original.data, screenshot);
  const readBytes = host.readVersionBytes.bind(host);
  host.readVersionBytes = async selected => {
    const bytes = await readBytes(selected);
    bytes[bytes.length - 1] ^= 1;
    return bytes;
  };
  await assert.rejects(host.readMessageImage(request), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  host.readVersionBytes = async selected => {
    const bytes = await readBytes(selected);
    f.artifacts.revokeReference({ kind: "local_user", projectId: f.project.id }, referenceId, "revoked while reading");
    return bytes;
  };
  await assert.rejects(host.readMessageImage(request), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
});

test("isolated PNG authorizes the exact hash before returning bytes", async t => {
  const f = await imageFixture(t);
  const { artifactId, referenceId } = await screenshotTool(f, "png-pin");
  await assert.rejects(f.artifacts.get(f.context, artifactId, { version: 1, referenceId,
    contentHash: "0".repeat(64), turnExecutionId: "turn:wrong-hash" }),
  error => ["ARTIFACT_VERSION_HASH_MISMATCH", "ARTIFACT_NOT_FOUND_OR_FORBIDDEN"].includes(error.code));
});

test("program reads a 77 KB UTF-8 document in pinned pages, even if a new version appears", async t => {
  const f = await fixture(t), content = "公式😀正文\n".repeat(4560), artifact = await f.create(content);
  const get = f.artifacts.get.bind(f.artifacts); let calls = 0;
  f.artifacts.get = async (...args) => {
    const page = await get(...args);
    if (++calls === 1) await f.artifacts.publishVersion({ kind: "local_user", projectId: f.project.id }, artifact.artifactId, { content: "new version" });
    return page;
  };
  const result = await f.body(artifact.artifactId);
  assert.equal(result.content, content); assert.equal(result.version, 1);
  assert.equal(result.complete, true); assert.equal(result.truncated, false);
  assert.equal(calls, 2); assert.equal(result.readReceiptIds.length, 2);
  assert.equal(result.range.byteLength, Buffer.byteLength(content)); assert.equal(result.nextCursor, null);
});

test("canonical ID, missing artifact prefix, Reference and immutable link resolve without guessing", async t => {
  const f = await fixture(t), artifact = await f.create("exact body"), version = f.store.getArtifactVersion(artifact.artifactId, 1);
  const source = f.store.listArtifactReferences({ artifactId: artifact.artifactId })[0];
  const digest = createHash("sha256").update("exact body").digest("hex");
  const original = await f.body(artifact.artifactId);
  assert.equal(original.content, "exact body");
  const ref = f.store.getArtifactReadReceipt(original.readReceiptIds[0]);
  for (const target of [artifact.artifactId.slice(9), ref.referenceId,
    `${artifact.artifactId}?version=${version.version}`, `${artifact.artifactId}?version=1&hash=${digest}`]) {
    const page = await f.body(target);
    assert.equal(page.content, "exact body");
    assert.deepEqual(page.readReceiptIds, original.readReceiptIds);
  }
  await assert.rejects(f.body(`${artifact.artifactId}?version=1&hash=${"0".repeat(64)}`), { code: "ARTIFACT_VERSION_HASH_MISMATCH" });
  assert.notEqual(source.referenceId, ref.referenceId);
  const separate = await f.body(source.referenceId);
  assert.equal(separate.content, "exact body");
  assert.notEqual(separate.readReceiptIds[0], ref.readReceiptId);
  assert.equal(f.store.getArtifactReadReceipt(separate.readReceiptIds[0]).referenceId, source.referenceId);
  assert.deepEqual(f.store.getArtifactReadReceipt(ref.readReceiptId), ref);
  assert.deepEqual(separate.turnBudget, original.turnBudget);
  assert.deepEqual((await f.body(source.referenceId)).readReceiptIds, separate.readReceiptIds);
  assert.deepEqual((await f.body(artifact.artifactId)).readReceiptIds, original.readReceiptIds);
  f.store.reconcileArtifactTurnReadUsage();
  const usage = f.store.getArtifactTurnReadUsage(f.main.logicalSessionId, f.main.bindingId, "turn:document");
  assert.equal(usage.uniquePages, 1);
  assert.equal(usage.uniqueBytes, Buffer.byteLength("exact body"));
  await f.artifacts.revokeReference(f.context, source.referenceId, "explicit grant revoked");
  await assert.rejects(f.body(source.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(f.body(`${artifact.artifactId}?version=2`), { code: "ARTIFACT_INVALID_INPUT" });
  await assert.rejects(f.body("artifact_reference:missing"), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  await assert.rejects(f.body("worker-work:missing"), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});

test("independent grants can read the same pages concurrently and retain separate text boundaries", async t => {
  const f = await fixture(t), content = "文😀".repeat(11000), artifact = await f.create(content);
  const source = f.store.listArtifactReferences({ artifactId: artifact.artifactId })[0];
  const [direct, scoped] = await Promise.all([f.body(source.referenceId), f.body(artifact.artifactId)]);
  for (const result of [direct, scoped]) {
    assert.equal(result.content, content);
    assert.equal(result.readReceiptIds.length, 2);
    assert.equal(result.turnBudget.uniqueBytesUsed, Buffer.byteLength(content));
    assert.equal(result.turnBudget.uniquePagesUsed, 2);
  }
  const references = result => result.readReceiptIds.map(id => f.store.getArtifactReadReceipt(id).referenceId);
  assert.deepEqual(references(direct), [source.referenceId, source.referenceId]);
  const [workReference, nextWorkReference] = references(scoped);
  assert.notEqual(workReference, source.referenceId);
  assert.equal(nextWorkReference, workReference);
  const replay = await f.body(source.referenceId);
  assert.deepEqual(replay.readReceiptIds, direct.readReceiptIds);
  assert.deepEqual(replay.turnBudget, direct.turnBudget);
});

test("a continuation must use its own grant's boundary across Turns", async t => {
  const f = await fixture(t), content = "页".repeat(52000), artifact = await f.create(content);
  const source = f.store.listArtifactReferences({ artifactId: artifact.artifactId })[0];
  const direct = await f.body(source.referenceId);
  const scoped = await f.body(artifact.artifactId);
  assert.equal(direct.truncated, true);
  assert.equal(scoped.content, direct.content);
  assert.deepEqual(scoped.turnBudget, direct.turnBudget);
  const forged = { ...JSON.parse(scoped.nextCursor), referenceId: source.referenceId };
  await assert.rejects(f.body(source.referenceId, f.main, {
    cursor: JSON.stringify(forged)
  }), { code: "ARTIFACT_RANGE_INVALID" });
  await assert.rejects(f.body(source.referenceId, f.main, {
    cursor: JSON.stringify(forged), turnExecutionId: "turn:forged-grant"
  }), { code: "ARTIFACT_RANGE_INVALID" });
  const rest = await f.body(artifact.artifactId, f.main, { cursor: scoped.nextCursor, turnExecutionId: "turn:rest" });
  assert.equal(scoped.content + rest.content, content);
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`main and authorized request/summary shadows read with their own identity (${provider})`, async t => {
    const f = await fixture(t, provider), artifact = await f.create("shared evidence");
    const request = f.open("request"), summary = f.open("summary");
    const privateFile = await f.artifacts.create(f.context, {
      title: "Private", content: "private evidence", idempotencyKey: "private-evidence"
    });
    const now = new Date().toISOString();
    f.store.db.run(`INSERT INTO coordination_requests(request_id,main_session_id,parent_worker_session_id,message_id,shadow_session_id,status,created_at,updated_at)
      VALUES ('request:test',?,?, 'message:input',?,'running',?,?)`, [f.main.logicalSessionId, f.task.id, request.logicalSessionId, now, now]);
    f.store.db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
      VALUES (?,?,?,'ready','{}',?,?)`, [f.main.logicalSessionId, f.task.id, summary.logicalSessionId, now, now]);
    for (const reference of [f.main, request, summary]) {
      const delegated = await f.body(privateFile.referenceId, reference);
      assert.equal(delegated.content, "private evidence");
      const result = await f.body(artifact.artifactId, reference);
      assert.equal(result.content, "shared evidence");
      const receipt = f.store.getArtifactReadReceipt(result.readReceiptIds[0]);
      assert.equal(receipt.logicalSessionId, reference.logicalSessionId);
      assert.equal(receipt.providerBindingId, reference.bindingId);
    }
    // The delegated read grant must not become Artifact write authority.
    await assert.rejects(f.artifacts.publishVersion({ sessionId: summary.sessionId, coordinationRead: true }, artifact.artifactId, { content: "forbidden" }), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
    f.store.db.run("UPDATE coordination_requests SET status='completed' WHERE request_id='request:test'");
    await assert.rejects(f.body(artifact.artifactId, request), { code: "COORDINATION_READ_SCOPE_INVALID" });
    f.store.db.run("UPDATE coordination_shadow_sessions SET state='failed'");
    await assert.rejects(f.body(artifact.artifactId, summary), { code: "COORDINATION_READ_SCOPE_INVALID" });
    for (const retired of [request, summary])
      await assert.rejects(f.body(privateFile.referenceId, retired), { code: "COORDINATION_READ_SCOPE_INVALID" });
  });
}

test("large document respects the existing read budget and resumes from an audited boundary in a new Turn", async t => {
  const f = await fixture(t), content = "正文😀".repeat(18000), artifact = await f.create(content);
  const first = await f.body(artifact.artifactId);
  assert.equal(first.complete, false); assert.equal(first.truncated, true);
  assert.equal(first.readBlocked.code, "ARTIFACT_TURN_READ_BUDGET_EXCEEDED");
  const rest = await f.body(artifact.artifactId, f.main, { cursor: first.nextCursor, turnExecutionId: "turn:next" });
  assert.equal(rest.complete, true); assert.equal(first.content + rest.content, content);
  const forged = JSON.parse(first.nextCursor); forged.offset++;
  await assert.rejects(f.body(artifact.artifactId, f.main, { cursor: JSON.stringify(forged), turnExecutionId: "turn:forged" }), { code: "ARTIFACT_RANGE_INVALID" });
  const injected = { ...JSON.parse(first.nextCursor), turnExecutionId: "turn:bypass" };
  await assert.rejects(f.body(artifact.artifactId, f.main, { cursor: JSON.stringify(injected) }), { code: "ARTIFACT_RANGE_INVALID" });
  assert.equal(f.store.getArtifactTurnReadUsage(f.main.logicalSessionId, f.main.bindingId, "turn:bypass"), null);
});

test("revocation, stale binding, unsupported binary and cancellation produce real read errors", async t => {
  const f = await fixture(t), artifact = await f.create("protected");
  const binary = await f.artifacts.create(f.context, { title: "binary", content: "bytes", mimeType: "application/octet-stream", scope: "project", idempotencyKey: "binary" });
  await assert.rejects(f.body(binary.artifactId), { code: "ARTIFACT_TEXT_ENCODING_INVALID" });
  await assert.rejects(f.body(artifact.artifactId, { ...f.main, bindingId: "stale" }), { code: "COORDINATION_READ_SCOPE_INVALID" });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.body(artifact.artifactId, f.main, { signal: controller.signal }), { name: "AbortError" });
  await f.artifacts.revokeArtifact(f.context, artifact.artifactId, "test revocation");
  await assert.rejects(f.body(artifact.artifactId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});

test("Reference revocation between pages cannot return a fabricated complete body", async t => {
  const f = await fixture(t), artifact = await f.create("页😀".repeat(12000));
  const reference = f.store.listArtifactReferences({ artifactId: artifact.artifactId })[0];
  const get = f.artifacts.get.bind(f.artifacts); let calls = 0;
  f.artifacts.get = async (...args) => {
    const page = await get(...args);
    if (++calls === 1) await f.artifacts.revokeReference(f.context, reference.referenceId, "revoked while reading");
    return page;
  };
  await assert.rejects(f.body(reference.referenceId), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});


async function digestFile(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

for (const provider of ["codex-app-server", "claude-sdk", "openclacky", "antigravity"]) {
  test('staged file delivery, failed publication, lost replies and download (' + provider + ')', async t => {
    const f = await fixture(t, provider);
    const command = (tool, args, metadata = f.context) => {
      assert.ok(Buffer.byteLength(JSON.stringify(args)) < 2048);
      return callArtifactDynamicTool(f.artifacts, { metadata, tool: "corptie_artifact_" + tool, arguments: args });
    };
    const stage = () => command("stage", { filename: "annotator.html" });
    const first = await stage();
    const sample = process.env.CORPTIE_TEST_ARTIFACT_FILE;
    if (sample) await copyFile(sample, first.path);
    else await writeFile(first.path, "<html>" + "a".repeat(850000) + "</html>");
    const bytes = (await stat(first.path)).size, hash = await digestFile(sample ?? first.path);
    const create = { title: "annotator.html", source: { type: "file", file_id: first.file_id }, idempotency_key: "file-create" };
    const other = f.open("second");
    await assert.rejects(command("create", create, { ...other, providerBindingId: other.bindingId }), { code: "ARTIFACT_STAGE_MISSING" });
    const created = await command("create", create);
    const { artifactId, referenceId } = created;
    assert.equal(created.contentHash, hash);
    assert.equal(created.byteLength, bytes);
    assert.ok(created.link.startsWith(artifactId + "?version=1&hash=" + hash));
    assert.equal(created.versions[0].storageKey, undefined);
    await assert.rejects(access(first.path), { code: "ENOENT" });
    assert.equal((await command("create", create)).idempotentReplay, true);
    await assert.rejects(command("create", { ...create, title: "changed" }), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
    const next = await stage();
    if (sample) await copyFile(sample, next.path);
    else await writeFile(next.path, "<html>" + "b".repeat(900000) + "</html>");
    const finalHash = await digestFile(next.path);
    const publish = { artifact_id: artifactId, expected_resource_version: created.resourceVersion, expected_pinned_version: 1,
      expected_pinned_hash: hash, reference_id: referenceId, source: { type: "file", file_id: next.file_id }, idempotency_key: "file-publish" };
    await assert.rejects(command("publish_version", { ...publish, expected_resource_version: created.resourceVersion + 7 }),
      { code: "ARTIFACT_RESOURCE_VERSION_CONFLICT" });
    assert.equal(await digestFile(next.path), finalHash);
    const result = await command("publish_version", publish);
    assert.equal(result.pinnedVersion, 2);
    assert.equal(result.contentHash, finalHash);
    assert.equal((await command("publish_version", publish)).idempotentReplay, true);
    assert.equal(f.store.getArtifact(artifactId).currentVersion, 2);
    await assert.rejects(access(next.path), { code: "ENOENT" });
    const api = new ClientResourceAPI({ store: f.artifacts.store, artifacts: f.artifacts });
    const user = { deviceId: "test-device" };
    const detail = await api.detail(user, artifactId, 2);
    const request = { version: 2, referenceId, expectedRevision: detail.resource.revision, confirmed: true };
    await assert.rejects(api.command(user, artifactId, { action: "export", ...request }), { code: "RESOURCE_ACTION_UNAVAILABLE" });
    const read = (offset, hash) => api.command(user, artifactId, { action: "export_chunk", ...request, offset, hash });
    const digest = createHash("sha256");
    let offset = 0, pages = 0;
    do {
      const page = await read(offset, offset ? finalHash : undefined);
      assert.equal(page.contentHash, finalHash);
      assert.equal(page.offset, offset);
      assert.ok(page.dataBase64.length <= 1048576);
      const chunk = Buffer.from(page.dataBase64, "base64");
      digest.update(chunk);
      pages++;
      offset += chunk.length;
      assert.equal(page.nextOffset, offset < result.byteLength ? offset : null);
      if (pages === 1) {
        await assert.rejects(read(offset, undefined), { code: "ARTIFACT_RANGE_INVALID" });
        await assert.rejects(read(offset, "f".repeat(64)));
      }
    } while (offset < result.byteLength);
    assert.equal(digest.digest("hex"), finalHash);
    assert.ok(pages > 1);
    if (sample) assert.equal(bytes, offset);
    t.diagnostic(JSON.stringify({ provider, bytes: offset, pages, versions: 2, integrity: "matched" }));
    await f.artifacts.revokeReference({ kind: "local_user", actorId: "user", projectId: f.project.id }, referenceId, "revoke");
    await assert.rejects(read(1, finalHash));
    await assert.rejects(command("publish_version", publish));
  });
}

test("stage rejects unsafe paths, non-regular files, stale bindings, extra fields and oversized inline text", async t => {
  const f = await fixture(t);
  const run = (tool, args, metadata = f.context) => callArtifactDynamicTool(f.artifacts,
    { metadata, tool: "corptie_artifact_" + tool, arguments: args });
  const create = (source, extra) => run("create", { source, title: "file", idempotency_key: "staged", ...extra });
  await assert.rejects(run("stage", { filename: "../escape" }));
  await assert.rejects(run("stage", { filename: "x.png" }, { ...f.context, providerBindingId: "binding:retired" }));
  await assert.rejects(create({ type: "text", text: "字".repeat(100000) }), { code: "ARTIFACT_SOURCE_INVALID" });
  await assert.rejects(create(undefined, { content: "legacy" }), { code: "ARTIFACT_SOURCE_INVALID" });
  await assert.rejects(create({ type: "file", file_id: "../escape" }));
  await assert.rejects(create({ type: "file", file_id: "id", path: "/tmp/a" }));
  const file = await run("stage", { filename: "test.txt" });
  const source = { type: "file", file_id: file.file_id };
  await assert.rejects(create(source), { code: "ARTIFACT_STAGE_MISSING" });
  const target = join(f.dir, "original.txt");
  await writeFile(target, "sensitive");
  for (const substitute of [symlink, link]) {
    await unlink(file.path);
    await substitute(target, file.path);
    await assert.rejects(create(source));
    await access(target);
  }
  assert.match(publicTurnFailureMessage("Incoming ACP data exceeds the configured 33554432 byte limit"), /文件引用/);
});

test("staged document references preserve fences and UTF-8 split boundaries around embedded video", () => {
  const text = ["\x60\x60\x60", "[hidden](artifact:ignored)", "\x60\x60\x60", "A".repeat(1100000),
    "[第一个](artifact:a)", "[第二个](artifact:b)"].join("\n");
  const scan = documentPinScanner();
  for (let pos = 0; pos < text.length; pos += 51001) scan.push(text.slice(pos, pos + 51001));
  assert.deepEqual(scan.finish(), linkedArtifactVersions(text));
});

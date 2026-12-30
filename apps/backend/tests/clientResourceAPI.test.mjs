import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ArtifactService } from "../src/application/artifactService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { ClientResourceAPI } from "../src/application/clientResourceAPI.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { rejectDevelopmentPreviewWrite } from "../src/application/backendHttpGuards.mjs";

test("Development allows catalog/immutable reads but never resource commands or imports", () => {
  const check = (path, method = "GET") => rejectDevelopmentPreviewWrite({ request: { method }, response: {}, url: new URL(path, "http://localhost"), developmentPreview: true, sendJson() {} });
  for (const path of ["/resources", "/resources/projects", "/resources/artifact%3Aone", "/resources/artifact%3Aone/read?version=1"]) {
    assert.equal(check(path), false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(check(path, method), true);
  }
  assert.equal(check("/resources/artifact%3Aone/commands"), true);
  assert.equal(check("/resources/artifact%3Aone/commands", "POST"), true);
});

test("resource catalog: scoped metadata, fixed versions, source discovery and authorized management", async t => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-resource-test-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  let id = 0;
  const artifacts = new ArtifactService({ store, contentRoot: join(directory, "objects"), idFactory: () => `resource-${++id}` });
  await artifacts.initialize();
  const api = new ClientResourceAPI({ store: projectWorkspaceTestStore(store), artifacts }), identity = { deviceId: "test-user" };
  const core = new CollaborationCore(store);
  const agent = store.createAgent({ name: "Resource Session", provider: "claude-sdk" });
  for (const projectId of ["work:a", "work:b"]) store.createProject({ id: projectId, name: projectId.replace(":", "-") });
  store.createWorkerSession({ id: "session:a", projectId: "work:a", title: "SDK", mainAgentId: agent.agentId });
  store.upsertSession({ id: "session:a", title: "SDK Session", provider: "claude-sdk", status: "running", sessionKind: "worker", agentId: agent.agentId, projectId: "work:a", workerSessionId: "session:a" });
  store.bindSessionToWorkerSession("session:a", "session:a", "work:a");
  if (!store.getLogicalSession("session:a")?.activeBinding) {
    store.createLogicalSessionRoute({ logicalSessionId: "session:a", legacySessionId: "session:a",
      providerId: "claude-sdk", providerThreadId: "thread:a", providerSessionId: "native:a", sessionKind: "worker",
      projectId: "work:a", boundCwd: directory, sessionName: "SDK Session" });
  }
  core.bindSession({ agentId: agent.agentId, sessionId: "session:a" });
  const worker = { actorId: agent.agentId, sessionId: "session:a", projectId: "work:a", workerSessionId: "session:a" };
  const local = projectId => ({ kind: "local_user", projectId });
  let created;
  try {
    await t.test("Project creation auto-references once and keeps the reference fixed after publish", async () => {
      created = await artifacts.create(worker, { scope: "project", title: "SDK design", summary: "SDK overview", content: "\\[夏普比率=\\frac{收益}{风险}\\]", idempotencyKey: "sdk-design" });
      assert.equal(created.references.length, 1); assert.equal(created.references[0].sessionId, "session:a");
      assert.equal(created.references[0].pinnedVersion, 1);
      await artifacts.create(worker, { scope: "project", title: "SDK design", summary: "SDK overview", content: "\\[夏普比率=\\frac{收益}{风险}\\]", idempotencyKey: "sdk-design" });
      assert.equal(store.listArtifactReferences({ artifactId: created.artifactId }).length, 1);
      const parallel = await Promise.all(Array.from({ length: 4 }, () => artifacts.create(worker, { scope: "project", title: "SDK design", summary: "SDK overview", content: "\\[夏普比率=\\frac{收益}{风险}\\]", idempotencyKey: "sdk-design" })));
      assert.equal(new Set(parallel.map(row => row.artifactId)).size, 1);
      await artifacts.publishVersion(local("work:a"), created.artifactId, { content: "new draft", approvalStatus: "draft", expectedResourceVersion: store.getArtifact(created.artifactId).resourceVersion });
      assert.equal(store.listArtifactReferences({ artifactId: created.artifactId })[0].pinnedVersion, 1);
    });
    await t.test("catalog publication cannot drop or replace a stale grant from the opened version", async () => {
      const id = created.artifactId, referenceId = created.references[0].referenceId;
      const input = { action: "publish", content: "replacement", expectedRevision: store.getArtifact(id).resourceVersion,
        referenceId, version: 1 };
      await assert.rejects(api.command(identity, id, { ...input, version: undefined }), { code: "RESOURCE_VERSION_INVALID" });
      await assert.rejects(api.command(identity, id, { ...input, version: 2 }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
      await assert.rejects(api.command(identity, id, { ...input, hash: "0".repeat(64) }), { code: "ARTIFACT_REFERENCE_PIN_CONFLICT" });
      await assert.rejects(api.command(identity, id, { ...input, referenceId: "artifact_reference:invalid" }),
        { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
      assert.equal(store.getArtifact(id).currentVersion, 2);
    });
    await t.test("metadata-only SQL pages filter before paging, bind cursors and include drafts", async () => {
      const projects = await api.projects(new URLSearchParams({ limit: "1" }));
      assert.equal(projects.items.length, 1); assert.equal(projects.hasMore, true);
      assert.equal((await api.projects(new URLSearchParams({ cursor: projects.nextCursor }))).items[0].id, "work:b");
      await artifacts.create(local("work:b"), { title: "Other Project", content: "secret body" });
      const legacy = await artifacts.create(worker, { scope: "project", title: "Legacy source-only", content: "legacy body", idempotencyKey: "legacy", associateWithSource: false });
      assert.equal(legacy.references.length, 0);
      const page = await api.list(new URLSearchParams({ projectId: "work:a", limit: "1" }));
      assert.equal(page.items.length, 1); assert.equal(page.hasMore, true);
      assert.equal(page.counts.all, 2);
      assert.equal(page.counts.draft + page.counts.approved, 2);
      assert.equal(page.counts.kept, 0);
      assert.equal(page.counts.delivered, 0);
      const next = await api.list(new URLSearchParams({ projectId: "work:a", limit: "1", cursor: page.nextCursor }));
      assert.equal(next.items.length, 1); assert.notEqual(page.items[0].id, next.items[0].id);
      const alphabetical = {projectId:"work:a",limit:"1",sort:"name"};
      const firstByName = await api.list(new URLSearchParams(alphabetical));
      const lastByName = await api.list(new URLSearchParams({...alphabetical,cursor:firstByName.nextCursor}));
      assert.equal(firstByName.items.length,1);
      assert.equal(lastByName.items.length,1);
      assert.ok(firstByName.items[0].title.toLowerCase() <= lastByName.items[0].title.toLowerCase());
      assert.notEqual(firstByName.items[0].id,lastByName.items[0].id);
      assert.equal(lastByName.nextCursor,null);
      await assert.rejects(() => api.list(new URLSearchParams({...alphabetical,cursor:page.nextCursor})),{code:"INVALID_CURSOR"});
      assert.equal(next.hasMore, false);
      assert.equal(next.counts, undefined);
      await assert.rejects(() => api.list(new URLSearchParams({ projectId: "work:b", cursor: page.nextCursor })), { code: "INVALID_CURSOR" });
      await assert.rejects(() => api.list(new URLSearchParams("limit=1&limit=2")), { code: "INVALID_QUERY" });
      await assert.rejects(() => api.list(new URLSearchParams({ limit: "101" })), { code: "INVALID_QUERY" });
      const source = artifacts.listForSession(local("work:a"), "session:a", "session:a");
      assert.ok(source.some(row => row.artifactId === legacy.artifactId));
      const draft = await api.list(new URLSearchParams({ projectId: "work:a", status: "draft", query: "SDK" }));
      assert.equal(draft.items.length, 1);
      assert.equal(draft.counts, undefined);
      assert.equal(draft.items[0].previewByteLength, Buffer.byteLength("new draft"));
      assert.equal(draft.items[0].previewState, "draft");
      const scoped = await api.list(new URLSearchParams({ sourceSessionId: "session:a" }));
      assert.equal(scoped.counts, undefined);
      assert.ok(scoped.items.some(item => item.id === created.artifactId));
      const byOwner = await api.list(new URLSearchParams({ sourceSessionId: worker.workerSessionId }));
      assert.deepEqual(byOwner.items, scoped.items);
      const detail = await api.detail(identity, created.artifactId, 1,
        new URLSearchParams({ referenceId: created.references[0].referenceId }));
      const target = detail.targets.find(t => t.id === worker.sessionId);
      assert.equal(target.logicalSessionId, worker.workerSessionId);
      assert.equal(target.workerSessionId, worker.workerSessionId);
      assert.equal(detail.references[0].logicalSessionId, worker.workerSessionId);
      assert.equal(Object.hasOwn(detail.references[0], "workerSessionId"), false);
      assert.equal(detail.references[0].sessionId, worker.sessionId);
      store.createWorkerSession({ id: "session:reserved", projectId: "work:a", mainAgentId: agent.agentId, title: "Reserved" });
      const reserved = await api.list(new URLSearchParams({ sourceSessionId: "session:reserved" }));
      assert.deepEqual(reserved.items, []);
      assert.equal(reserved.counts, undefined);
      await assert.rejects(api.list(new URLSearchParams({ sourceSessionId: "" })), { code: "INVALID_QUERY" });
      const json = JSON.stringify(draft);
      for (const key of ["storageKey", "repositoryLocator", "new draft", "legacy body", "audit"]) assert.ok(!json.includes(key));
    });
    await t.test("library counts are scoped and kept previews describe the matching version", async () => {
      const resource = await artifacts.create(local("work:b"), {
        title: "Library cover", content: "original", mimeType: "text/plain", approvalStatus: "approved"
      });
      const id = resource.artifactId;
      const keep = async version => api.command(identity, id, {
        action: "keep", version, expectedRevision: store.getArtifact(id).resourceVersion
      });
      await keep(1);
      await artifacts.publishVersion(local("work:b"), id, {
        content: "new version", mimeType: "text/markdown", approvalStatus: "draft",
        expectedResourceVersion: store.getArtifact(id).resourceVersion
      });
      const kept = () => api.list(new URLSearchParams({ projectId: "work:b", status: "kept" }));
      const first = await kept();
      assert.equal(first.counts.all, 2);
      assert.equal(first.counts.kept, 1);
      assert.equal(first.items[0].matchedVersion, 1);
      assert.equal(first.items[0].previewMime, "text/plain");
      assert.equal(first.items[0].previewByteLength, 8);
      assert.equal(first.items[0].previewState, "approved");
      assert.equal(first.items[0].previewKept, true);
      const latest = (await api.list(new URLSearchParams({ projectId: "work:b" }))).items.find(item => item.id === id);
      assert.equal(latest.previewKept, false);
      assert.equal((await api.list(new URLSearchParams({ projectId: "work:a" }))).counts.kept, 0);
      await keep(2);
      const second = await kept();
      assert.equal(second.counts.kept, 1);
      assert.equal(second.items[0].matchedVersion, 2);
      assert.equal(second.items[0].previewMime, "text/markdown");
      assert.equal(second.items[0].previewState, "draft");
      await api.command(identity, id, { action: "revoke", confirmed: true, expectedRevision: store.getArtifact(id).resourceVersion });
      const removed = await kept();
      assert.equal(removed.counts.all, 1);
      assert.equal(removed.counts.kept, 0);
      assert.equal(removed.items.length, 0);
    });
    await t.test("legal Session-owned artifacts without Project are readable and absent from Project pages", async () => {
      store.upsertSession({ id: "session:chat", title: "Independent", provider: "codex-app-server", status: "running", sessionKind: "assistantChat", agentId: agent.agentId });
      store.createLogicalSessionRoute({ logicalSessionId: "session:chat", legacySessionId: "session:chat",
        providerId: "codex-app-server", providerThreadId: "thread:chat", boundCwd: directory, sessionName: "Independent" });
      const chat = await artifacts.create({ actorId: agent.agentId, sessionId: "session:chat" }, { title: "Independent note", content: "independent bytes", idempotencyKey: "independent" });
      const item = (await api.list(new URLSearchParams())).items.find(row => row.id === chat.artifactId);
      assert.equal(item.projectId, null); assert.equal(item.owner.type, "session");
      assert.ok(!(await api.list(new URLSearchParams({ projectId: "work:a" }))).items.some(row => row.id === item.id));
      const page = await api.read(identity, item.id, new URLSearchParams({ version: "1", ...(chat.versions[0].contentHash && { hash: chat.versions[0].contentHash }), readId: "independent-read" }));
      assert.equal(page.content, "independent bytes");
      assert.equal(item.retainedAfterDeletion, undefined);
      store.db.run("UPDATE artifacts SET bound_session_id=NULL, retained_after_deletion=1 WHERE artifact_id=?", [item.id]);
      const retained = (await api.list(new URLSearchParams())).items.find(row => row.id === item.id);
      assert.equal(retained.retainedAfterDeletion, true);
      assert.equal(retained.owner.id, null);
      assert.ok(!retained.capabilities.includes("publish"));
    });
    await t.test("fixed reads, export integrity and revoke reauthorization", async () => {
      const detail = await api.detail(identity, created.artifactId, 1), old = detail.versions.find(v => v.version === 1);
      const page = await api.read(identity, created.artifactId, new URLSearchParams({ version: "1", ...(old.contentHash && { hash: old.contentHash }), readId: "fixed-resource-read" }));
      assert.ok(page.content.includes("夏普比率"));
      const exported = await api.command(identity, created.artifactId, { action: "export_chunk", offset: 0, version: 1, hash: old.contentHash, confirmed: true, expectedRevision: detail.resource.revision });
      assert.equal(Buffer.from(exported.dataBase64, "base64").toString(), page.content);
      assert.ok((await api.detail(identity, created.artifactId)).references.every(ref => ref.sessionId && !Object.hasOwn(ref, "workerSessionId")));
      await assert.rejects(api.command(identity, created.artifactId, { action: "metadata", title: "bad", expectedRevision: -1 }), { code: "RESOURCE_REVISION_CONFLICT" });
      const storedVersions = store.listArtifactVersions(created.artifactId).map(version => [version.storageKey, version.contentHash]);
      await api.command(identity, created.artifactId, { action: "metadata", title: "SDK updated", expectedRevision: detail.resource.revision });
      assert.equal(store.getArtifact(created.artifactId).title, "SDK updated");
      assert.deepEqual(store.listArtifactVersions(created.artifactId).map(version => [version.storageKey, version.contentHash]), storedVersions);
      await assert.rejects(api.read({ ...identity, revalidate: () => { throw Object.assign(Error("revoked"), { status: 403 }); } }, created.artifactId,
        new URLSearchParams({ version: "1", ...(old.contentHash && { hash: old.contentHash }), readId: "revoked-resource-read" })), { status: 403 });
    });
    await t.test("human reading remains paginated past the Agent Turn budget without changing that budget", async () => {
      const text = "bounded content\n".repeat(14000);
      const large = await artifacts.create(local("work:a"), { title: "Long document", content: text });
      const hash = large.versions[0].contentHash;
      let offset = 0, collected = "", pages = 0;
      do {
        const value = await api.read(identity, large.artifactId, new URLSearchParams({ version: "1", ...(hash && { hash }), offset: String(offset), readId: "long-human-read" }));
        collected += value.content; offset = value.range.nextOffset; pages += 1;
      } while (offset != null);
      assert.equal(collected, text); assert.ok(pages >= 3);
      assert.equal(artifacts.readCoordinator.limits.maxUniqueBytesPerTurn, 131072);
      assert.equal(artifacts.userReadCoordinator.limits.maxUniqueBytesPerTurn, 2097152);
    });
    await t.test("1000-row catalog is summary-only, indexed and bounded without per-row Session reads", async () => {
      store.createProject({ id: "work:bulk", name: "Bulk" });
      store.runInTransaction(() => {
        for (let i = 0; i < 1000; i++) {
          const artifactId = `artifact:bulk-${String(i).padStart(4, "0")}`;
          store.createArtifactMetadata({ artifactId, projectId: "work:bulk", title: `Document ${i}`, visibility: "project_private", actorId: "test", createdAt: "2026-10-18T00:00:00Z" });
          store.createArtifactVersion({ artifactId, version: 1, contentHash: "a".repeat(64), byteLength: 0, mimeType: "text/plain", actorId: "test", createdAt: "2026-10-18T00:00:00Z", approvalStatus: "draft" });
          store.updateArtifact(artifactId, { currentVersion: 1 });
        }
      });
      const original = store.getSession;
      store.getSession = () => { throw Error("per-row Session lookup"); };
      try {
        const started = performance.now(); let cursor, count = 0, requests = 0;
        do {
          const params = new URLSearchParams({ projectId: "work:bulk", limit: "50" });
          if (cursor) params.set("cursor", cursor);
          const page = await api.list(params);
          if (cursor) assert.equal(page.counts, undefined);
          else assert.equal(page.counts.all, 1000);
          assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024);
          count += page.items.length; cursor = page.nextCursor; requests += 1;
        } while (cursor);
        assert.equal(count, 1000); assert.equal(requests, 20);
        console.log(`RESOURCE_CATALOG_1000 rows=${count} pages=${requests} elapsed_ms=${(performance.now() - started).toFixed(2)}`);
      } finally { store.getSession = original; }
    });
    await t.test("user creation is idempotent; paired read-only facade advertises and enforces writes", async () => {
      const input = { projectId: "work:a", title: "User note", summary: "", content: "hello", requestId: "user-create-123" };
      const a = await api.create(identity, input), b = await api.create(identity, input);
      assert.equal(a.resource.id, b.resource.id);
      const parallel = await Promise.all(Array.from({ length: 4 }, () => api.create(identity, input)));
      assert.equal(new Set(parallel.map(row => row.resource.id)).size, 1);
      const readonly = new ClientResourceAPI({ store: projectWorkspaceTestStore(store), artifacts, writesAllowed: false });
      assert.deepEqual((await readonly.list(new URLSearchParams())).capabilities, ["artifactRetention"]);
      await assert.rejects(readonly.create(identity, input), { status: 403 });
      await assert.rejects(readonly.command(identity, a.resource.id, { action: "revoke", confirmed: true, expectedRevision: a.resource.revision }), { status: 403 });
    });
    await t.test("explicit file import preserves binary bytes and never accepts a host path or parses DOCX", async () => {
      const bytes = Buffer.from([0, 255, 128, 10, 65]);
      const result = await api.create(identity, { projectId: "work:a", title: "Local document", dataBase64: bytes.toString("base64"), mimeType: "application/octet-stream", requestId: "binary-import-123" });
      const version = result.versions[0];
      const exported = await api.command(identity, result.resource.id, { action: "export_chunk", offset: 0, version: version.version, hash: version.contentHash, confirmed: true, expectedRevision: result.resource.revision });
      assert.deepEqual(Buffer.from(exported.dataBase64, "base64"), bytes);
      await assert.rejects(api.create(identity, { projectId: "work:a", title: "Bad import", dataBase64: "%%%%", requestId: "bad-import-123" }), { status: 400 });
      await assert.rejects(api.create(identity, { projectId: "work:a", title: "Path is not bytes", importPath: "/private/auth.json", requestId: "path-import-123" }), { status: 400 });
    });
    await t.test("Version history is bounded and keyset paging stays stable when a new version is published", async () => {
      const actor = local("work:b");
      const {artifactId} = await artifacts.create(actor,{title:"Versioned",content:"v1"});
      const publish = n => artifacts.publishVersion(actor,artifactId,{content:"v"+n,approvalStatus:"draft",
        expectedResourceVersion:store.getArtifact(artifactId).resourceVersion});
      for (let n=2;n<=102;n++) await publish(n);
      const first = await api.detail(identity,artifactId);
      assert.equal(first.versions.length,100);
      assert.equal(first.versionsTruncated,true);
      assert.equal(first.nextBeforeVersion,3);
      await publish(103);
      const older = await api.detail(identity,artifactId,null,new URLSearchParams({beforeVersion:String(first.nextBeforeVersion)}));
      assert.deepEqual(older.versions.map(row=>row.version),[2,1]);
      assert.equal(older.resource.currentVersion,103);
      assert.equal(older.versionsTruncated,false);
      assert.equal(older.nextBeforeVersion,undefined);
      const fixed = await api.detail(identity,artifactId,1);
      assert.equal(fixed.versions.at(-1).contentHash,older.versions[1].contentHash);
      for(const query of ["beforeVersion=0","beforeVersion=2&beforeVersion=1","beforeVersion=5&referenceId=ref","beforeVersion=3&version=1"])
        assert.throws(()=>api.detail(identity,artifactId,null,new URLSearchParams(query)),{status:400});
    });
    await t.test("Project auto-reference failure rolls back all metadata and immutable versions", async () => {
      const before = store.countArtifactsByProject("work:a"), original = store.createArtifactReference;
      store.createArtifactReference = () => { throw Error("injected reference failure"); };
      try { await assert.rejects(artifacts.create(worker, { scope: "project", title: "Rollback", content: "rollback", idempotencyKey: "rollback" }), /injected/); }
      finally { store.createArtifactReference = original; }
      assert.equal(store.countArtifactsByProject("work:a"), before);
    });
    await t.test("resource route authenticates before listing and rejects query/credential bypass", async () => {
      let authorized = false;
      const gateway = new ClientDeviceGateway({ state: { serverId: "test" }, checkAdmin: () => false,
        authenticate: () => { if (!authorized) throw Object.assign(Error("auth"), { status: 401 }); return identity; } });
      gateway.resourceAPI = api;
      const exchange = () => new Promise(resolve => {
        gateway.handle({ method: "GET", url: "/client/v1/resources?limit=1", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
          { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }); } });
      });
      assert.equal((await exchange()).status, 401);
      authorized = true;
      const response = await exchange(); assert.equal(response.status, 200); assert.equal(response.body.items.length, 1);
    });
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

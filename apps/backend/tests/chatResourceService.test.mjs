import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const sha256 = data => createHash("sha256").update(data).digest("hex");

async function importFixture(t) {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-idempotent-image-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, "draft.png");
  await writeFile(sourcePath, PNG);
  const service = new ChatResourceService({ environmentRoot: root });
  await service.initialize();
  const reference = { sessionId: "session:one", logicalSessionId: "logical:one" };
  const input = { sourcePath, preserveOriginal: false, importId: "message-one-0", sha256: sha256(PNG) };
  return { root, sourcePath, service, reference, input };
}

test("opaque files use immutable Session-owned bytes and reject missing or changed content", async t => {
  const { service, reference, root } = await importFixture(t);
  const data = Buffer.from([0, 1, 2, 255]);
  const upload = { fileName: "同名.unknown", sha256: sha256(data) };
  const file = await service.importFile(reference, data, upload);
  assert.deepEqual(file, { ...upload, byteLength: data.length });
  assert.deepEqual(await service.importFile(reference, data, upload), file);
  await assert.rejects(service.importFile(reference, data, { ...upload, fileName: "../outside" }), { code: "INVALID_FILE_ATTACHMENT" });
  const other = { logicalSessionId: "logical:other" };
  await assert.rejects(service.resolveFiles(other, [file]), { code: "INVALID_FILE_ATTACHMENT" });
  const restarted = new ChatResourceService({ environmentRoot: root });
  await restarted.initialize();
  const [resolved] = await restarted.resolveFiles(reference, [file]);
  assert.deepEqual(await readFile(resolved.path), data);
  await writeFile(resolved.path, Buffer.alloc(data.length));
  await assert.rejects(restarted.resolveFiles(reference, [file]), { code: "INVALID_FILE_ATTACHMENT", dispatchState: "not_sent" });
  await assert.rejects(service.importFile(reference, data, upload), { code: "INVALID_FILE_ATTACHMENT" });
  await service.reclaimSession(reference);
  await assert.rejects(readFile(resolved.path), { code: "ENOENT" });
});

test("lost image import responses recover the same receipt after restart without the source file", async t => {
  const f = await importFixture(t);
  const original = await f.service.importImage(f.reference, f.input);
  await rm(f.sourcePath);
  const restarted = new ChatResourceService({ environmentRoot: f.root });
  await restarted.initialize();
  const retried = await restarted.importImage(f.reference, f.input);
  assert.deepEqual(retried, original);
  assert.deepEqual((await restarted.readImage(f.reference, retried.managedPath)).data, PNG);
  const directory = join(f.root, "chat-resources/sessions/logical_one/images");
  const entries = await readdir(directory);
  assert.equal(entries.length, 1);
  assert.deepEqual((await readdir(join(directory, entries[0]))).sort(), ["image.png", "receipt.json"]);
});

test("concurrent imports across service instances publish one complete image and receipt", async t => {
  const f = await importFixture(t);
  const second = new ChatResourceService({ environmentRoot: f.root });
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    (i % 2 ? f.service : second).importImage(f.reference, f.input)));
  for (const result of results) assert.deepEqual(result, results[0]);
  const directory = join(f.root, "chat-resources/sessions/logical_one/images");
  const entries = await readdir(directory);
  assert.equal(entries.length, 1, "no duplicate image or unfinished staging directory remains");
  assert.deepEqual((await f.service.readImage(f.reference, results[0].managedPath)).data, PNG);
});

test("an import identifier rejects different content and remains scoped to its Session", async t => {
  const f = await importFixture(t);
  const original = await f.service.importImage(f.reference, f.input);
  const changed = Buffer.concat([PNG, Buffer.from([1, 2])]);
  await writeFile(f.sourcePath, changed);
  await assert.rejects(f.service.importImage(f.reference, { ...f.input, sha256: sha256(changed) }),
    { code: "CHAT_IMAGE_IMPORT_CONFLICT", statusCode: 409 });
  // Callers omitting the optional digest still compare the actual contents.
  await assert.rejects(f.service.importImage(f.reference, { ...f.input, sha256: undefined }),
    { code: "CHAT_IMAGE_IMPORT_CONFLICT", statusCode: 409 });
  const other = { sessionId: "session:two", logicalSessionId: "logical:two" };
  const separate = await f.service.importImage(other, { ...f.input, sha256: sha256(changed) });
  assert.notEqual(separate.managedPath, original.managedPath);
  assert.deepEqual((await f.service.readImage(f.reference, original.managedPath)).data, PNG);
});

test("conflicting concurrent imports preserve the winning receipt without partial files", async t => {
  const f = await importFixture(t);
  const secondSource = join(f.root, "different.png");
  const changed = Buffer.concat([PNG, Buffer.from([3])]);
  await writeFile(secondSource, changed);
  const attempts = [f.input, { ...f.input, sourcePath: secondSource, sha256: sha256(changed) }];
  const results = await Promise.allSettled(attempts.map(input => f.service.importImage(f.reference, input)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "CHAT_IMAGE_IMPORT_CONFLICT");
  const winner = results.findIndex(result => result.status === "fulfilled");
  assert.deepEqual(await f.service.importImage(f.reference, attempts[winner]), results[winner].value);
  assert.equal((await readdir(join(f.root, "chat-resources/sessions/logical_one/images"))).length, 1);
});

test("digest mismatch and malformed import metadata create no managed image", async t => {
  const f = await importFixture(t);
  await assert.rejects(f.service.importImage(f.reference, { ...f.input, sha256: "0".repeat(64) }),
    { code: "CHAT_IMAGE_DIGEST_MISMATCH", statusCode: 409 });
  for (const importId of ["", 42, "x".repeat(513)]) {
    await assert.rejects(f.service.importImage(f.reference, { ...f.input, importId }), { code: "CHAT_IMAGE_IMPORT_ID_INVALID" });
  }
  await assert.rejects(f.service.importImage(f.reference, { ...f.input, sha256: "wrong" }), { code: "CHAT_IMAGE_DIGEST_INVALID" });
  assert.deepEqual(await readdir(join(f.root, "chat-resources")), []);
});

test("failed publication cleans its staging files and preserves an existing destination", async t => {
  const f = await importFixture(t);
  const directory = join(f.root, "chat-resources/sessions/logical_one/images");
  const importDirectory = join(directory, `import-${sha256(Buffer.from(f.input.importId))}`);
  await mkdir(importDirectory, { recursive: true });
  await writeFile(join(importDirectory, "existing"), "preserve");
  await assert.rejects(f.service.importImage(f.reference, f.input), { code: "CHAT_IMAGE_IMPORT_FAILED" });
  assert.equal((await readdir(directory)).length, 1);
  assert.equal(await readFile(join(importDirectory, "existing"), "utf8"), "preserve");
});

test("retries never return a dangling image reference after the committed image is removed", async t => {
  const f = await importFixture(t);
  const image = await f.service.importImage(f.reference, f.input);
  await f.service.removeUnsentImage(f.reference, image.managedPath);
  await assert.rejects(f.service.importImage(f.reference, f.input), { code: "CHAT_IMAGE_MISSING", statusCode: 409 });
});

test("forked history copies images into the new Session without broadening resource access", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-fork-image-"));
  const service = new ChatResourceService({ environmentRoot: root });
  await service.initialize();
  const source = { sessionId: "source" }, target = { sessionId: "target" };
  const image = await service.importImageData(source, PNG, "image.png");
  const cloned = await service.copyForkMetadata({ payload: { images: [image] } }, source, target);
  const path = cloned.payload.images[0].managedPath;
  assert.notEqual(path, image.managedPath);
  assert.deepEqual((await service.readImage(target, path)).data, PNG);
  await assert.rejects(service.readImage(target, image.managedPath), { code: "CHAT_IMAGE_FORBIDDEN" });
});

test("device uploads use generated owned paths and never retain a source path", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-device-image-"));
  const service = new ChatResourceService({ environmentRoot: root, idFactory: () => "upload" });
  await service.initialize();
  const reference = { sessionId: "session:one" };
  const image = await service.importImageData(reference, PNG, "../../untrusted.png");
  assert.equal(image.originalPath, null);
  assert.equal(image.fileName, "untrusted.png");
  assert.equal(image.managedPath, "chat-resources/sessions/session_one/images/upload.png");
  assert.deepEqual((await service.readImage(reference, image.managedPath)).data, PNG);
  await assert.rejects(service.importImageData(reference, Buffer.from("not an image"), "image.png"), { code: "CHAT_IMAGE_FORMAT_UNSUPPORTED" });
  await assert.rejects(service.importImageData(reference, Buffer.alloc(0), "image.png"), { code: "CHAT_IMAGE_SIZE_INVALID" });
  await assert.rejects(service.readImage({ sessionId: "session:two" }, image.managedPath), { code: "CHAT_IMAGE_FORBIDDEN" });
});

test("imports a TaskSession image into its logical Session resource directory", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-chat-resource-"));
  const source = join(root, "selected.png");
  await writeFile(source, PNG);
  const service = new ChatResourceService({ environmentRoot: root, idFactory: () => "image-one" });
  await service.initialize();
  const reference = {
    sessionId: "provider:one",
    logicalSessionId: "logical:one",
    metadata: { session: { workerSessionId: "logical:one", projectId: "work:one" } }
  };

  const imported = await service.importImage(reference, { sourcePath: source });
  assert.equal(
    imported.managedPath,
    "chat-resources/tasks/logical_one/logical_one/images/image-one.png"
  );
  assert.equal(imported.originalPath, await realpath(source));
  assert.deepEqual((await service.readImage(reference, imported.managedPath)).data, PNG);
});

test("an existing image keeps its exact logical directory after unification", async t => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-chat-legacy-image-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ChatResourceService({ environmentRoot: root });
  await service.initialize();
  const reference = { sessionId: "session:run", logicalSessionId: "session:owner",
    metadata: { session: { workerSessionId: "session:owner" } } };
  const directory = "chat-resources/tasks/task_old/session_owner/images";
  const path = directory + "/existing.png";
  await mkdir(join(root, directory), { recursive: true });
  await writeFile(join(root, path), PNG);
  assert.equal(await service.exists(reference, path), true);
  assert.deepEqual((await service.readImage(reference, path)).data, PNG);
  const alias = directory + "/alias.png";
  await symlink(join(root, path), join(root, alias));
  assert.equal(await service.exists(reference, alias), false);
  await assert.rejects(service.readImage(reference, alias), { code: "CHAT_IMAGE_FORBIDDEN" });
  for (const other of [{ ...reference, logicalSessionId: "session:peer" },
    { ...reference, metadata: { session: {} } }]) {
    await assert.rejects(service.readImage(other, path), { code: "CHAT_IMAGE_FORBIDDEN" });
  }
  await assert.rejects(service.removeUnsentImage(reference, path), { code: "CHAT_IMAGE_FORBIDDEN" });
  assert.deepEqual(await readFile(join(root, path)), PNG);
});

test("clipboard imports omit the temporary source path", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-chat-resource-"));
  const source = join(root, "paste.png");
  await writeFile(source, PNG);
  const service = new ChatResourceService({ environmentRoot: root, idFactory: () => "paste" });
  await service.initialize();
  const reference = {
    sessionId: "provider:one",
    logicalSessionId: "logical:one",
    metadata: { session: { projectId: "work:one" } }
  };
  const imported = await service.importImage(reference, { sourcePath: source, preserveOriginal: false });
  assert.equal(imported.originalPath, null);
  assert.match(imported.managedPath, /^chat-resources\/projects\/work_one\/logical_one\/images\//);
});

test("missing Provider image placeholders remain owned by their Session", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-chat-resource-"));
  const service = new ChatResourceService({ environmentRoot: root });
  await service.initialize();
  const reference = {
    sessionId: "provider:one",
    logicalSessionId: "logical:one",
    metadata: { session: { projectId: "work:one" } }
  };
  const managedPath = service.missingImagePath(reference, "provider:item");
  assert.equal(managedPath, "chat-resources/projects/work_one/logical_one/images/provider_item.missing");
  assert.equal(await service.exists(reference, managedPath), false);
});

test("a Session cannot read another Session's managed image", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-chat-resource-"));
  const service = new ChatResourceService({ environmentRoot: root });
  await service.initialize();
  const reference = {
    sessionId: "provider:one",
    logicalSessionId: "logical:one",
    metadata: { session: { workerSessionId: "logical:one" } }
  };
  await assert.rejects(
    service.readImage(reference, "chat-resources/tasks/task_two/logical_two/images/x.png"),
    { code: "CHAT_IMAGE_FORBIDDEN" }
  );
});

test("a delivered image requires the exact projection of the logical Session", async t => {
  const { messageResourceTestStore } = await import("./helpers/messageResourceTestStore.mjs");
  const f = await messageResourceTestStore(t);
  const destination = `artifact:picture?version=1&hash=${sha256(PNG)}`;
  f.setItem("reply", { type: "agentMessage", text: `![image](${destination})` });
  const reads = [];
  const service = new ChatResourceService({ store: f.store, artifacts: {
    async readMessageImage(input) { reads.push(input.sessionId); return { data: PNG }; }
  } });
  const read = reference => service.readMessageResource(reference, "reply", destination);
  const { sessionId, logicalSessionId } = f;
  await assert.rejects(read({ sessionId: logicalSessionId, logicalSessionId }), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  await assert.rejects(read({ sessionId: logicalSessionId }), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
  assert.deepEqual((await read({ sessionId, logicalSessionId })).data, PNG);
  assert.deepEqual(reads, [sessionId]);
});

test("delivered image loads coalesce and queue instead of failing a normal multi-image gallery", async () => {
  let active = 0, maximum = 0, calls = 0;
  const releases = [];
  const service = new ChatResourceService({
    store: { readDeliveredImageAuthority: async (_reference,id) => ({kind:'artifact',session:{id:'s',projectId:'w'},sessionId:'s',artifactId:`artifact:${id}`,version:null,contentHash:null,messageCreatedAt:'2026-11-13T00:00:00Z',fingerprint:`authority:${id}`}) },
    artifacts: { readMessageImage: async () => {
      calls++; maximum = Math.max(maximum, ++active);
      await new Promise(resolve => releases.push(resolve)); active--;
      return { data: PNG };
    } }
  });
  const reference = { sessionId: 's' };
  const requests = Array.from({length: 8}, (_, i) => service.readMessageResource(reference, `img${i}`, `artifact:img${i}`));
  requests.push(service.readMessageResource(reference, 'img0', 'artifact:img0'));
  while (calls < 8 || active > 0) {
    releases.splice(0).forEach(resolve => resolve());
    await new Promise(resolve => setImmediate(resolve));
  }
  await Promise.all(requests);
  assert.equal(calls, 8); assert.equal(maximum, 3); assert.equal(service.imageReads.size, 0);
});

test('deleted child cleanup uses the real database scope and retains resources for active Tasks',async t=>{
 const {messageResourceTestStore}=await import('./helpers/messageResourceTestStore.mjs');
 const f=await messageResourceTestStore(t);
 const agent=f.seed.createAgent({name:'Contributor',role:'independentContributor'});
 const project=f.seed.createProject({name:'Cleanup',contributorAgentIds:[agent.agentId]}),parent=f.seed.createWorkerSession({projectId:project.id,title:'Parent',mainAgentId:agent.agentId}),child=f.seed.createWorkerSession({projectId:project.id,title:'Child',parentWorkerSessionId:parent.id,mainAgentId:agent.agentId});
 const service=new ChatResourceService({store:f.store,environmentRoot:f.directory});await service.initialize();
 const reference={sessionId:'cleanup',metadata:{session:{workerSessionId:child.id}}};
 const image=await service.importImageData(reference,PNG,'image.png');
 await assert.rejects(service.reclaimDeletedWorkerSession(child.id),{code:'CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID'});
 assert.equal(await service.exists(reference,image.managedPath),true);
 f.seed.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE logical_session_id=?",[child.id]);
 f.seed.db.run("UPDATE logical_sessions SET deletion_status='deleted' WHERE logical_session_id=?",[child.id]);
 await service.reclaimDeletedWorkerSession(child.id);
 assert.equal(await service.exists(reference,image.managedPath),false);
});

test("Session erasure removes only its own image directory", async t => {
  const {service,reference,input} = await importFixture(t);
  const other = {sessionId:"session:other",logicalSessionId:"logical:other"};
  const image = await service.importImage(reference,input);
  const sibling = await service.importImage(other,input);
  await service.reclaimSession(reference);
  await service.reclaimSession(reference);
  await assert.rejects(service.readImage(reference,image.managedPath));
  assert.deepEqual((await service.readImage(other,sibling.managedPath)).data,PNG);
});

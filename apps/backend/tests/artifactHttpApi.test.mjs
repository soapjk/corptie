import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { handleArtifactHttpRequest } from "../src/application/artifactHttpApi.mjs";

test("Project Artifact HTTP list always scopes rows and count to the same Project", async () => {
  let options;
  const result = await exchange({ method: "GET", path: "/projects/work%3Aone/artifacts?limit=10", service: {
    list(context, input) { assert.equal(context.projectId, "work:one"); options = input; return []; },
    store: { countArtifactsByProject(projectId) { assert.equal(projectId, "work:one"); return 0; } }
  } });
  assert.equal(result.statusCode, 200); assert.equal(options.currentProjectOnly, true);
  assert.deepEqual(result.body, { artifacts: [], totalCount: 0, nextOffset: null });
});

test("desktop create and import pass only the requested Session audience to the authenticated creation transaction", async () => {
  const path = "/projects/work%3Aone/artifacts", hash = "a".repeat(64);
  const fields = { visibility: "session_private", logicalSessionId: "logical:owner",
    relation: "test_plan", required: true, versionPolicy: "fixed", idempotencyKey: "mac-retry" };
  const calls = [];
  const creation = (context, body) => {
    calls.push({ context, body });
    return { artifactId: "artifact:one", referenceId: "artifact_reference:one", version: 1, contentHash: hash,
      versions: [{ version: 1, contentHash: hash, storageKey: "/private/bytes" }] };
  };
  const service = { create: creation, importLocalFile: (context, body) => ({
    artifact: creation(context, body), receipt: { contentHash: hash, sourcePreserved: true }
  }) };
  for (const input of [{ title: "text", content: "one" }, { title: "fixed.png", importPath: "/fixture/fixed.png" }]) {
    const result = await exchange({ method: "POST", path, service,
      body: { ...fields, ...input, projectId: "work:wrong", actorId: "other", providerBindingId: "other" } });
    assert.equal(result.statusCode, 201);
    const { context, body } = calls.at(-1);
    assert.equal(context.projectId, "work:one");
    assert.equal(context.kind, "local_user");
    assert.equal(context.actorId, "macos-local-user");
    for (const [key, value] of Object.entries(fields)) assert.equal(body[key], value);
    for (const key of ["projectId", "actorId", "providerBindingId", "boundTaskId"]) assert.equal(body[key], undefined);
    assert.equal(body.path, input.importPath);
    const artifact = result.body.artifact ?? result.body;
    assert.equal(artifact.referenceId, "artifact_reference:one");
    assert.equal(artifact.version, 1);
    assert.equal(artifact.contentHash, hash);
    assert.equal(artifact.versions[0].storageKey, undefined);
  }
  for (const selector of ["boundSessionId", "boundTaskId", "sessionId", "taskId", "workerSessionId", "referenceId"]) {
    const result = await exchange({ method: "POST", path, service, body: { ...fields, [selector]: "forged" } });
    assert.equal(result.statusCode, 400);
  }
  for (const body of [{ visibility: "task_private", boundTaskId: "task:old" },
    { visibility: "session_private", boundSessionId: "session:old" }, { ...fields, scope: "project" }]) {
    const result = await exchange({ method: "POST", path, service, body });
    assert.equal(result.statusCode, 400);
  }
  const obsolete = await exchange({ method: "POST", path, service, body: { visibility: "session_private" } });
  assert.equal(obsolete.statusCode, 409);
  assert.equal(calls.length, 2);
});

function workerStore(overrides = {}) {
  const owner = { logicalSessionId: "logical:one", historicalSessionId: "session:one",
    sessionKind: "worker", workerSessionId: "logical:one", projectId: "work:one", ...overrides };
  return {
    getSessionOwnership(id) {
      assert.equal(id, owner.logicalSessionId);
      return owner;
    }
  };
}

test("TaskSession Artifact HTTP list resolves only the matching Session projection", async () => {
  const artifact = {
    artifactId: "artifact:one", currentVersion: 1, approvedVersion: null, resourceVersion: 4,
    versions: [{ version: 1, approvalStatus: "draft" }],
    references: [{ relation: "implementation_spec", required: false, versionPolicy: "fixed",
      pinnedVersion: 1, pinnedHash: "a".repeat(64), revokedAt: null }],
    availableActions: ["read", "publish_and_repin"]
  };
  const calls = [];
  const service = {
    store: {
      ...workerStore(),
      countArtifactsReferencedBySession: (id, options) => {
        assert.equal(id, "session:one");
        assert.equal(options.logicalSessionId, "logical:one");
        return 1;
      }
    },
    listForOwnedSession(context, owner) {
      calls.push({ context, workerSessionId: owner.workerSessionId });
      return [artifact];
    }
  };
  const result = await exchange({ method: "GET", path: "/worker-sessions/logical%3Aone/artifacts", service });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { schemaVersion: 1, logicalSessionId: "logical:one", artifacts: [artifact], totalCount: 1, nextOffset: null });
  assert.equal(calls[0].workerSessionId, "logical:one");
});

test("a reserved TaskSession cannot enumerate attachments or publish before projection", async () => {
  const service = { store: workerStore({ historicalSessionId: null }) };
  for (const route of ["sessions", "worker-sessions"]) {
    const path = `/${route}/logical%3Aone/artifacts`;
    const page = await exchange({ method: "GET", path: path + "?includeTotal=true", service });
    assert.equal(page.statusCode, 200);
    assert.deepEqual(page.body, { schemaVersion: 1, logicalSessionId: "logical:one", artifacts: [], totalCount: 0, nextOffset: null });
    const publish = await exchange({ method: "POST", path: path + "/artifact%3Aone/publish", service, body: {} });
    assert.equal(publish.statusCode, 403);
  }
});

test("worker routes require the exact worker owner and retire historical aliases", async () => {
  const path = "/worker-sessions/logical%3Aone/artifacts";
  for (const overrides of [{ sessionKind: "projectChat" }, { workerSessionId: "logical:other" }]) {
    const service = { store: workerStore(overrides) };
    assert.equal((await exchange({ method: "GET", path, service })).statusCode, 404);
    const general = await exchange({ method: "GET", path: "/sessions/logical%3Aone/artifacts", service });
    assert.equal(general.statusCode, 409);
  }
  assert.equal(handleArtifactHttpRequest({ url: new URL("http://local/tasks/task%3Aone/artifacts") }), false);
});

test("Mac reference command forwards the logical Session and selected version without a Task lookup", async () => {
  const service = {
    store: { getArtifact: () => ({ projectId: "work:one" }) },
    createReference(context, artifactId, input) {
      assert.equal(context.projectId, "work:one");
      assert.equal(input.logicalSessionId, "logical:one");
      assert.equal(input.version, 2);
      return { artifactId, logicalSessionId: input.logicalSessionId, referenceId: "artifact_reference:one" };
    }
  };
  const request = { method: "POST", path: "/artifacts/artifact%3Aone/references", service };
  const result = await exchange({ ...request, body: { logicalSessionId: "logical:one", version: 2, relation: "handoff" } });
  assert.equal(result.statusCode, 201);
  assert.equal(result.body.referenceId, "artifact_reference:one");
  assert.equal((await exchange({ ...request, body: { taskId: "task:one" } })).statusCode, 400);
});

test("Session private publish HTTP maps optimistic pin and idempotency fields", async () => {
  let received = null;
  const service = {
    store: { getSessionOwnership: workerStore().getSessionOwnership },
    async publishAndRepin(context, artifactId, input) {
      received = { context, artifactId, input };
      const contentHash = "b".repeat(64), projectId = context.projectId, referenceId = input.referenceId;
      const reference = { artifactId, referenceId, projectId, sessionId: input.sessionId, versionPolicy: "fixed",
        pinnedVersion: 2, pinnedHash: contentHash };
      return { artifactId, referenceId, contentHash, version: { artifactId, version: 2, contentHash },
        artifact: { projectId, artifactId, boundSessionId: input.sessionId, references: [reference] },
        reference, operationStatus: "completed" };
    }
  };
  const input = {
    content: "v2", summary: "summary", referenceId: "artifact_reference:one",
    expectedResourceVersion: 4, expectedPinnedVersion: 1,
    expectedPinnedHash: "a".repeat(64), idempotencyKey: "publish-v2"
  };
  const result = await exchange({
    method: "POST", path: "/sessions/logical%3Aone/artifacts/artifact%3Aone/publish",
    service, body: input
  });
  assert.equal(result.statusCode, 201);
  assert.equal(received.artifactId, "artifact:one");
  assert.equal(received.input.logicalSessionId, "logical:one");
  assert.equal(received.input.sessionId, "session:one");
  assert.equal(received.input.expectedResourceVersion, 4);
  assert.equal(received.input.expectedPinnedHash, input.expectedPinnedHash);
  assert.equal(received.input.idempotencyKey, "publish-v2");
});

test("Artifact HTTP returns a structured deadline failure instead of hanging", async () => {
  const service = {
    async backupProject() { return new Promise(() => {}); }
  };
  const result = await exchange({
    method: "POST", path: "/projects/work%3Aone/artifacts/backup",
    service, body: {}, requestTimeoutMs: 10
  });
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, "ARTIFACT_REQUEST_TIMEOUT");
});

function exchange({ method, path, service, body = null, requestTimeoutMs = 100, headers = {} }) {
  return new Promise((resolve, reject) => {
    const request = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    request.socket = { remoteAddress: "127.0.0.1" };
    request.headers = headers;
    const response = {
      writableEnded: false,
      statusCode: null,
      writeHead(statusCode) { this.statusCode = statusCode; },
      end(payload) {
        if (this.writableEnded) return;
        this.writableEnded = true;
        try {
          resolve({ statusCode: this.statusCode, body: JSON.parse(payload) });
        } catch (error) { reject(error); }
      }
    };
    const handled = handleArtifactHttpRequest({
      request, response, url: new URL(`http://127.0.0.1${path}`), service, requestTimeoutMs
    });
    if (!handled) return reject(new Error(`Route was not handled: ${path}`));
  });
}

test('count-free project and task pages use a lookahead and retain the next offset', async () => {
  const list = (_context, options) => {
    assert.equal(options.limit, 3);
    return [1,2,3];
  };
  const service = {list, listForOwnedSession: (context, _id, options) => list(context, options),
    store: workerStore()};
  for (const path of ['/projects/p/artifacts','/worker-sessions/logical%3Aone/artifacts']) {
    const result = await exchange({method:'GET',path:path+'?limit=2&offset=4&includeTotal=false',service});
    assert.deepEqual(result.body.artifacts,[1,2]);
    assert.equal(result.body.nextOffset,6);
    assert.ok(!Object.hasOwn(result.body, "totalCount"));
  }
});


test("local attachment selectors cannot be duplicated or supplied by a browser origin", async () => {
  const path = "/artifacts/artifact%3Aone/local-file?version=1&referenceId=artifact_reference%3Aone";
  const request = { service: {}, method: "GET", path };
  assert.equal((await exchange({ ...request, headers: { origin: "http://untrusted.invalid" } })).statusCode, 403);
  assert.equal((await exchange({ ...request, path: path + "&referenceId=artifact_reference%3Atwo" })).statusCode, 400);
  assert.equal((await exchange({ ...request, path: path.replace("referenceId", "reference_id") })).statusCode, 400);
});

test("desktop local-file passes the selected version without inventing a Session reference", async () => {
  const service = {
    store: { getArtifact: () => ({ projectId: "work:one" }) },
    localFile(context, artifactId, input) {
      assert.equal(context.kind, "local_user");
      assert.equal(context.projectId, "work:one");
      assert.deepEqual(input, { version: 2, referenceId: null, contentHash: null });
      return { artifactId, version: 2, path: "/fixture/review.html" };
    }
  };
  const request = { method: "GET", path: "/artifacts/artifact%3Aone/local-file?version=2", service };
  const opened = await exchange(request);
  assert.equal(opened.statusCode, 200);
  assert.equal(opened.body.path, "/fixture/review.html");
  assert.equal((await exchange({ ...request, headers: { origin: "http://untrusted.invalid" } })).statusCode, 403);
});

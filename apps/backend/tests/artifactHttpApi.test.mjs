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

test("Task Artifact HTTP list preserves the scoped service projection", async () => {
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
      getTask: (id) => id === "task:one" ? { id, project_id: "work:one" } : null,
      countArtifactsReferencedByTask: () => 1
    },
    listForTask(context, taskId) {
      calls.push({ context, taskId });
      return [artifact];
    }
  };
  const result = await exchange({ method: "GET", path: "/tasks/task%3Aone/artifacts", service });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { artifacts: [artifact], totalCount: 1, nextOffset: null });
  assert.equal(calls[0].taskId, "task:one");
});

test("Task private publish HTTP maps optimistic pin and idempotency fields", async () => {
  let received = null;
  const service = {
    store: { getTask: () => ({ project_id: "work:one" }) },
    async publishAndRepin(context, artifactId, input) {
      received = { context, artifactId, input };
      return { artifactId, version: { version: 2 }, reference: { pinnedVersion: 2 }, operationStatus: "completed" };
    }
  };
  const input = {
    content: "v2", summary: "summary", referenceId: "artifact_reference:one",
    expectedResourceVersion: 4, expectedPinnedVersion: 1,
    expectedPinnedHash: "a".repeat(64), idempotencyKey: "publish-v2"
  };
  const result = await exchange({
    method: "POST", path: "/tasks/task%3Aone/artifacts/artifact%3Aone/publish",
    service, body: input
  });
  assert.equal(result.statusCode, 201);
  assert.equal(received.artifactId, "artifact:one");
  assert.equal(received.input.taskId, "task:one");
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

function exchange({ method, path, service, body = null, requestTimeoutMs = 100 }) {
  return new Promise((resolve, reject) => {
    const request = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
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
  const service = {list, listForTask: (context, _id, options) => list(context, options),
    store: {getTask: () => ({project_id:'p'})}};
  for (const path of ['/projects/p/artifacts','/tasks/t/artifacts']) {
    const result = await exchange({method:'GET',path:path+'?limit=2&offset=4&includeTotal=false',service});
    assert.deepEqual(result.body,{artifacts:[1,2],nextOffset:6});
  }
});

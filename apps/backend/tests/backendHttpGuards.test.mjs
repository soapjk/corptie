import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { rejectDevelopmentPreviewWrite, rejectUnavailableStoreRequest } from "../src/application/backendHttpGuards.mjs";
import { routeBackendHttpRequest } from "../src/application/backendHttpRouter.mjs";

function check(guard, path, method = "GET", overrides = {}) {
  const responses = [];
  const blocked = guard({ request: { method }, response: {}, url: new URL(path, "http://localhost"),
    developmentPreview: true, backendStoreReady: true, store: { migrationInProgress: false },
    dataRootMigrationCoordinator: { status: () => ({ operationId: "operation" }) },
    sendJson: (_response, status, body) => responses.push({ status, body }), ...overrides });
  assert.equal(responses.length, blocked ? 1 : 0);
  return { blocked, response: responses[0] };
}

test("child delivery preview reads never permit acceptance or retry writes",()=>{
  for(const path of ["/worker-sessions/id/child-delivery","/worker-sessions/id/child-deliveries?limit=5","/child-deliveries/id"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite,path).blocked,false);
    assert.equal(check(rejectDevelopmentPreviewWrite,path,"POST").blocked,true);
  }
  for(const path of ["/worker-sessions/id/completion-intents","/worker-sessions/id/confirm-completion","/child-deliveries/id/retry"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite,path,"POST").blocked,true);
  }
});

test("startup recovery status is preview-readable while retries remain forbidden", () => {
  assert.equal(check(rejectDevelopmentPreviewWrite, "/worker-sessions/task:one/startup-recovery", "GET").blocked, false);
  assert.equal(check(rejectDevelopmentPreviewWrite, "/worker-sessions/task:one/startup-recovery", "POST").blocked, true);
});

test("local directory diagnosis is preview-readable but repairs remain forbidden", () => {
  assert.equal(check(rejectDevelopmentPreviewWrite, "/projects/work:test/local-state").blocked, false);
  assert.equal(check(rejectDevelopmentPreviewWrite, "/projects/work:test/local-state", "POST").blocked, true);
});

test("preview permits only the existing read surfaces and denies writes even on readable paths", () => {
  for (const path of ["/health", "/settings", "/settings/task-creation", "/first-run", "/events", "/sessions", "/search", "/state/snapshot", "/state/changes", "/state/events",
    "/session-timelines/revisions", "/provider-model-usage?provider=fixture&model=model-a", "/projects", "/worker-sessions", "/agents", "/workspaces", "/repositories", "/worktree-management/repositories", "/worktree-management/repositories/id", "/worktree-management/repositories/id/branches", "/artifacts", "/memories",
    "/automations", "/scheduled-tasks", "/scheduled-session-tasks", "/scene-templates", "/scenes",
    "/sessions/id/stored-snapshot", "/sessions/id/timeline/window", "/sessions/id/fork", "/sessions/id/images", "/sessions/id/quick-messages",
    "/sessions/id/detail", "/sessions/id/detail/events", "/sessions/id/detail/capabilities", "/sessions/id/detail/receipts/request-1234",
    "/projects/id/worker-sessions", "/projects/id/worker-session-hierarchy?limit=1", "/worker-sessions/id/snapshots", "/artifacts/id", "/scenes/id/views/view", "/scenes/id/changes"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite, path).blocked, false, path);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      const result = check(rejectDevelopmentPreviewWrite, path, method);
      assert.equal(result.response.status, 403);
      assert.equal(result.response.body.code, "DEVELOPMENT_PREVIEW_READ_ONLY");
    }
  }
  for (const path of ["/providers", "/internal/session/tool/catalog", "/repositories/id/workspaces", "/sessions/id/interrupt", "/unknown"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite, path).blocked, true);
  }
  assert.equal(check(rejectDevelopmentPreviewWrite, "/unknown", "POST", { developmentPreview: false }).blocked, false);
});

test("preview Detail permits closed read RPC but never action writes or query-selected handlers", () => {
  for (const path of ["/sessions/id/detail/read", "/sessions/id/detail/sync"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite, path, "POST").blocked, false);
    assert.equal(check(rejectDevelopmentPreviewWrite, path + "?operation=write", "POST").blocked, true);
    for (const method of ["PUT", "DELETE", "PATCH"]) assert.equal(check(rejectDevelopmentPreviewWrite, path, method).blocked, true);
  }
  for (const path of ["/sessions/id/detail/actions", "/sessions/id/detail/read/extra", "/sessions/id/detail/receipts/bad"]) {
    assert.equal(check(rejectDevelopmentPreviewWrite, path, "POST").blocked, true);
  }
});

test("initializing Store permits only health, events and settings reads", () => {
  const overrides = { backendStoreReady: false };
  for (const path of ["/health", "/events", "/settings"]) assert.equal(check(rejectUnavailableStoreRequest, path, "GET", overrides).blocked, false);
  for (const [path, method] of [["/sessions", "GET"], ["/settings", "PATCH"], ["/health", "POST"], ["/data-root-migrations/current", "GET"]]) {
    const result = check(rejectUnavailableStoreRequest, path, method, overrides);
    assert.equal(result.response.status, 503);
    assert.equal(result.response.body.code, "BACKEND_STORE_INITIALIZING");
    assert.equal(result.response.body.retryable, true);
  }
});

test("maintenance permits only status reads and the exact restart handoff", () => {
  const overrides = { store: { migrationInProgress: true } };
  for (const [path, method] of [["/health", "GET"], ["/settings", "GET"], ["/data-root-migrations/current", "GET"], ["/internal/backend/data-root-restart", "POST"]]) {
    assert.equal(check(rejectUnavailableStoreRequest, path, method, overrides).blocked, false);
  }
  for (const [path, method] of [["/events", "GET"], ["/sessions", "GET"], ["/internal/backend/data-root-restart", "GET"], ["/internal/backend/data-root-restart/extra", "POST"]]) {
    const result = check(rejectUnavailableStoreRequest, path, method, overrides);
    assert.equal(result.response.body.code, "DATA_ROOT_MAINTENANCE_MODE");
    assert.deepEqual(result.response.body.operation, { operationId: "operation" });
  }
  assert.equal(check(rejectUnavailableStoreRequest, "/sessions", "GET", { ...overrides, backendStoreReady: false }).response.body.code, "BACKEND_STORE_INITIALIZING");
});

test("main router retains foundation-model exception between preview and Store guards", async () => {
  const source = await readFile(new URL("../src/application/backendHttpRouter.mjs", import.meta.url), "utf8");
  const route = source.slice(source.indexOf("function routeBackendHttpRequest(request, response, ports)"));
  const preview = route.indexOf("if (rejectDevelopmentPreviewWrite(");
  const model = route.indexOf("if (handleFoundationModelUpdateHttpRequest(");
  const store = route.indexOf("if (rejectUnavailableStoreRequest(");
  const scene = route.indexOf("if (handleSceneHttpRequest(");
  assert.ok(preview >= 0 && preview < model && model < store && store < scene);
});

test("main loopback router delegates the closed client surface to the device gateway", () => {
  const calls = [];
  const request = { method: "GET", url: "/client/v1/me", headers: { host: "127.0.0.1:48065" } };
  const response = {};
  routeBackendHttpRequest(request, response, {
    clientDeviceGateway: { handle: (receivedRequest, receivedResponse) => {
      calls.push({ receivedRequest, receivedResponse });
    } },
    sendJson: () => assert.fail("gateway is available")
  });
  assert.deepEqual(calls, [{ receivedRequest: request, receivedResponse: response }]);
});

test("preview permits inbox reads but denies processing and settings commands", () => {
  for (const [method, path, blocked] of [
    ["GET", "/sessions/session%3Aone/mailbox", false],
    ["GET", "/sessions/session%3Aone/mailbox/messages/mailbox%3Aone", false],
    ["POST", "/sessions/session%3Aone/mailbox/settings", true],
    ["POST", "/sessions/session%3Aone/mailbox/messages/mailbox%3Aone/process", true]
  ]) {
    assert.equal(rejectDevelopmentPreviewWrite({ request: { method }, response: {},
      url: new URL(path, "http://localhost"), developmentPreview: true, sendJson() {} }), blocked);
  }
});

test("readiness stages open browsing while recovery and maintenance protect writes", () => {
  const stages = { backendStoreReady: false, historyReadable: true, stateReadable: false };
  const checkStage = (path, method = "GET", overrides = {}) =>
    check(rejectUnavailableStoreRequest, path, method, { ...stages, ...overrides });
  assert.equal(checkStage("/sessions/id/timeline/window").blocked, false);
  assert.equal(checkStage("/state/snapshot").blocked, true);
  stages.stateReadable = true;
  for (const path of ["/sessions", "/state/snapshot", "/first-run?view=launch"]) {
    assert.equal(checkStage(path).blocked, false);
  }
  assert.equal(checkStage("/sessions/id/messages", "POST").response.status, 503);
  assert.equal(checkStage("/sessions/id/history", "GET", { store: { migrationInProgress: true } }).response.body.code,
    "DATA_ROOT_MAINTENANCE_MODE");
});

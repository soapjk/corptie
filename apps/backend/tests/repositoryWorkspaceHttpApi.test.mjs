import assert from "node:assert/strict";
import test from "node:test";
import { handleRepositoryWorkspaceHttpRequest } from "../src/application/repositoryWorkspaceHttpApi.mjs";

function fixture() {
  const calls = [];
  const events = [];
  const result = { id: "result" };
  const service = names => Object.fromEntries(names.split(" ").map((name) => [name,
    async (...args) => { calls.push([name, ...args]); return name === "repositories" ? [result] : result; }
  ]));
  const dependencies = {
    worktreeIntegrationJobService: service("worktreeLocalState repositories repository worktreeGitHubPushStatus handleWorktreeGitOperation preflight createCandidate startCandidate cleanupMergedWorktrees deleteWorktree get confirm cancel resolveConflictWithAgent retry prepareCommitPolicyResolution resolveCommitPolicy resolveCommitPolicyResidue"),
    repositoryWorktreeIntegrationService: service("status integrateCompleted createConflictWorkerSession"),
    repositoryApplicationService: service("listWorkspaces runWorkspaceAction readDevelopmentService runDevelopmentServiceAction readRepository")
  };
  function dispatch(path, method = "GET", body = { marker: true }) {
    let resolve;
    const response = new Promise((done) => { resolve = done; });
    const handled = handleRepositoryWorkspaceHttpRequest({ ...dependencies,
      request: { method }, response: { resolve }, url: new URL(path, "http://localhost"),
      readJson: async () => { if (body instanceof Error) throw body; return body; },
      sendJson: (response, status, payload) => response.resolve({ status, body: payload }),
      emitEvent: (...args) => events.push(args),
      errorStatus: (error, fallback) => error.statusCode ?? fallback,
      unifiedErrorStatus: () => 400
    });
    return { handled, response };
  }
  return { calls, events, result, dependencies, dispatch };
}

const input = { marker: true };
test("desktop branch cleanup propagates the reviewed tips and notifies repository observers only on success", async () => {
  const f = fixture();
  const review = { action: "delete_merged", target: { name: "main", headOid: "a" }, branches: [{ name: "done", headOid: "b" }] };
  const path = "/worktree-management/repositories/work%3Agit/branches";
  f.dependencies.worktreeIntegrationJobService.repositoryBranches = {
    async perform(repo, request) {
      assert.equal(repo, "work:git");
      if (request !== review) throw Object.assign(new Error("stale branch"), { statusCode: 409, code: "BRANCH_CHANGED" });
      return { deleted: ["done"], retainedSettings: [] };
    }
  };
  f.dependencies.developmentPreview = true;
  assert.equal((await f.dispatch(path, "POST", review).response).status, 403);
  f.dependencies.developmentPreview = false;
  assert.equal((await f.dispatch(path, "POST", {}).response).status, 409);
  assert.equal(f.events.length, 0);
  assert.deepEqual((await f.dispatch(path, "POST", review).response).body, { deleted: ["done"], retainedSettings: [] });
  assert.equal(f.events[0][0], "WorktreeGitOperationChanged");
  assert.equal(f.events[0][1].repositoryId, "work:git");
});
test("rollback preview and confirmation use distinct routes and exact job identities", async () => {
  const f = fixture();
  const preview = { job: { id: "job:one" }, rollback: { id: "review:one", targets: [] } };
  f.dependencies.worktreeIntegrationJobService.prepareRollback = async id => {
    assert.equal(id, "job:one"); return preview;
  };
  f.dependencies.worktreeIntegrationJobService.confirmRollback = async (id, body) => {
    assert.equal(id, "job:one"); assert.equal(body.reviewId, "review:one"); return { id, status: "canceled" };
  };
  f.dependencies.worktreeIntegrationJobService.resumeRollbackReview = id => ({ id, status: "queued" });
  assert.deepEqual((await f.dispatch("/worktree-management/jobs/job:one/cancel-preview", "POST", {}).response).body, preview);
  assert.equal((await f.dispatch("/worktree-management/jobs/job:one/rollback", "POST", { reviewId: "review:one", confirmed: true }).response).body.job.status, "canceled");
  assert.equal((await f.dispatch("/worktree-management/jobs/job:one/resume", "POST", {}).response).body.job.status, "queued");
});
test("Worktree local-state route reads without repair and only accepts empty explicit repair", async () => {
  const f = fixture();
  const path = "/worktree-management/repositories/repo/worktrees/tree/local-state";
  assert.equal((await f.dispatch(path).response).status, 200);
  assert.deepEqual(f.calls.pop(), ["worktreeLocalState", "repo", "tree", { repair: false }]);
  assert.equal((await f.dispatch(path, "POST", {}).response).status, 200);
  assert.deepEqual(f.calls.pop(), ["worktreeLocalState", "repo", "tree", { repair: true }]);
  assert.equal((await f.dispatch(path, "POST", { path: "/other" }).response).status, 400);
  assert.equal(f.calls.length, 0);
});
const cases = [
  ["/worktree-management/repositories", "GET", ["repositories"], 200, "repositories"],
  ["/worktree-management/repositories/repo%2Fid?forceFresh=true", "GET", ["repository", "repo/id", { forceFresh: true }], 200],
  ["/worktree-management/repositories/repo/worktrees/tree/github-push-status", "GET", ["worktreeGitHubPushStatus", "repo", "tree"], 200],
  ["/worktree-management/repositories/repo/worktrees/tree/git-operation", "POST", ["handleWorktreeGitOperation", "repo", "tree", input], 200, "result", "WorktreeGitOperationChanged"],
  ["/worktree-management/repositories/repo/integration-plans", "POST", ["preflight", "repo", input], 201, "job"],
  ["/worktree-management/repositories/repo/integration-candidates", "POST", ["createCandidate", "repo", input], 200, "candidate"],
  ["/worktree-management/repositories/repo/integration-jobs", "POST", ["startCandidate", "repo", input], 202, "job"],
  ["/worktree-management/repositories/repo/cleanup", "POST", ["cleanupMergedWorktrees", "repo", input], 200, "result", "WorktreeCleanupCompleted"],
  ["/worktree-management/repositories/repo/worktrees/tree/delete", "POST", ["deleteWorktree", "repo", "tree", input], 200, "result", "WorktreeDeleted"],
  ["/worktree-management/jobs/job%2Fid", "GET", ["get", "job/id"], 200, "job"],
  ["/worktree-management/jobs/job/confirm", "POST", ["confirm", "job", input], 202, "job"],
  ["/worktree-management/jobs/job/cancel", "POST", ["cancel", "job", input], 202, "job"],
  ["/worktree-management/jobs/job/retry", "POST", ["retry", "job"], 202, "job"],
  ["/worktree-management/jobs/job/commit-policy-prepare", "POST", ["prepareCommitPolicyResolution", "job"], 202, "job"],
  ["/worktree-management/jobs/job/commit-policy-decisions", "POST", ["resolveCommitPolicy", "job", input], 202, "job"],
  ["/worktree-management/jobs/job/commit-policy-residue", "POST", ["resolveCommitPolicyResidue", "job", input], 202, "job"],
  ["/worktree-management/jobs/job/resolve-conflict", "POST", ["resolveConflictWithAgent", "job"], 202, "job"],
  ["/repositories/work%3Agit/projects/repository%3Aproject/integrations", "GET", ["status", "work:git", "repository:project"], 200],
  ["/repositories/work%3Agit/projects/repository%3Aproject/integrations", "POST", ["integrateCompleted", "work:git", "repository:project"], 200],
  ["/repositories/work%3Agit/projects/repository%3Aproject/integrations/run/conflict-task", "POST", ["createConflictWorkerSession", "work:git", "repository:project", "run", input], 201],
  ["/repositories/repository/workspaces?activeWorkspaceId=active", "GET", ["listWorkspaces", "repository", { activeWorkspaceId: "active" }], 200],
  ["/repositories/repository/workspaces/tree/actions/refresh", "POST", ["runWorkspaceAction", "repository", "tree", "refresh", input], 200, null, "RepositoryWorkspaceChanged"],
  ["/repositories/repository/development-service", "GET", ["readDevelopmentService", "repository"], 200],
  ["/repositories/repository/development-service/actions/initialize", "POST", ["runDevelopmentServiceAction", "repository", "initialize", input], 202, null, "RepositoryDevelopmentServiceChanged"],
  ["/repositories/repository/development-service/actions/restart", "POST", ["runDevelopmentServiceAction", "repository", "restart", input], 200, null, "RepositoryDevelopmentServiceChanged"],
  ["/repositories/repository%2Fid", "GET", ["readRepository", "repository/id"], 200]
];

for (const [path, method, call, status, envelope, event] of cases) {
  test(`${method} ${path} preserves dispatch and response`, async () => {
    const f = fixture();
    const request = f.dispatch(path, method);
    assert.equal(request.handled, true);
    assert.deepEqual(await request.response, { status, body: envelope ? { [envelope]: envelope === "repositories" ? [f.result] : f.result } : f.result });
    assert.deepEqual(f.calls, [call]);
    assert.deepEqual(f.events.map(([type]) => type), event ? [event] : []);
  });
}

test("reused conflict tasks return 200 and failure responses retain recovery details", async () => {
  const f = fixture();
  f.dependencies.repositoryWorktreeIntegrationService.createConflictWorkerSession = async () => ({ reused: true });
  assert.equal((await f.dispatch("/repositories/p/projects/w/integrations/r/conflict-task", "POST").response).status, 200);
  f.dependencies.repositoryApplicationService.runWorkspaceAction = async () => { throw Object.assign(new Error("unmerged"), {
    statusCode: 409, code: "UNMERGED", unmergedCommitCount: 3, branchName: "feature"
  }); };
  assert.deepEqual(await f.dispatch("/repositories/p/workspaces/w/actions/remove", "POST").response,
    { status: 409, body: { error: "unmerged", code: "UNMERGED", unmergedCommitCount: 3, branchName: "feature" } });
  assert.deepEqual(f.events, []);
});

test("candidate refresh errors retain the fresh candidate and deterministic diff", async () => {
  const f = fixture();
  const candidate = { id: "candidate:fresh" };
  const diff = { changed: true, addedWorktreeIds: ["wt:new"] };
  f.dependencies.worktreeIntegrationJobService.startCandidate = async () => {
    throw Object.assign(new Error("review again"), {
      statusCode: 409, code: "PLAN_REFRESH_REQUIRED", retryable: true, candidate, diff
    });
  };
  assert.deepEqual(
    await f.dispatch("/worktree-management/repositories/r/integration-jobs", "POST").response,
    { status: 409, body: { error: "review again", code: "PLAN_REFRESH_REQUIRED", retryable: true, candidate, diff } }
  );
});

test("direct workspace commits retain the actionable Markdown blocker",async()=>{
  const f=fixture(),blocker={id:"review:one",version:1,worktreeId:"tree",checkedAt:"now",files:[{path:"one.md",supportedActions:["ignore","delete","artifact","track"]}]};
  f.dependencies.repositoryApplicationService.runWorkspaceAction=async()=>{
    throw Object.assign(new Error("Choose file actions"),{statusCode:409,code:"GIT_ARTIFACT_POLICY_REJECTED",commitPolicyBlocker:blocker,commitReviewId:"review:one"});
  };
  const response=await f.dispatch("/repositories/p/workspaces/tree/actions/commit","POST").response;
  assert.equal(response.status,409);assert.deepEqual(response.body.commitPolicyBlocker,blocker);assert.equal(response.body.commitReviewId,"review:one");
});

test("candidate errors identify the blocked task without exposing startup or Provider payloads",async()=>{
  const f=fixture();
  f.dependencies.worktreeIntegrationJobService.createCandidate=async()=>{
    throw Object.assign(new Error("Task Child has no proven delivery"),{statusCode:409,code:"PARENT_WORKTREE_REQUIRED",
      diagnosis:{workerSessionId:"session:child",parentWorkerSessionId:"session:parent",worktreeId:null,reason:"DELIVERY_BINDING_MISSING",
        allocation_json:"private",providerContext:{secret:true}}});
  };
  const result=await f.dispatch("/worktree-management/repositories/r/integration-candidates","POST").response;
  assert.equal(result.status,409);
  assert.deepEqual(result.body.diagnosis,{workerSessionId:"session:child",parentWorkerSessionId:"session:parent",worktreeId:null,reason:"DELIVERY_BINDING_MISSING"});
});

test("new candidate routes contain malformed repository URL encoding", async () => {
  for (const route of ["integration-candidates", "integration-jobs"]) {
    const f = fixture();
    const response = await f.dispatch(
      `/worktree-management/repositories/%ZZ/${route}`,
      "POST"
    ).response;
    assert.deepEqual(response, {
      status: 400,
      body: {
        error: "The repository identifier is malformed.",
        code: "INVALID_REPOSITORY_ID"
      }
    });
    assert.deepEqual(f.calls, []);
  }
});

test("new candidate routes reject non-object JSON bodies", async () => {
  for (const route of ["integration-candidates", "integration-jobs"]) {
    for (const body of [null, []]) {
      const f = fixture();
      f.dependencies.worktreeIntegrationJobService[route === "integration-candidates"
        ? "createCandidate"
        : "startCandidate"] = async (_repositoryId, input) => {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw Object.assign(new Error("The request body must be a JSON object."), {
            code: "INVALID_REQUEST_BODY",
            statusCode: 400
          });
        }
      };
      const response = await f.dispatch(
        `/worktree-management/repositories/repo/${route}`,
        "POST",
        body
      ).response;
      assert.deepEqual(response, {
        status: 400,
        body: {
          error: "The request body must be a JSON object.",
          code: "INVALID_REQUEST_BODY"
        }
      });
    }
  }
});

test("repository integration jobs do not expose an unbounded list route", () => {
  const f = fixture();
  assert.equal(
    f.dispatch("/worktree-management/repositories/repo/integration-jobs", "GET").handled,
    false
  );
});

test("invalid bodies prevent destructive dispatch and synchronous job errors are contained", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/worktree-management/repositories/r/worktrees/w/delete", "POST", new SyntaxError("bad JSON")).response).status, 400);
  assert.deepEqual(f.calls, []);
  f.dependencies.worktreeIntegrationJobService.get = () => { throw Object.assign(new Error("missing"), { statusCode: 404 }); };
  assert.equal((await f.dispatch("/worktree-management/jobs/missing").response).status, 404);
  assert.equal(f.dispatch("/repositories/p", "DELETE").handled, false);
  assert.equal(f.dispatch("/worktree-management/jobs/j/unknown", "POST").handled, false);
});


test("integration busy errors expose only public diagnosis on preparation, confirmation and retry", async () => {
  const routes = [["createCandidate","/worktree-management/repositories/repo/integration-candidates"],
    ["startCandidate","/worktree-management/repositories/repo/integration-jobs"],
    ["preflight","/worktree-management/repositories/repo/integration-plans"],
    ["confirm","/worktree-management/jobs/job/confirm"],["retry","/worktree-management/jobs/job/retry"]];
  for(const [method,path] of routes) {
    const f=fixture();
    f.dependencies.worktreeIntegrationJobService[method]=async()=>{
      throw Object.assign(new Error("busy"),{code:"TASK_HIERARCHY_BUSY",statusCode:409,
        busyContext:{worktreeId:"tree",sessionId:"session",sessionTitle:"Busy",reason:"UNSETTLED_DELIVERY",count:3,
          rawPayload:{secret:"private"},messageText:"private",path:"/private"}});
    };
    const result=await f.dispatch(path,"POST",{}).response;
    assert.equal(result.status,409);
    assert.deepEqual(result.body.busyContext,{worktreeId:"tree",sessionId:"session",sessionTitle:"Busy",reason:"UNSETTLED_DELIVERY",count:3});
  }
});


for (const [path, method] of [["/worktree-management/repositories", "repositories"], ["/worktree-management/jobs/id", "get"]]) {
  test(`GET ${path} reports a database rejection before sending any success response`, async () => {
    const f = fixture();
    f.dependencies.worktreeIntegrationJobService[method] = async () => {
      throw Object.assign(new Error("worker unavailable"), { statusCode: 503, code: "STORE_NOT_READY" });
    };
    assert.deepEqual(await f.dispatch(path).response, {
      status: 503, body: { error: "worker unavailable", code: "STORE_NOT_READY" }
    });
  });
}

import {projectWorkspaceDataHandlers} from "../src/store/projectWorkspaceDataCommands.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { validateEntityName } from "../src/domain/projectTaskValidation.mjs";
import { createWorktreeIntegrationServices } from "../src/application/worktreeIntegrationComposition.mjs";

function fixture(overrides = {}) {
  const calls = [];
  const store = {
    resolveWorkspacePath: () => "/main",
    listTasks: () => [],
    getTask: () => ({ id: "task", project_id: "project", title: "Conflict", main_agent_id: "agent" }),
    setTaskCreationState: (...args) => calls.push(["creation-state", ...args]),
    getSession: () => ({ id: "session", title: "Session", cwd: "/integration" }),
    getWorktreeIntegrationJobByIdempotencyKey: () => null,
    selectOne: () => null,
    createWorktreeIntegrationJobIdempotently: (input) => input,
    getAgent: () => ({ agentId: "agent", name: "Agent" }),
    getProject: () => ({ id: "project" })
  };
  store.readIntegrationProjectChatAuthority = async projectId => {
    assert.equal(projectId, "project");
    return "logical:project-chat";
  };
  store.canResumeUnstartedIntegrationTask = async () => false;
  store.readTaskHierarchyDecoration=async()=>({rows:[],parents:[],byTaskId:[],byParentTaskId:[]});
  store.readRecoverableIntegrationStartup=async(...args)=>store.selectOne(...args);
  store.readConflictResolutionAgentContext=async items=>projectWorkspaceDataHandlers.readConflictResolutionAgentContext(store,items);
  const dependencies = {
    store, settings:()=>store.settings?.()??{},
    repositoryApplicationService: { requireRepository: async () => ({ id: "repository", mainPath: "/main" }) },
    gitWorkspaces: {
      repositoryStatusForPath: (...args) => calls.push(["inspect", ...args]),
      integrationInspectionForRepository: (...args) => {
        calls.push(["integration-inspect", ...args]);
        return { worktrees: [] };
      },
      mergeWorktreeIntoMainForRepository: (input) => calls.push(["merge", input])
    },
    gitHubPushes: {}, gitCommitProtection: {},
    projectService: {
      createTask: (input, options) => { validateEntityName(input.title, "title", "Task"); calls.push(["create", input, options]); return { ...input, id: input.id ?? "created" }; },
      deleteTask: (id) => calls.push(["delete", id]),
      updateTask: (...args) => calls.push(["update", ...args])
    },
    agentProviderRegistry: {
      defaultProviderId: "test-provider",
      resolveId: (identity) => identity === "source-provider-alias" ? "source-provider" : null
    },
    startPreparedProjectSession: async (input) => { calls.push(["start", input]); return { id: "created-session" }; },
    sendUnifiedSessionMessage: async (...args) => calls.push(["send", ...args]),
    admitReliableSessionMessage: async (...args) => calls.push(["admit", ...args]),
    emitEvent: (...args) => calls.push(["event", ...args]),
    presentTaskForClient: (task) => task,
    ...overrides
  };
  return { ...createWorktreeIntegrationServices(dependencies), store, calls };
}

function conflictInput() {
  return {
    job: { id: "worktree_integration:plan", plan: { targetBranchName: "parent", mainPath: "/parent", items: [] },
      conflictAutomation: { taskId: "task", sessionId: "session", agentId: "agent" } },
    item: { worktreeId: "source", conflictFiles: ["source.swift"] },
    workspace: { path: "/integration" }, sourceHead: "source-head", expectedMainHead: "main-head"
  };
}

function assertConflictVerificationPolicy(prompt) {
  assert.match(prompt, /所有冲突处理完后.*仓库约定和验证预算.*集中验证一次/);
  assert.match(prompt, /仅验证解决冲突改动的逻辑及直接影响.*增量、针对性测试/);
  assert.match(prompt, /沿用未受影响的自测.*不逐分支重测.*不默认全量构建、跑全套测试或打包/);
  assert.match(prompt, /原始诊断.*只重跑失败或受影响的检查.*历史问题须给出依据/);
  assert.match(prompt, /阻断必要验证.*标为 blocked.*不能宣告完成/);
  assert.match(prompt, /无未合并文件或遗留冲突标记.*禁止强制覆盖、推送远端或删除来源/);
}

test("composition preserves shared Store and explicit integration Git options", async () => {
  const { repositoryWorktreeIntegrationService: repository, worktreeIntegrationJobService: jobs, store, calls } = fixture();
  assert.equal(repository.store, store);
  assert.equal(jobs.store, store);
  assert.deepEqual(calls, []);
  await repository.inspectRepository("repository");
  await jobs.inspectRepository("repository", {
    forceFresh: true,
    reason: "integration_candidate_confirmation",
    cacheTtlMs: 0
  });
  await repository.mergeWorktree({ repositoryId: "repository", mainPath: "/main", worktreeId: "source" });
  assert.deepEqual(calls, [
    ["integration-inspect", "/main", "repository", { reason: "integration_status" }],
    ["integration-inspect", "/main", "repository", {
      forceFresh: true,
      reason: "integration_candidate_confirmation",
      cacheTtlMs: 0
    }],
    ["merge", { repositoryId: "repository", workingDirectory: "/main", sourceWorktreeId: "source", synchronizeSource: false }]
  ]);
});

test("an existing plan reuses its Session and sends through the common execution boundary", async () => {
  const { worktreeIntegrationJobService: jobs, calls } = fixture();
  const result = await jobs.launchConflictResolution(conflictInput());
  assert.equal(result.reused, true);
  assert.equal(result.sessionId, "session");
  assert.deepEqual(calls.map(([kind]) => kind), ["update", "admit"]);
  const [, sessionId, prompt, source, options] = calls[1];
  assert.equal(sessionId, "session");
  assert.ok(prompt.includes("source-head"));
  assert.match(prompt, /仅在专用工作树中.*由原作业更新本步目标/);
  assert.doesNotMatch(prompt, /--ff-only/);
  assertConflictVerificationPolicy(prompt);
  assert.equal(source.type, "worktree-integration");
  assert.equal(source.localVisibility, "normal");
  assert.match(source.messageId, /^integration-conflict:/);
  assert.match(source.deliveryId, /^delivery:integration-conflict:/);
  assert.equal(options, undefined);
});

test("one Session receives every remaining commit and permission to fast-forward only the selected local target", async () => {
  const checked = [];
  const { worktreeIntegrationJobService: jobs, calls, store } = fixture({
    gitWorkspaces: {
      assertCommitHasNoMainLinkedAgentConfiguration: (...args) => checked.push(args),
      assertIntegrationTreePolicy: (...args) => checked.push(args)
    }
  });
  const input = conflictInput();
  Object.assign(input.job.plan, { targetBranchName: "main", mainPath: "/main" });
  const other = { worktreeId: "two", branchName: "feature/two", path: "/two", commitHead: "two-head", sourceHeadBefore: "stale" };
  input.remainingSources = [{ ...input.item, sourceHeadBefore: input.sourceHead }, other];
  store.listTasks = () => assert.fail("a recorded Session needs no Task scan");
  const first = await jobs.launchConflictResolution(input);
  const prompt = calls.at(-1)[2];
  assertConflictVerificationPolicy(prompt);
  assert.match(prompt, /source @ source-head\n- feature\/two @ two-head/);
  assert.match(prompt, /已授权你更新本地 main.*--ff-only/);
  assert.doesNotMatch(prompt, /stale|不得直接修改/);
  const next = { ...input, continuation: true, remainingSources: [other] };
  const continuation = await jobs.launchConflictResolution(next);
  assert.equal(continuation.sessionId, first.sessionId);
  assert.notEqual(continuation.instructionId, first.instructionId);
  assert.equal((await jobs.launchConflictResolution(next)).instructionId, continuation.instructionId);
  assert.match(calls.at(-1)[2], /先接着解决当前冲突/);
  assert.doesNotMatch(calls.at(-1)[2], /source-head/);
  assert.deepEqual(checked, [["/two", "/main", "two-head"], ["/main", "two-head", "main-head"]]);
  assert.deepEqual(calls.map(([kind]) => kind), ["update", "admit", "admit", "admit"]);
  store.getSession = () => null;
  await assert.rejects(jobs.launchConflictResolution(next), { code: "CONFLICT_PLAN_SESSION_UNAVAILABLE" });
});

test("conflict replay preserves the instruction identity until an explicit failed attempt is cleared", async () => {
  const { worktreeIntegrationJobService: jobs, calls } = fixture();
  const input = conflictInput();
  const first = await jobs.launchConflictResolution(input);
  const replay = await jobs.launchConflictResolution(input);
  const retry = await jobs.launchConflictResolution({
    ...input, job: { ...input.job, audit: [{ event: "failed_conflict_resolution_cleared" }] }
  });
  assert.equal(first.instructionId, replay.instructionId);
  assert.notEqual(first.instructionId, retry.instructionId);
  assert.equal(calls.filter(([kind]) => kind === "create").length, 0);
});

test("a new plan Session atomically starts with exactly one conflict prompt", async () => {
  const { worktreeIntegrationJobService: jobs, calls, store } = fixture();
  store.settings = () => ({ newSessionDefaults: { taskCreation: { providerId: "configured-provider" } } });
  const item = {
    worktreeId: "source",
    branchName: "feature/source",
    conflictFiles: ["source.swift"],
    associations: [{ taskId: "task" }]
  };
  const result = await jobs.launchConflictResolution({
    job: { id: "worktree_integration:new-plan", plan: { items: [item] } },
    item,
    workspace: { path: "/integration" },
    sourceHead: "source-head",
    expectedMainHead: "main-head"
  });

  assert.equal(result.reused, false);
  assert.deepEqual(calls.map(([kind]) => kind), ["create", "start"]);
  assert.equal(calls[0][1].title, "合并冲突处理-new-plan");
  assert.equal(calls[0][1].autoTitleEnabled, false);
  assert.equal(calls[0][2].processingSource, "worktree_management");
  assert.equal(calls[0][2].processingJobId, "worktree_integration:new-plan");
  assert.equal(calls[1][1].title, calls[0][1].title);
  assert.equal(calls[1][1].dispatchInitialTurn, true);
  assert.equal(calls[1][1].providerId, "configured-provider");
  assert.ok(calls[1][1].initialPrompt.includes("source-head"));
  assertConflictVerificationPolicy(calls[1][1].initialPrompt);
  assert.equal(calls.filter(([kind]) => ["send", "admit"].includes(kind)).length, 0);
});

function unownedConflict() {
  const setup = fixture();
  const { store } = setup;
  const input = conflictInput();
  delete input.job.conflictAutomation;
  const binding = { projectId: "project", repositoryId: "repo", worktreeId: "main",
    branchName: "main", revision: 1, status: "ready" };
  input.job.plan = { projectGitBinding: binding, targetBranchName: "main", mainPath: "/main",
    orchestration: { mainWorktreeId: "main", requestedWorktreeIds: [input.item.worktreeId] }, items: [input.item] };
  store.getProjectGitBinding = () => binding;
  store.getWorktreeProjectId = () => null;
  store.getProject = id => ({ id, name: "Workspace", primaryAgentId: "primary", contributorAgentIds: ["primary"] });
  store.getAgent = id => ({ agentId: id, name: "Primary", status: "available" });
  return { ...setup, input };
}

test("one-click conflict handling can use the target project's primary Agent without a source Task", async () => {
  const { worktreeIntegrationJobService: jobs, calls, input } = unownedConflict();
  const result = await jobs.launchConflictResolution(input);
  assert.equal(result.agentId, "primary");
  assert.deepEqual(calls.map(([action]) => action), ["create", "start"]);
  assert.equal(calls[0][1].projectId, "project");
  assert.equal(calls[0][1].mainAgentId, "primary");
  assert.equal(calls[1][1].sourceSessionId, "logical:project-chat");
  assert.equal(calls[1][1].providerId, "test-provider");
  assert.match(calls[1][1].initialPrompt, /目标项目「Workspace」/);
});

test("primary Agent fallback requires an unowned selection and an available project contributor", async () => {
  for (const change of ["implicit", "other project", "unavailable", "not a contributor", "no project chat"]) {
    const { worktreeIntegrationJobService: jobs, calls, input, store } = unownedConflict();
    if (change === "implicit") input.job.plan.orchestration.requestedWorktreeIds = [];
    if (change === "other project") store.getWorktreeProjectId = () => "other";
    if (change === "unavailable") store.getAgent = () => ({ agentId: "primary", status: "disabled" });
    if (change === "not a contributor") store.getProject = id => ({ id, primaryAgentId: "primary", contributorAgentIds: [] });
    if (change === "no project chat") store.readIntegrationProjectChatAuthority = () => {
      throw Object.assign(new Error(), { code: "INTEGRATION_PROJECT_CHAT_REQUIRED" });
    };
    await assert.rejects(jobs.launchConflictResolution(input), {
      code: change === "no project chat" ? "INTEGRATION_PROJECT_CHAT_REQUIRED" : "CONFLICT_AGENT_UNAVAILABLE"
    });
    assert.deepEqual(calls, []);
  }
});

test("a plan can open its Session before a merge instruction is ready", async () => {
  const { worktreeIntegrationJobService: jobs, calls } = fixture();
  const item = { ...conflictInput().item, associations: [{ taskId: "task" }] };
  const result = await jobs.launchConflictResolution({
    ...conflictInput(), item, job: { id: "worktree_integration:new-plan", idempotencyKey:"child-delivery:operation:one:merge:abc123", plan: { items: [item] } }, createOnly: true
  });
  assert.equal(result.sessionId, "created-session");
  assert.deepEqual(calls.map(([kind]) => kind), ["create", "start"]);
  assert.equal(calls[0][2].processingSource, "child_reclamation");
  assert.equal(calls[1][1].dispatchInitialTurn, false);
  assert.equal(calls[1][1].initialPrompt, undefined);
});

test("a new conflict plan inherits the source Task Session Provider", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  store.getTask = () => ({
    id: "task", project_id: "project", title: "Conflict", main_agent_id: "agent",
    current_session_id: "source-session"
  });
  store.getSession = (id) => id === "source-session"
    ? { id, external: { provider: "source-provider-alias" } }
    : null;
  store.getLogicalSessionByLegacySessionId = () => ({ logicalSessionId: "logical:source" });
  const item = {
    worktreeId: "source",
    branchName: "feature/source",
    conflictFiles: ["source.swift"],
    associations: [{ taskId: "task" }]
  };

  await jobs.launchConflictResolution({
    job: { id: "worktree_integration:provider-plan", plan: { items: [item] } },
    item,
    workspace: { path: "/integration" },
    sourceHead: "source-head",
    expectedMainHead: "main-head"
  });

  assert.equal(calls[1][0], "start");
  assert.equal(calls[1][1].providerId, "source-provider");
  assert.equal(calls[1][1].sourceSessionId, "logical:project-chat");
});

test("retry recovers the original unstarted conflict Task and dedicated Worktree claim", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  const helper = { processing_job_id: "worktree_integration:plan", id: "task:integration_conflicts:plan", project_id: "project", main_agent_id: "agent",
    creation_state: "failed", creation_error_code: "TASK_OUTSIDE_PROJECT" };
  const source = store.getTask();
  store.listTasks = () => [helper];
  store.getTask = id => id === helper.id ? helper : source;
  store.canResumeUnstartedIntegrationTask = async id => id === helper.id;
  const input = conflictInput();
  input.job.conflictAutomation = { status: "blocked" };
  input.item.associations = [{ taskId: source.id }];
  await jobs.launchConflictResolution(input);
  assert.deepEqual(calls.map(([kind]) => kind), ["start"]);
  const command = calls[0][1];
  assert.equal(command.taskId, helper.id);
  assert.equal(command.sourceSessionId, "logical:project-chat");
  assert.equal(command.idempotencyKey, "integration-plan:worktree_integration:plan:start");
  assert.equal(command.workspace.path, "/integration");
  assert.match(command.initialPrompt, /目标分支 parent，基线 main-head/);
  assertConflictVerificationPolicy(command.initialPrompt);
});

test("missing Project Chat fails before creating the conflict Task", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  store.readIntegrationProjectChatAuthority = async () => { throw Object.assign(new Error(), {code:"INTEGRATION_PROJECT_CHAT_REQUIRED"}); };
  const input = conflictInput();
  delete input.job.conflictAutomation;
  input.item.associations = [{ taskId: "task" }];
  await assert.rejects(jobs.launchConflictResolution(input), {code:"INTEGRATION_PROJECT_CHAT_REQUIRED"});
  assert.deepEqual(calls, []);
});

test("a recorded plan with a missing Session never creates a duplicate Task", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  store.getSession = () => null;
  await assert.rejects(jobs.launchConflictResolution(conflictInput()), { code: "CONFLICT_PLAN_SESSION_UNAVAILABLE" });
  assert.deepEqual(calls, []);
});

test("an explicitly deleted conflict plan can be replaced without reusing its startup identity", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  const deletedTask = {
    id: "task", project_id: "project", title: "Deleted conflict plan", main_agent_id: "agent",
    deletion_status: "deleted"
  };
  const sourceTask = {
    id: "source-task", project_id: "project", title: "Source task", main_agent_id: "agent"
  };
  store.listTasks = () => [deletedTask];
  store.getTask = (id) => id === "task" ? deletedTask : (id === "source-task" ? sourceTask : null);
  store.getSession = (id) => id === "session" ? { id, status: "deleted" } : null;
  const item = {
    worktreeId: "source", branchName: "feature/source", conflictFiles: ["source.swift"],
    associations: [{ taskId: "source-task" }]
  };

  const result = await jobs.launchConflictResolution({
    job: {
      id: "worktree_integration:plan",
      conflictAutomation: { taskId: "task", sessionId: "session", agentId: "agent" },
      plan: { items: [item] }
    },
    item,
    workspace: { path: "/integration" },
    sourceHead: "source-head",
    expectedMainHead: "main-head"
  });

  assert.equal(result.reused, false);
  assert.equal(calls[0][0], "create");
  assert.equal(calls[0][1].id, "task:integration_conflicts:plan:replacement-1");
  assert.equal(calls[1][0], "start");
  assert.equal(calls[1][1].idempotencyKey,
    "integration-plan:worktree_integration:plan:start:replacement-1");
});

test("a plan startup whose first Turn failed resumes the same Task and startup operation", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  store.getSession = () => null;
  store.selectOne = () => ({ source_session_id: "logical:source", provider_id: "persisted-provider" });
  const item = {
    worktreeId: "source",
    branchName: "feature/source",
    conflictFiles: ["source.swift"]
  };
  const result = await jobs.launchConflictResolution({
    job: {
      id: "worktree_integration:plan",
      conflictAutomation: { taskId: "task", sessionId: "missing", agentId: "agent" },
      plan: { items: [item] }
    },
    item,
    workspace: { path: "/integration" },
    sourceHead: "source-head",
    expectedMainHead: "main-head"
  });
  assert.equal(result.taskId, "task");
  assert.equal(result.sessionId, "created-session");
  assert.equal(result.reused, true);
  assert.deepEqual(calls.map(([kind]) => kind), ["start"]);
  assert.equal(calls[0][1].idempotencyKey, "integration-plan:worktree_integration:plan:start");
  assert.equal(calls[0][1].sourceSessionId, "logical:source");
  assert.equal(calls[0][1].providerId, "persisted-provider");
  assert.ok(calls[0][1].initialPrompt.includes("source-head"));
  assertConflictVerificationPolicy(calls[0][1].initialPrompt);
});

test("conflict plan recovery uses Task identity without a description", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  const planTask = { processing_job_id: "worktree_integration:plan", id: "task:integration_conflicts:plan", project_id: "project", title: "Conflict",
    main_agent_id: "agent", current_session_id: "session" };
  store.listTasks = () => [{ ...planTask, id: "task:integration_conflicts:plan-other", current_session_id: "wrong" }, planTask];
  const input = conflictInput();
  delete input.job.conflictAutomation;
  const result = await jobs.launchConflictResolution(input);
  assert.equal(result.reused, true);
  assert.equal(result.taskId, planTask.id);
  assert.equal(result.sessionId, "session");
  assert.deepEqual(calls.map(([kind]) => kind), ["update", "admit"]);
  assertConflictVerificationPolicy(calls[1][2]);
});

test("deleted conflict replacements advance their identity without retired fields or contiguous history", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  const base = "task:integration_conflicts:plan";
  const deleted = { processing_job_id: "worktree_integration:plan", id: `${base}:replacement-7`, project_id: "project", title: "Deleted",
    main_agent_id: "agent", deletion_status: "deleted" };
  const source = { id: "source-task", project_id: "project", title: "Source", main_agent_id: "agent" };
  store.listTasks = () => [deleted, { ...deleted, id: "task:integration_conflicts:plan-other:replacement-99" }];
  store.getTask = id => id === deleted.id ? deleted : source;
  store.getSession = () => null;
  const input = conflictInput();
  input.job.conflictAutomation.taskId = deleted.id;
  input.item.associations = [{ taskId: source.id }];
  await jobs.launchConflictResolution(input);
  assert.equal(calls[0][0], "create");
  assert.equal(calls[0][1].id, `${base}:replacement-8`);
  assert.equal(calls[1][1].idempotencyKey, "integration-plan:worktree_integration:plan:start:replacement-8");
  for (const field of ["description", "acceptanceCriteria", "verificationCriteria"]) {
    assert.equal(Object.hasOwn(calls[0][1], field), false);
  }
});

test("a plan Session bound to a different worktree is rejected before mutation", async () => {
  const { worktreeIntegrationJobService: jobs, store, calls } = fixture();
  store.getSession = () => ({ id: "session", cwd: "/different" });
  await assert.rejects(jobs.launchConflictResolution(conflictInput()), { code: "CONFLICT_PLAN_SESSION_WORKSPACE_CHANGED" });
  assert.deepEqual(calls, []);
});

test("failed conflict Session startup retains only explicit failure recovery evidence", async () => {
  const error = new Error("launch failed");
  const { repositoryWorktreeIntegrationService: repository, calls } = fixture({
    startPreparedProjectSession: async () => { throw error; }
  });
  await assert.rejects(repository.createAndLaunchConflictTask({
    project: { id: "project" }, agent: { agentId: "agent" }, workspace: { path: "/integration" },
    title: "Conflict", integrationRunId: "run"
  }), (failure) => failure === error);
  assert.deepEqual(calls.map(([kind]) => kind), ["create", "creation-state"]);
  assert.deepEqual(calls[1], ["creation-state", "created", "failed", "START_FAILED"]);
});

test("integration wiring requests real source commits and preserves protection checks", async () => {
  let received;
  const protection = [];
  const { worktreeIntegrationJobService: jobs } = fixture({
    gitWorkspaces: { commitIntegrationChanges: async input => {
      received = input;
      await input.prepare();
      return { committed: true, headOid: "branch-head" };
    } },
    gitCommitProtection: { resolve: async (...args) => protection.push(args) }
  });
  const result = await jobs.commitChanges({ path: "/child", expectedHead: "reviewed-head",
    expectedStatusSummary: " M child.js", commitMessage: "Preserve child", jobId: "reviewed-job",
    protectionDecision: "include" });
  assert.equal(received.expectedHead, "reviewed-head");
  assert.equal(received.expectedStatusSummary, " M child.js");
  assert.equal(received.jobId, "reviewed-job");
  assert.equal(result.headOid, "branch-head");
  assert.deepEqual(protection, [["/child", { decision: "include", neverRemind: false }]]);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAcceptanceAssessment,
  completionSuggestionForTask,
  parseAcceptanceAssessment,
  presentTaskAcceptance,
  taskExecutionPatch,
  taskExecutionPrompt,
  TaskAcceptanceError
} from "../src/application/taskAcceptance.mjs";
import {
  callTaskAcceptanceDynamicTool,
  taskAcceptanceDynamicTools
} from "../src/application/taskAcceptanceDynamicTools.mjs";

const task = {
  id: "wi-1",
  status: "in_progress",
  revision: 1
};

const passingInput = {
  sourceSessionId: "session-1",
  results: [
    {
      criterion: "Unit tests pass",
      verdict: "passed",
      evidence: [{ summary: "Test suite passed", reference: "npm test" }]
    },
    {
      criterion: "Development app and backend start",
      verdict: "passed",
      evidence: [{ summary: "Both processes are healthy", reference: "scripts/dev-rebuild-restart.sh" }]
    }
  ]
};

test("invalid acceptance objects are rejected without changing the canonical Task DTO", () => {
  assert.equal(parseAcceptanceAssessment("{}"), null);
  assert.equal(parseAcceptanceAssessment({}), null);
  const presented = presentTaskAcceptance({
    id: "task:canonical",
    project_id: "work:1",
    title: "Canonical Task",
    description: "Description",
    acceptance_criteria: "Acceptance",
    verification_criteria: "Verification",
    priority: 3,
    lifecycle_state: "in_progress",
    main_agent_id: "agent:1",
    current_session_id: "session:1",
    execution_status: "running",
    acceptance_assessment_json: "{}",
    current_snapshot_id: "snapshot:1",
    revision: 2,
    resource_version: 4,
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T01:00:00.000Z"
  });
  assert.deepEqual(presented, {
    id: "task:canonical",
    projectId: "work:1",
    sessionPurpose: "ordinary",
    processingSource: null,
    parentTaskId: null,
    title: "Canonical Task",

    priority: 3,
    lifecycleState: "in_progress",
    autoTitleEnabled: true,
    coordinationEnabled: false,
    coordinationDispatches: [],
    archived: false,
    mainAgentId: "agent:1",
    currentSessionId: "session:1",
    creationState: "ready",
    creationErrorCode: null,
    executionStatus: "running",
    hasPendingScheduledWake: false,
    userSummary: null,
    deletionStatus: null,
    deletionError: null,
    acceptanceAssessment: null,
    completionSuggestion: null,
    currentSnapshotId: "snapshot:1",
    revision: 2,
    resourceVersion: 4,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T01:00:00.000Z"
  });
  assert.equal(Object.hasOwn(presented, "status"), false);
  assert.equal(Object.hasOwn(presented, "project_id"), false);
});

test("worker prompt leaves Task description and acceptance criteria in trusted context only", () => {
  const prompt = taskExecutionPrompt({
    title: "Ship feature",
    description: "Implement the requested behavior",
    acceptance_criteria: "Task-specific criterion"
  });
  assert.match(prompt, /请完成工作项「Ship feature」/);
  assert.doesNotMatch(prompt, /Implement the requested behavior/);
  assert.doesNotMatch(prompt, /Task-specific criterion/);
  assert.doesNotMatch(prompt, /任务描述：|验收标准：/);
});

test("passing acceptance binds non-empty checked outcomes and evidence to the Task revision", () => {
  const assessment = buildAcceptanceAssessment(task, passingInput, {
    now: "2026-08-18T00:00:00.000Z"
  });
  assert.equal(assessment.status, "passed");
  const suggestion = completionSuggestionForTask({
    ...task,
    acceptance_assessment_json: JSON.stringify(assessment)
  });
  assert.equal(suggestion?.recommended, true);
  assert.equal(suggestion.results[0].evidence[0].reference, "npm test");

  assert.throws(
    () => buildAcceptanceAssessment(task, {
      ...passingInput,
      results: [{ ...passingInput.results[0], evidence: [] }, passingInput.results[1]]
    }),
    (error) => error instanceof TaskAcceptanceError
      && error.code === "ACCEPTANCE_EVIDENCE_REQUIRED"
  );
});

test("failed, evidence-insufficient, stale, or incomplete assessments never suggest completion", () => {
  const assessment = buildAcceptanceAssessment(task, passingInput);
  assert.equal(completionSuggestionForTask({
    ...task,
    revision: 2,
    acceptance_assessment_json: JSON.stringify(assessment)
  }), null);

  const notProven = buildAcceptanceAssessment(task, {
    ...passingInput,
    results: [
      passingInput.results[0],
      { criterion: passingInput.results[1].criterion, verdict: "unknown", evidence: [] }
    ]
  });
  assert.equal(notProven.status, "not_proven");
  assert.equal(completionSuggestionForTask({
    ...task,
    acceptance_assessment_json: JSON.stringify(notProven)
  }), null);

  const failed = buildAcceptanceAssessment(task, {
    ...passingInput,
    results: [
      { ...passingInput.results[0], verdict: "failed" },
      passingInput.results[1]
    ]
  });
  assert.equal(failed.status, "not_proven");
  assert.equal(completionSuggestionForTask({
    ...task,
    acceptance_assessment_json: JSON.stringify(failed)
  }), null);

  assert.throws(
    () => buildAcceptanceAssessment(task, {
      ...passingInput,
      results: []
    }),
    (error) => error instanceof TaskAcceptanceError
      && error.code === "INVALID_ACCEPTANCE_RESULTS"
  );
});

test("Session lifecycle states update execution only and never prove Task acceptance", () => {
  const expected = new Map([
    ["complete", "completed"],
    ["paused", "paused"],
    ["idle", "idle"]
  ]);
  for (const [sessionStatus, executionStatus] of expected) {
    const patch = taskExecutionPatch(task, sessionStatus);
    assert.deepEqual(patch, { executionStatus });
    assert.equal(Object.hasOwn(patch, "acceptanceAssessment"), false);
    assert.equal(Object.hasOwn(patch, "completionSuggestion"), false);
    assert.equal(Object.hasOwn(patch, "status"), false);
  }
  assert.deepEqual(taskExecutionPatch({ ...task, status: "review" }, "complete"), {
    executionStatus: "completed"
  });
});

test("a paused Session can continue without creating or preserving an unsupported review", () => {
  assert.deepEqual(taskExecutionPatch(task, "paused"), { executionStatus: "paused" });
  assert.deepEqual(taskExecutionPatch(task, "running"), {
    executionStatus: "running"
  });
  assert.deepEqual(taskExecutionPatch({ ...task, status: "review" }, "paused"), {
    executionStatus: "paused"
  });
});

test("provider-neutral Task tool reports evidence as the authenticated Agent", async () => {
  const definition = taskAcceptanceDynamicTools.find((tool) => tool.name === "corptie_task_report_acceptance");
  assert.ok(definition);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const calls = [];
  const result = await callTaskAcceptanceDynamicTool((actorId, input, metadata) => {
    calls.push({ actorId, input, metadata });
    return { completionSuggestion: { recommended: true } };
  }, {
    actorId: "agent-one",
    tool: "corptie_task_report_acceptance",
    metadata: { sessionId: "session-one", taskId: "task-one" },
    arguments: { results: passingInput.results }
  });
  assert.equal(result.completionSuggestion.recommended, true);
  assert.deepEqual(calls, [{
    actorId: "agent-one",
    input: { results: passingInput.results },
    metadata: { sessionId: "session-one", taskId: "task-one" }
  }]);
});

test("provider-neutral bound Task recovery tool accepts no target id and returns the current definition", async () => {
  const definition = taskAcceptanceDynamicTools.find((tool) => tool.name === "corptie_task_get_bound");
  assert.ok(definition);
  assert.deepEqual(definition.inputSchema.required, []);
  assert.deepEqual(definition.inputSchema.properties, {});
  const calls = [];
  const result = await callTaskAcceptanceDynamicTool({
    getBoundTask(actorId, input, metadata) {
      calls.push({ actorId, input, metadata });
      return { id: metadata.taskId, title: "Current bound Task" };
    }
  }, {
    actorId: "agent:one", tool: "corptie_task_get_bound", arguments: {},
    metadata: { sessionId: "session:one", taskId: "task:one" }
  });
  assert.equal(result.title, "Current bound Task");
  assert.deepEqual(calls, [{
    actorId: "agent:one", input: {}, metadata: { sessionId: "session:one", taskId: "task:one" }
  }]);
});

test("provider-neutral completion takes only the target and retry identifiers", async () => {
  const definition = taskAcceptanceDynamicTools.find((tool) => tool.name === "corptie_task_complete");
  assert.ok(definition);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const fields = new Set(["targetTaskId", "projectId", "requestId", "idempotencyKey"]);
  assert.deepEqual(new Set(definition.inputSchema.required), fields);
  assert.deepEqual(new Set(Object.keys(definition.inputSchema.properties)), fields);
  assert.match(definition.description, /without user authorization or message evidence/);
  const calls = [];
  const argumentsValue = {
    targetTaskId: "task:one", projectId: "work:one",
    requestId: "request:one", idempotencyKey: "completion:one"
  };
  const result = await callTaskAcceptanceDynamicTool({
    reportAcceptance() { throw new Error("wrong handler"); },
    completeTask(actorId, input, metadata) {
      calls.push({ actorId, input, metadata });
      return { task: { id: input.targetTaskId, status: "done" } };
    }
  }, {
    actorId: "agent:one", tool: "corptie_task_complete",
    arguments: argumentsValue,
    metadata: { sessionId: "provider-session:one", logicalSessionId: "session:logical" }
  });
  assert.equal(result.task.status, "done");
  assert.deepEqual(calls[0], {
    actorId: "agent:one", input: argumentsValue,
    metadata: { sessionId: "provider-session:one", logicalSessionId: "session:logical" }
  });
});

test("provider-neutral revision tool carries only the new problem definition", async () => {
  const definition = taskAcceptanceDynamicTools.find((tool) => tool.name === "corptie_task_revise");
  assert.ok(definition);
  assert.deepEqual(new Set(definition.inputSchema.required), new Set(["expectedRevision", "next", "sourceMessageId"]));
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(definition.inputSchema.properties.next.properties, "goal"), false);
  const calls = [];
  const argumentsValue = {
    expectedRevision: 3,
    sourceMessageId: "user-message:revision-request",
    next: { title: "Next problem", description: "Next scope" },
    executionSummary: "Previous problem completed."
  };
  const result = await callTaskAcceptanceDynamicTool({
    reviseTask(actorId, input, metadata) {
      calls.push({ actorId, input, metadata });
      return { task: { id: "task:one", revision: 4 }, snapshot: { version: 3 } };
    }
  }, {
    actorId: "agent:one",
    tool: "corptie_task_revise",
    arguments: argumentsValue,
    metadata: { sessionId: "provider-session:one", taskId: "task:one" }
  });
  assert.equal(result.task.revision, 4);
  assert.deepEqual(calls, [{
    actorId: "agent:one",
    input: argumentsValue,
    metadata: { sessionId: "provider-session:one", taskId: "task:one" }
  }]);
});

 test("retired definition fields are not reintroduced by reporting and empty or duplicate outcomes fail", () => {
  const assessment = buildAcceptanceAssessment(task, passingInput);
  assert.equal(assessment.taskRevision, task.revision);
  assert.equal(Object.hasOwn(assessment, "criteriaSnapshot"), false);
  for (const results of [[], [{...passingInput.results[0],criterion:" "}], [passingInput.results[0],passingInput.results[0]]]) {
    assert.throws(() => buildAcceptanceAssessment(task, {...passingInput,results}), {code:"INVALID_ACCEPTANCE_RESULTS"});
  }
  assert.equal(completionSuggestionForTask({...task,acceptanceAssessment:{...assessment,taskRevision:undefined}}),null);
 });

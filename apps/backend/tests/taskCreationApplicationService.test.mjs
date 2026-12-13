import assert from "node:assert/strict";
import test from "node:test";
import { createTaskAndSession } from "../src/application/taskCreationApplicationService.mjs";

function fixture() {
  const tasks = new Map();
  const sessions = new Map();
  let persistCount = 0;
  let startCount = 0;
  const startCommands = [];
  const projectService = {
    store: {
      getTask: (id) => tasks.get(id) ?? null,
      getSession: (id) => sessions.get(id) ?? null,
      setTaskCreationState: (id, state, code) => {
        const task = tasks.get(id);
        if (task) { task.creation_state = state; task.creation_error_code = code ?? null; }
        return task;
      }
    },
    createTask: (input) => {
      persistCount += 1;
      const task = {
        id: input.id,
        project_id: input.projectId,
        title: input.title,
        description: input.description ?? "",
        acceptance_criteria: input.acceptanceCriteria ?? "",
        verification_criteria: input.verificationCriteria ?? "",
        priority: input.priority ?? "medium",
        main_agent_id: input.mainAgentId,
        resource_version: 1,
        current_session_id: null
      };
      tasks.set(task.id, task);
      return task;
    },
    getTask: (id) => tasks.get(id)
  };
  const db=projectService.store;
  db.markTaskCreationPending=async(id,target)=>{assert.equal(db.getTask(id).main_agent_id,target.agentId);return db.setTaskCreationState(id,'pending');};
  db.readTaskCreationPair=async(id,sessionId)=>{const task=db.getTask(id),session=db.getSession(sessionId);if(!task||!session||task.current_session_id!==session.id||session.taskId!==task.id||session.projectId!==task.project_id)throw Object.assign(new Error('Persisted companion Session is missing or not bound to the same Task and Project.'),{code:'TASK_SESSION_BINDING_INCOMPLETE'});return {task,session};};
  db.commitTaskCreationReady=async(id,sessionId)=>{const pair=await db.readTaskCreationPair(id,sessionId);const changed=pair.task.creation_state!=='ready';return {...pair,task:db.setTaskCreationState(id,'ready'),changed};};
  db.recordTaskCreationFailure=async(id,{pending,code})=>{const task=db.getTask(id);try{const pair=await db.readTaskCreationPair(id,task?.current_session_id);return {...pair,status:'binding_ready'};}catch{}return {task:db.setTaskCreationState(id,pending?'pending':'failed',code),status:pending?'pending':'failed'};};
  const startProjectSession = async (command) => {
    startCount += 1;
    startCommands.push(command);
    const session = { id: `session:${command.taskId}`, taskId: command.taskId, projectId: tasks.get(command.taskId).project_id };
    sessions.set(session.id, session);
    tasks.set(command.taskId, {
      ...tasks.get(command.taskId),
      current_session_id: session.id,
      resource_version: 2
    });
    return { status: "ready", session, receipt: { operationId: command.idempotencyKey } };
  };
  return {
    projectService,
    startProjectSession,
    startCommands,
    counts: () => ({ persistCount, startCount })
  };
}

test("a new task keeps the built-in assistant ID through creation and deferred startup", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "assistant" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "builtin-role" };
  const created = await createTaskAndSession(input);
  assert.equal(created.task.main_agent_id, "assistant");
  assert.equal(f.startCommands[0].assigneeAgentId, "assistant");
  assert.equal(f.startCommands[0].dispatchInitialTurn, false);
  assert.equal((await createTaskAndSession(input)).session.id, created.session.id);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("invalid role identifiers are rejected before persisting a Task or reserving a Session", async () => {
  const f = fixture();
  await assert.rejects(createTaskAndSession({ ...f,
    taskInput: { projectId: "work:one", title: "New", mainAgentId: "assistant:other" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "bad-role"
  }), { code: "INVALID_AGENT_ID" });
  assert.deepEqual(f.counts(), { persistCount: 0, startCount: 0 });
});

test("creation forwards selected model and reasoning to the companion Session", async () => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
    const f = fixture();
    await createTaskAndSession({ ...f,
      taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
      sourceSessionId: "session:source", providerId, idempotencyKey: "settings",
      model: "model:test", reasoningLevel: "high"
    });
    assert.equal(f.startCommands[0].providerId, providerId);
    assert.equal(f.startCommands[0].model, "model:test");
    assert.equal(f.startCommands[0].reasoningLevel, "high");
  }
});

test("creation starts with the committed post-event version, not the returned snapshot", async () => {
  const f = fixture();
  const create = f.projectService.createTask;
  f.projectService.createTask = (input) => {
    const task = create(input);
    const snapshot = { ...task };
    task.resource_version = 2;
    task.revision = 2;
    task.title = "Updated title";
    return snapshot;
  };
  await createTaskAndSession({
    ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "post-event"
  });
  assert.equal(Object.hasOwn(f.startCommands[0], "expectedTaskVersion"), false);
  assert.equal(f.startCommands[0].dispatchInitialTurn, false);
});

test("a failed startup can resume the same persisted Task without a second Task", async () => {
  const f = fixture();
  const input = {
    ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "recover"
  };
  await assert.rejects(createTaskAndSession({ ...input, startProjectSession: async () => {
    throw Object.assign(new Error("Conflict"), { code: "TASK_VERSION_CONFLICT" });
  } }), { code: "TASK_VERSION_CONFLICT" });
  const recovered = await createTaskAndSession(input);
  assert.ok(recovered.session);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("canonical Task creation persists one deferred companion Session in one operation", async () => {
  const f = fixture();
  const created = await createTaskAndSession({
    projectService: f.projectService,
    startProjectSession: f.startProjectSession,
    taskInput: {
      projectId: "work:one",
      title: "Atomic creation",
      mainAgentId: "agent:worker"
    },
    creationOrigin: { originType: "session", creatorSessionId: "session:source" },
    sourceSessionId: "session:source",
    providerId: "provider:test",
    idempotencyKey: "create-one"
  });

  assert.match(created.task.id, /^task:create:[a-f0-9]{64}$/);
  assert.equal(created.task.current_session_id, created.session.id);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
  assert.equal(f.startCommands[0].dispatchInitialTurn, false);
});

test("canonical Task creation replays by source Session and idempotency key without duplicates", async () => {
  const f = fixture();
  const input = {
    projectService: f.projectService,
    startProjectSession: f.startProjectSession,
    taskInput: {
      projectId: "work:one",
      title: "Idempotent creation",
      mainAgentId: "agent:worker"
    },
    creationOrigin: { originType: "session", creatorSessionId: "session:source" },
    sourceSessionId: "session:source",
    providerId: "provider:test",
    idempotencyKey: "same-key"
  };

  const first = await createTaskAndSession(input);
  const replay = await createTaskAndSession(input);

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.session.id, first.session.id);
  assert.equal(replay.idempotentReplay, true);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("canonical Task creation rejects conflicting reuse of an idempotency key", async () => {
  const f = fixture();
  const base = {
    projectService: f.projectService,
    startProjectSession: f.startProjectSession,
    taskInput: { projectId: "work:one", title: "Original", mainAgentId: "agent:worker" },
    creationOrigin: { originType: "session", creatorSessionId: "session:source" },
    sourceSessionId: "session:source",
    providerId: "provider:test",
    idempotencyKey: "conflict-key"
  };
  await createTaskAndSession(base);

  await assert.rejects(
    () => createTaskAndSession({ ...base, taskInput: { ...base.taskInput, title: "Changed" } }),
    { code: "ENTITY_CREATION_CONFLICT", statusCode: 409 }
  );
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("ready-shaped replies cannot succeed without a persisted two-way Task/Project binding", async () => {
  for (const fault of ["missing", "pointer", "task", "project"]) {
    const f = fixture();
    const options = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
      sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: fault };
    let taskId;
    await assert.rejects(createTaskAndSession({ ...options, startProjectSession: async command => {
      taskId = command.taskId;
      if (fault === "missing") return { status: "ready", session: { id: "phantom" } };
      const value = await f.startProjectSession(command);
      if (fault === "pointer") f.projectService.store.getTask(taskId).current_session_id = null;
      if (fault === "task") f.projectService.store.getSession(value.session.id).taskId = "task:other";
      if (fault === "project") f.projectService.store.getSession(value.session.id).projectId = "work:other";
      return value;
    } }), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
    assert.equal(f.projectService.store.getTask(taskId).creation_state, "failed");
  }
});

test("parallel identical creates share one startup, while pending startup never reports success", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "parallel" };
  const [one, two] = await Promise.all([createTaskAndSession(input), createTaskAndSession(input)]);
  assert.equal(one.session.id, two.session.id);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
  let taskId;
  await assert.rejects(createTaskAndSession({ ...input, idempotencyKey: "pending", startProjectSession: async command => {
    taskId = command.taskId;
    return { status: "pending" };
  } }), error => error.code === "START_NOT_READY" && error.creationRecovery.status === "pending");
  assert.equal(f.projectService.store.getTask(taskId).creation_state, "pending");
});

test("a stale existing companion cannot turn an idempotent replay into success", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "stale" };
  const created = await createTaskAndSession(input);
  f.projectService.store.getSession(created.session.id).projectId = "work:wrong";
  await assert.rejects(createTaskAndSession(input), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
});

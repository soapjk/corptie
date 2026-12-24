import assert from "node:assert/strict";
import test from "node:test";
import { createAndStartWorkerSession } from "../src/application/taskCreationApplicationService.mjs";

function fixture() {
  const tasks = new Map();
  const sessions = new Map();
  let persistCount = 0;
  let startCount = 0;
  const startCommands = [];
  const projectService = {
    store: {
      getWorkerSession: (id) => tasks.get(id) ?? null,
      getSession: (id) => sessions.get(id) ?? null,
      setWorkerSessionCreationState: (id, state, code) => {
        const task = tasks.get(id);
        if (task) { task.creation_state = state; task.creation_error_code = code ?? null; }
        return task;
      }
    },
    createWorkerSession: (input) => {
      persistCount += 1;
      const task = {
        id: input.id,
        project_id: input.projectId,
        title: input.title,
        description: input.description ?? "",
        acceptance_criteria: input.acceptanceCriteria ?? "",
        verification_criteria: input.verificationCriteria ?? "",
        role_id: input.mainAgentId,
        ownership_revision: 1,
        legacy_session_id: null
      };
      tasks.set(task.id, task);
      return task;
    },
    getWorkerSession: (id) => tasks.get(id)
  };
  const db=projectService.store;
  db.markWorkerSessionCreationPending=async(id,target)=>{assert.equal(db.getWorkerSession(id).role_id,target.agentId);return db.setWorkerSessionCreationState(id,'pending');};
  db.readWorkerSessionCreationPair=async(id,sessionId)=>{const task=db.getWorkerSession(id),session=db.getSession(sessionId);if(!task||!session||task.legacy_session_id!==session.id||session.workerSessionId!==task.id||session.projectId!==task.project_id)throw Object.assign(new Error('Persisted companion Session is missing or not bound to the same Task and Project.'),{code:'TASK_SESSION_BINDING_INCOMPLETE'});return {task,session};};
  db.commitWorkerSessionCreationReady=async(id,sessionId)=>{const pair=await db.readWorkerSessionCreationPair(id,sessionId);const changed=pair.task.creation_state!=='ready';return {...pair,task:db.setWorkerSessionCreationState(id,'ready'),changed};};
  db.recordWorkerSessionCreationFailure=async(id,{pending,code})=>{const task=db.getWorkerSession(id);try{const pair=await db.readWorkerSessionCreationPair(id,task?.legacy_session_id);return {...pair,status:'binding_ready'};}catch{}return {task:db.setWorkerSessionCreationState(id,pending?'pending':'failed',code),status:pending?'pending':'failed'};};
  const startProjectSession = async (command) => {
    startCount += 1;
    startCommands.push(command);
    const session = { id: command.workerSessionId, logicalSessionId: command.workerSessionId, workerSessionId: command.workerSessionId, projectId: tasks.get(command.workerSessionId).project_id };
    sessions.set(session.id, session);
    tasks.set(command.workerSessionId, {
      ...tasks.get(command.workerSessionId),
      legacy_session_id: session.id,
      ownership_revision: 2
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

test("a new task keeps its role ID through creation and deferred startup", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:normal" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "new-role" };
  const created = await createAndStartWorkerSession(input);
  assert.equal(created.task.role_id, "agent:normal");
  assert.equal(f.startCommands[0].assigneeAgentId, "agent:normal");
  assert.equal(f.startCommands[0].dispatchInitialTurn, false);
  assert.equal((await createAndStartWorkerSession(input)).session.id, created.session.id);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("retry resumes the same pending projection only with its own reservation", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:normal" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "pending" };
  const { task, session } = await createAndStartWorkerSession(input);
  const { store } = f.projectService;
  store.getSession(session.id).awaitingStartupBinding = true;
  store.getWorkerSession(task.id).creation_state = "pending";
  const reservation = { workerSessionId: "session:other", sessionId: session.id, projectId: session.projectId };
  store.readStartupReservation = id => id === session.id ? reservation : null;
  await assert.rejects(createAndStartWorkerSession(input), error =>
    error.code === "TASK_SESSION_BINDING_INCOMPLETE" && error.creationRecovery.status === "failed");
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
  reservation.workerSessionId = task.id;
  const retry = await createAndStartWorkerSession(input);
  assert.equal(retry.session.id, session.id);
  assert.equal(retry.task.creation_state, "ready");
  assert.deepEqual(f.startCommands[1], f.startCommands[0]);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 2 });
});

test("invalid role identifiers are rejected before persisting a Task or reserving a Session", async () => {
  const f = fixture();
  await assert.rejects(createAndStartWorkerSession({ ...f,
    taskInput: { projectId: "work:one", title: "New", mainAgentId: "assistant" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "bad-role"
  }), { code: "INVALID_AGENT_ID" });
  assert.deepEqual(f.counts(), { persistCount: 0, startCount: 0 });
});

test("creation forwards selected model and reasoning to the companion Session", async () => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
    const f = fixture();
    await createAndStartWorkerSession({ ...f,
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
  const create = f.projectService.createWorkerSession;
  f.projectService.createWorkerSession = (input) => {
    const task = create(input);
    const snapshot = { ...task };
    task.ownership_revision = 2;
    task.revision = 2;
    task.title = "Updated title";
    return snapshot;
  };
  await createAndStartWorkerSession({
    ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "post-event"
  });
  assert.equal(Object.hasOwn(f.startCommands[0], "expectedWorkerSessionVersion"), false);
  assert.equal(f.startCommands[0].dispatchInitialTurn, false);
});

test("a failed startup can resume the same persisted Task without a second Task", async () => {
  const f = fixture();
  const input = {
    ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "recover"
  };
  await assert.rejects(createAndStartWorkerSession({ ...input, startProjectSession: async () => {
    throw Object.assign(new Error("Conflict"), { code: "TASK_VERSION_CONFLICT" });
  } }), { code: "TASK_VERSION_CONFLICT" });
  const recovered = await createAndStartWorkerSession(input);
  assert.ok(recovered.session);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("canonical Task creation persists one deferred companion Session in one operation", async () => {
  const f = fixture();
  const created = await createAndStartWorkerSession({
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

  assert.match(created.task.id, /^session:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(created.task.legacy_session_id, created.session.id);
  assert.equal(created.task.id, created.session.logicalSessionId);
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

  const first = await createAndStartWorkerSession(input);
  const replay = await createAndStartWorkerSession(input);

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.session.id, first.session.id);
  assert.equal(replay.idempotentReplay, true);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("a TaskSession reservation is scoped to its source and rejects a second identity namespace", async () => {
  const f = fixture();
  const taskInput = { projectId: "work:one", title: "New", mainAgentId: "agent:worker" };
  const input = { ...f, taskInput, sourceSessionId: "session:one", providerId: "provider:test", idempotencyKey: "key" };
  await assert.rejects(createAndStartWorkerSession({ ...input, taskInput: { ...taskInput, id: "task:retired" } }),
    { code: "INVALID_WORKER_SESSION_ID" });
  assert.deepEqual(f.counts(), { persistCount: 0, startCount: 0 });
  const a = await createAndStartWorkerSession(input);
  const b = await createAndStartWorkerSession({ ...input, sourceSessionId: "session:two" });
  assert.notEqual(a.task.id, b.task.id);
  assert.deepEqual(f.startCommands.map(command => command.workerSessionId), [a.task.id, b.task.id]);
  assert.deepEqual(f.counts(), { persistCount: 2, startCount: 2 });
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
  await createAndStartWorkerSession(base);

  await assert.rejects(
    () => createAndStartWorkerSession({ ...base, taskInput: { ...base.taskInput, title: "Changed" } }),
    { code: "ENTITY_CREATION_CONFLICT", statusCode: 409 }
  );
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

test("ready-shaped replies cannot succeed without a persisted two-way Task/Project binding", async () => {
  for (const fault of ["missing", "pointer", "task", "project"]) {
    const f = fixture();
    const options = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
      sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: fault };
    let workerSessionId;
    await assert.rejects(createAndStartWorkerSession({ ...options, startProjectSession: async command => {
      workerSessionId = command.workerSessionId;
      if (fault === "missing") return { status: "ready", session: { id: "phantom" } };
      const value = await f.startProjectSession(command);
      if (fault === "pointer") f.projectService.store.getWorkerSession(workerSessionId).legacy_session_id = null;
      if (fault === "task") f.projectService.store.getSession(value.session.id).workerSessionId = "session:other";
      if (fault === "project") f.projectService.store.getSession(value.session.id).projectId = "work:other";
      return value;
    } }), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
    assert.equal(f.projectService.store.getWorkerSession(workerSessionId).creation_state, "failed");
  }
});

test("parallel identical creates share one startup, while pending startup never reports success", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "parallel" };
  const [one, two] = await Promise.all([createAndStartWorkerSession(input), createAndStartWorkerSession(input)]);
  assert.equal(one.session.id, two.session.id);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
  let workerSessionId;
  await assert.rejects(createAndStartWorkerSession({ ...input, idempotencyKey: "pending", startProjectSession: async command => {
    workerSessionId = command.workerSessionId;
    return { status: "pending" };
  } }), error => error.code === "START_NOT_READY" && error.creationRecovery.status === "pending");
  assert.equal(f.projectService.store.getWorkerSession(workerSessionId).creation_state, "pending");
});

test("a stale existing companion cannot turn an idempotent replay into success", async () => {
  const f = fixture();
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:worker" },
    sourceSessionId: "session:source", providerId: "provider:test", idempotencyKey: "stale" };
  const created = await createAndStartWorkerSession(input);
  f.projectService.store.getSession(created.session.id).projectId = "work:wrong";
  await assert.rejects(createAndStartWorkerSession(input), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
});

test("desktop concurrent creates share one first admission and a completed worker never receives a replay", async () => {
  const f = fixture();
  const admitted = [];
  const input = { ...f, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:normal" },
    sourceSessionId: "user:local-macos", providerId: "codex-app-server", idempotencyKey: "initial", serviceTier: "priority",
    initialMessage: { text: "first" }, submit: async session => admitted.push(session.id) };
  const first = createAndStartWorkerSession(input);
  const same = createAndStartWorkerSession(input);
  await assert.rejects(createAndStartWorkerSession({ ...input, initialMessage: { text: "another" } }),
    { code: "IDEMPOTENCY_CONFLICT" });
  const [created, duplicate] = await Promise.all([first, same]);
  assert.equal(duplicate.session.id, created.session.id);
  await assert.rejects(createAndStartWorkerSession(input), { code: "SESSION_ALREADY_CREATED" });
  assert.equal(f.startCommands[0].serviceTier, "priority");
  assert.deepEqual(admitted, [created.session.id]);
  assert.deepEqual(f.counts(), { persistCount: 1, startCount: 1 });
});

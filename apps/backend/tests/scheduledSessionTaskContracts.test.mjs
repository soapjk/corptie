import assert from "node:assert/strict";
import http from "node:http";
import { validateScheduledSessionTaskInput, validateScheduledSessionTaskPatch } from "../src/domain/scheduledSessionTask.mjs";
import test from "node:test";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { handleScheduledSessionTaskHttpRequest } from "../src/application/scheduledSessionTaskHttpApi.mjs";
import {
  callScheduledSessionTaskDynamicTool,
  scheduledSessionTaskDynamicTools
} from "../src/application/scheduledSessionTaskDynamicTools.mjs";

test("Host Tool contract injects the runtime actor and never accepts an actor from model arguments", async () => {
  const calls = [];
  const service = {
    create(input, actor) { calls.push({ input, actor }); return { automationId: "automation:one" }; },
    update(id, patch) { return { id, patch }; }
  };
  const catalog = new HostToolCatalog([{
    id: "scheduled",
    tools: scheduledSessionTaskDynamicTools,
    authorize: ({ actorId, metadata }) => actorId === "agent:runtime" && metadata?.sessionId === "session:runtime",
    execute: (input) => callScheduledSessionTaskDynamicTool(service, input)
  }]);
  const definition = catalog.definitions({
    actorId: "agent:runtime",
    metadata: { sessionId: "session:runtime", logicalSessionId: "logical:runtime", providerBindingId: "binding:runtime" }
  }).find((tool) => tool.name === "corptie_scheduled_tasks_manage");
  assert.equal(definition.name, "corptie_scheduled_tasks_manage");
  assert.match(definition.description, /计划任务/);
  assert.deepEqual(definition.inputSchema.properties.schedule_type.enum, [
    "at", "after", "interval", "processExit", "condition", "once"
  ]);
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.deepEqual(definition.inputSchema.allOf[0].then.required, ["name", "schedule_type"]);
  assert.match(definition.inputSchema.properties.message.description, /Omit it when no Session message/);
  assert.deepEqual(definition.inputSchema.properties.actions.items.oneOf
    .map((item) => item.properties.type.const), ["activateSession", "localNotification"]);
  assert.equal(Object.hasOwn(definition.inputSchema.properties, "actor_id"), false);

  await catalog.execute({
    actorId: "agent:runtime",
    metadata: { sessionId: "session:runtime", logicalSessionId: "logical:runtime", providerBindingId: "binding:runtime" },
    tool: definition.name,
    arguments: {
      action: "create",
      name: "Wake up",
      logical_session_id: "logical:target",
      message: "wake",
      schedule_type: "once",
      run_at: "2026-08-22T12:00:00Z",
      expires_at: "2026-08-23T12:00:00Z"
    }
  });
  assert.deepEqual(calls[0].actor, { type: "session", id: "logical:runtime", providerBindingId: "binding:runtime" });
  assert.equal(calls[0].input.logicalSessionId, "logical:target");
  await catalog.execute({
    actorId: "agent:runtime",
    metadata: { sessionId: "session:runtime", logicalSessionId: "logical:runtime", providerBindingId: "binding:runtime" },
    tool: definition.name,
    arguments: {
      action: "create",
      name: "Wait for ready flag",
      logical_session_id: "logical:target",
      message: "wake when ready",
      schedule_type: "condition",
      expires_after_seconds: 3600,
      condition: {
        script: "test -f ready.flag",
        check_interval_seconds: 7,
        timeout_seconds: 9,
        working_directory: "/tmp"
      }
    }
  });
  assert.deepEqual(calls[1].input.condition, {
    script: "test -f ready.flag",
    checkIntervalSeconds: 7,
    timeoutSeconds: 9,
    workingDirectory: "/tmp"
  });
  const runtime = {
    actorId: "agent:runtime",
    metadata: { sessionId: "session:runtime", logicalSessionId: "logical:runtime", providerBindingId: "binding:runtime" }
  };
  const create = { name: "Repeat", schedule_type: "interval", interval_seconds: 60, message: "tick" };
  for (const args of [{}, { task_id: "old" }, { operation_id: "queued" }, { worker_session_id: "session:one" }]) {
    await assert.rejects(catalog.execute({ ...runtime, tool: definition.name, arguments: { action: "get", ...args } }),
      { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
  }
  const conflict = { expires_at: "2030-01-01T00:00:00Z", expires_after_seconds: 60 };
  for (const [tool, args] of [
    [definition.name, { action: "create", ...create }],
    ["corptie_automations_create", create]
  ]) {
    await catalog.execute({ ...runtime, tool, arguments: args });
    assert.equal(calls.at(-1).input.expiresAt, undefined);
    assert.equal(calls.at(-1).input.expiresAfterSeconds, undefined);
    await assert.rejects(catalog.execute({ ...runtime, tool, arguments: { ...args, ...conflict } }),
      { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
  }
  for (const [tool, args] of [
    [definition.name, { action: "update", automation_id: "automation:one" }],
    ["corptie_automations_update", { automation_id: "automation:one" }]
  ]) {
    const update = patch => catalog.execute({
      ...runtime, tool, arguments: { ...args, resource_version: 2, ...patch }
    });
    assert.equal((await update({ expires_at: null })).patch.expiresAt, null);
    assert.equal(Object.hasOwn((await update({ name: "New" })).patch, "expiresAt"), false);
    await assert.rejects(update(conflict), { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
  }
  await assert.rejects(() => catalog.execute({
    actorId: "agent:forged",
    metadata: { sessionId: "session:runtime", logicalSessionId: "logical:runtime", providerBindingId: "binding:runtime" },
    tool: definition.name,
    arguments: { action: "list" }
  }), (error) => error.code === "SESSION_TOOL_FORBIDDEN");
});

test("provider-neutral Automation aliases dispatch with the finalized logical Session scope", async () => {
  const calls = [];
  const service = {
    create(input, actor) { calls.push(["create", input, actor]); return { automationId: "automation:one" }; },
    list(input, actor) { calls.push(["list", input, actor]); return []; },
    get(id, actor) { calls.push(["get", id, actor]); return { automationId: id }; },
    update(id, input, actor) { calls.push(["update", id, input, actor]); return { automationId: id }; },
    pause(id, actor) { calls.push(["pause", id, actor]); },
    resume(id, actor) { calls.push(["resume", id, actor]); },
    cancel(id, actor) { calls.push(["cancel", id, actor]); },
    runNow(id, actor) { calls.push(["run", id, actor]); }
  };
  const names = scheduledSessionTaskDynamicTools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "corptie_scheduled_tasks_manage",
    "corptie_automations_create",
    "corptie_automations_list",
    "corptie_automations_update",
    "corptie_automations_get",
    "corptie_automations_pause",
    "corptie_automations_resume",
    "corptie_automations_cancel",
    "corptie_automations_run_now"
  ]);

  const runtime = {
    actorId: "agent:runtime",
    metadata: {
      sessionId: "session:runtime", providerBindingId: "binding:runtime",
      logicalSessionId: "logical:runtime"
    }
  };
  await callScheduledSessionTaskDynamicTool(service, {
    ...runtime,
    tool: "corptie_automations_create",
    arguments: {
      name: "Bound task",
      schedule_type: "after",
      delay_seconds: 30,
      expires_after_seconds: 60
    }
  });
  await callScheduledSessionTaskDynamicTool(service, {
    ...runtime,
    tool: "corptie_automations_list",
    arguments: {}
  });
  await callScheduledSessionTaskDynamicTool(service, {
    ...runtime,
    tool: "corptie_automations_run_now",
    arguments: { automation_id: "automation:one" }
  });

  assert.equal(calls[0][1].logicalSessionId, "logical:runtime");
  assert.equal(Object.hasOwn(calls[0][1], "message"), false);
  assert.deepEqual(calls[0][2], { type: "session", id: "logical:runtime", providerBindingId: "binding:runtime" });
  assert.deepEqual(calls[1][1], { logicalSessionId: "logical:runtime", status: undefined });
  assert.deepEqual(calls[2], ["run", "automation:one", { type: "session", id: "logical:runtime", providerBindingId: "binding:runtime" }]);
});

test("canonical Automation schema uses message as the only Session-delivery parameter", async () => {
  const catalog = new HostToolCatalog([{
    id: "scheduled",
    tools: scheduledSessionTaskDynamicTools,
    authorize: () => true,
    execute: () => ({})
  }]);
  const base = {
    actorId: "agent:runtime",
    metadata: { logicalSessionId: "logical:runtime" },
    tool: "corptie_automations_create"
  };
  const schedule = {
    name: "Strict delivery contract",
    schedule_type: "after",
    delay_seconds: 30,
    expires_after_seconds: 60
  };

  await assert.rejects(() => catalog.execute({
    ...base,
    arguments: schedule
  }), (error) => error.code === "TOOL_ARGUMENT_SCHEMA_INVALID");
  await assert.rejects(() => catalog.execute({
    ...base,
    arguments: {
      ...schedule,
      actions: [{ type: "queueSessionMessage", message: "legacy nested message" }]
    }
  }), (error) => error.code === "TOOL_ARGUMENT_SCHEMA_INVALID");
  await assert.rejects(() => catalog.execute({
    ...base,
    arguments: {
      ...schedule,
      actions: [{ type: "localNotification" }]
    }
  }), (error) => error.code === "TOOL_ARGUMENT_SCHEMA_INVALID");

  await catalog.execute({ ...base, arguments: { ...schedule, message: "wake the Session" } });
  await catalog.execute({
    ...base,
    arguments: { ...schedule, actions: [{ type: "activateSession" }] }
  });
});

test("HTTP contract exposes create, list, detail, update, lifecycle actions, and run now", async () => {
  const calls = [];
  const performance = [];
  const service = {
    create(input, actor) { calls.push(["create", input, actor]); return { automationId: "automation:one" }; },
    list(input, actor) { calls.push(["list", input, actor]); return [{ automationId: "automation:one" }]; },
    get(id, actor) { calls.push(["get", id, actor]); return { automationId: id, runs: [], events: [] }; },
    update(id, input, actor) { calls.push(["update", id, input, actor]); return { automationId: id }; },
    pause(id, actor) { calls.push(["pause", id, actor]); return { automationId: id, status: "paused" }; },
    resume(id, actor) { calls.push(["resume", id, actor]); return { automationId: id, status: "active" }; },
    cancel(id, actor) { calls.push(["cancel", id, actor]); return { automationId: id, status: "cancelled" }; },
    async runNow(id, actor) {
      calls.push(["run", id, actor]);
      return { automationId: id, runId: "run:one", agentOperationId: "operation:one" };
    }
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (!handleScheduledSessionTaskHttpRequest({
      request,
      response,
      url,
      service,
      resolveActor: () => ({ type: "user", id: "user:trusted-runtime" }),
      resolveCurrentLogicalSessionId: () => "logical:current",
      observePerformance: (measurement) => performance.push(measurement)
    })) {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const create = await fetch(`${base}/scheduled-tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ logicalSessionId: "logical:one", scheduleType: "once", message: "wake" })
    });
    assert.equal(create.status, 201);
    assert.equal((await create.json()).task.automationId, "automation:one");
    const enrichedList = await fetch(
      `${base}/scheduled-tasks?logicalSessionId=logical%3Aone&includeRuns=true`
    );
    assert.equal(enrichedList.status, 200);
    assert.match(enrichedList.headers.get("server-timing"), /service;dur=.*serialize;dur=.*total;dur=/);
    assert.ok(enrichedList.headers.get("x-corptie-request-id"));
    assert.equal(calls.at(-1)[1].includeRuns, true);
    assert.equal(performance.at(-1).includeRuns, true);
    assert.equal(performance.at(-1).taskCount, 1);
    assert.equal((await fetch(`${base}/scheduled-tasks/automation%3Aone`)).status, 200);
    assert.equal((await fetch(`${base}/scheduled-tasks/automation%3Aone`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ timezone: "UTC" })
    })).status, 200);
    for (const action of ["pause", "resume", "cancel", "run"]) {
      assert.equal((await fetch(`${base}/scheduled-tasks/automation%3Aone/${action}`, { method: "POST" })).status, 200);
    }
    assert.equal((await fetch(`${base}/scheduled-session-tasks`)).status, 200);
    assert.equal((await fetch(`${base}/automations`)).status, 200);
    const triggered = await fetch(`${base}/automations/automation%3Aone/run`, { method: "POST" });
    assert.deepEqual((await triggered.json()).run, {
      automationId: "automation:one", runId: "run:one", agentOperationId: "operation:one"
    });
    const currentCreate = await fetch(`${base}/automations`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corptie-session-id": "session:current" },
      body: JSON.stringify({ scheduleType: "after", delaySeconds: 10, message: "current" })
    });
    assert.equal(currentCreate.status, 201);
    assert.equal(calls.at(-1)[1].logicalSessionId, "logical:current");
    const currentList = await fetch(`${base}/automations?currentSession=true`, {
      headers: { "x-corptie-session-id": "session:current" }
    });
    assert.equal(currentList.status, 200);
    assert.equal(calls.at(-1)[1].logicalSessionId, "logical:current");
    assert.equal(calls.every((call) => call.at(-1).id === "user:trusted-runtime"), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("editing an Automation message rebuilds only its derived action, preserving explicit conflicts and observer restrictions",()=>{
  const options={now:new Date("2026-12-01T00:00:00Z")};
  const input={logicalSessionId:"session:worker",name:"Watch",scheduleType:"interval",intervalSeconds:60,
    message:"Before",actions:[{type:"localNotification",body:"Keep"}]};
  const task=validateScheduledSessionTaskInput(input,options);
  const changed=validateScheduledSessionTaskPatch({message:"After"},task,options);
  assert.deepEqual(changed.actions.map(action=>action.type),["queueSessionMessage","localNotification"]);
  assert.equal(changed.actions[0].message.text,"After");
  assert.equal(changed.actions[1].body,"Keep");
  assert.throws(()=>validateScheduledSessionTaskPatch({message:"After",actions:task.actions},task,options),/conflicts/);
  assert.throws(()=>validateScheduledSessionTaskInput({...input,scheduleType:"condition",
    condition:{script:"touch /tmp/forbidden"}},options),/read-only/);
});

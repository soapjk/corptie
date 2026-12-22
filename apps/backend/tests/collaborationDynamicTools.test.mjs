import { authorizeCollaborationTool } from "../src/collaboration/collaborationToolAuthorization.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  callCollaborationDynamicTool,
  collaborationDynamicTools
} from "../src/collaboration/collaborationDynamicTools.mjs";

const directUserEvidence = {
  logical_session_id: "session:source",
  user_message_event_id: "user-message:message:create",
  user_message_sequence: 7,
  turn_id: "delivery:create"
};

test("dynamic collaboration tools are top-level, eagerly loaded, unique, and provider-safe", () => {
  const names = collaborationDynamicTools.map((entry) => entry.name);
  for (const removed of ["corptie_task_dispatch","corptie_task_dispatch_retry","corptie_collaboration_tasks_create_batch","corptie_children_reclaim_all"]) assert.ok(!names.includes(removed));
  assert.ok(names.includes("corptie_child_reclaim"));
  assert.ok(names.includes("corptie_child_auto_reclaim_set"));
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("corptie_agents_discover"));
  assert.ok(names.includes("corptie_collaboration_channel_open"));
  assert.ok(names.includes("corptie_collaboration_message_send"));
  assert.ok(names.includes("corptie_sessions_discover"));
  assert.ok(names.includes("corptie_collaboration_tasks_create"));
  assert.ok(names.includes("corptie_child_create"));
  assert.ok(names.includes("corptie_collaboration_tasks_share_artifact"));
  assert.equal(names.includes("corptie_collaboration_tasks_start"), false);
  assert.equal(names.includes("corptie_collaboration_tasks_cancel"), false);
  assert.ok(names.includes("corptie_child_instruct"));
  assert.equal(names.some((name) => name.includes("tasks_delete") || name.includes("tasks_update")), false);
  for (const entry of collaborationDynamicTools) {
    assert.equal(entry.type, "function");
    assert.equal(entry.deferLoading, false);
    assert.ok(entry.name.length < 64);
    assert.equal(entry.inputSchema.type, "object");
    assert.equal(entry.inputSchema.additionalProperties, false);
  }
  assert.equal(names.some((name) => name.includes("work_item")), false);
  const createWorkerSession = collaborationDynamicTools.find((entry) => entry.name === "corptie_collaboration_tasks_create");
  assert.equal(Object.hasOwn(createWorkerSession.inputSchema.properties, "parent_worker_session_id"), false);
  assert.equal(Object.hasOwn(createWorkerSession.inputSchema.properties, "source_worker_session_id"), false);
  assert.equal(createWorkerSession.inputSchema.properties.artifact_reference.required[0], "artifact_id");
  assert.equal(createWorkerSession.inputSchema.properties.file_reference.required[0], "path");
  assert.match(createWorkerSession.description, /authoritative current direct-user turn evidence/);
  assert.deepEqual(createWorkerSession.inputSchema.required, [
    "title", "agent_id", "idempotency_key", "logical_session_id","user_message_event_id","user_message_sequence","turn_id"
  ]);
});

test("dynamic Task creation maps assignment and Provider for automatic startup", async () => {
  const calls = [];
  const client = {
    sessionScope: { sessionId: "session:source" },
    post: async (path, body) => { calls.push({ path, body }); return { status: "ready" }; }
  };
  await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_create", {
    title: "Worker",
    agent_id: "agent:worker",
    provider_id: "claude-sdk",
    ...directUserEvidence,
    idempotency_key: "create:one"
  });
  assert.deepEqual(calls, [{
    path: "/internal/collaboration/worker-sessions",
    body: {
      title: "Worker",
      agentId: "agent:worker",
      providerId: "claude-sdk",
      logicalSessionId: "session:source",
      userMessageEventId: "user-message:message:create",
      userMessageSequence: 7,
      turnId: "delivery:create",
      idempotencyKey: "create:one"
    }
  }]);
});

test("batch creation maps references and routes exactly one HTTP request", async () => {
  const calls = [];
  const client = { post: async (path, body) => { calls.push({ path, body }); return { status: "completed" }; } };
  await callCollaborationDynamicTool(client, "corptie_child_create", {
    items: [{ text: "Implement", title: "Child", role_id: "agent:worker", idempotency_key: "batch:child",
      artifact_reference: { artifact_id: "artifact:plan", relation: "implementation_spec", required: true, version_policy: "fixed", version: 1 } }]
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/internal/collaboration/worker-sessions/children/create");
  assert.equal(calls[0].body.items[0].text, "Implement");
  assert.equal(calls[0].body.items[0].idempotencyKey, "batch:child");
  assert.deepEqual(calls[0].body.items[0].creation.artifactReference, { artifactId: "artifact:plan", relation: "implementation_spec", required: true, versionPolicy: "fixed", version: 1 });
  assert.equal(calls[0].body.items[0].parentWorkerSessionId, undefined);
});

test("reclamation reports the host operation phase after dispatch handoff", async () => {
  const client = { post: async (path, body) => {
    assert.equal(path, "/internal/collaboration/worker-sessions/reclaim");
    assert.deepEqual(body, { workerSessionIds: ["session:child"], requestKey: "one" });
    return { accepted: true, batchId: "batch:one", dispatches: [{
      targetWorkerSessionId: "session:child", status: "completed",
      reclamation: { operationId: "op:one", state: "running", phase: "code" }
    }] };
  } };
  const result = await callCollaborationDynamicTool(client, "corptie_child_reclaim",
    { worker_session_ids: ["session:child"], request_key: "one" });
  assert.deepEqual(result.children, [{ workerSessionId: "session:child", operationId: "op:one", state: "running", phase: "code" }]);
});

test("retired public tools cannot invoke a handler", async () => {
  for (const name of ["corptie_task_dispatch", "corptie_task_dispatch_retry",
    "corptie_children_reclaim_all", "corptie_collaboration_tasks_create_batch"]) {
    await assert.rejects(callCollaborationDynamicTool({}, name), { code: "UNSUPPORTED_COLLABORATION_TOOL" });
  }
});

test("dynamic Artifact sharing maps a read-only Task reference request", async () => {
  const calls = [];
  const client = { post: async (path, body) => { calls.push({ path, body }); return { access: "read_only" }; } };
  const result = await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_share_artifact", {
    worker_session_id: "session:target", artifact_id: "artifact:owned",
    relation: "handoff", required: true, version_policy: "fixed", version: 1
  });
  assert.deepEqual(calls, [{
    path: "/internal/collaboration/task-artifact-references",
    body: {
      workerSessionId: "session:target", artifactId: "artifact:owned",
      relation: "handoff", required: true, versionPolicy: "fixed", version: 1
    }
  }]);
  assert.equal(result.access, "read_only");
});

test("dynamic Task creation maps Artifact and file reference contracts without dropping fields", async () => {
  const calls = [];
  const client = { post: async (path, body) => { calls.push({ path, body }); return { task: { id: "session:new" } }; } };
  await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_create", {
    title: "Referenced", agent_id: "agent:worker", provider_id: "provider:test",
    ...directUserEvidence,
    idempotency_key: "create:referenced",
    artifact_reference: {
      artifact_id: "artifact:spec", relation: "implementation_spec", required: true,
      version_policy: "fixed", version: 2
    }
  });
  assert.deepEqual(calls[0], {
    path: "/internal/collaboration/worker-sessions",
    body: {
      title: "Referenced",
      agentId: "agent:worker",
      providerId: "provider:test",
      artifactReference: {
        artifactId: "artifact:spec", relation: "implementation_spec", required: true,
        versionPolicy: "fixed", version: 2
      },
      logicalSessionId: "session:source",
      userMessageEventId: "user-message:message:create",
      userMessageSequence: 7,
      turnId: "delivery:create",
      idempotencyKey: "create:referenced"
    }
  });
  calls.length = 0;
  await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_create", {
    title: "File", idempotency_key: "create:file",
    agent_id: "agent:worker",
    ...directUserEvidence,
    file_reference: { path: "/workspace/spec.md", relation: "test_plan", required: false }
  });
  assert.equal(calls[0].body.fileReference.path, "/workspace/spec.md");
  assert.equal(calls[0].body.fileReference.relation, "test_plan");
});

test("dynamic Channel open maps tool input to the authenticated collaboration HTTP contract", async () => {
  const calls = [];
  const client = {
    post: async (path, body) => {
      calls.push({ path, body });
      return { request: { requestId: "channel-request-a", status: "pending" } };
    }
  };

  const result = await callCollaborationDynamicTool(client, "corptie_collaboration_channel_open", {
    session_agent_id: "agent-b",
    target_project_id: "project-b",
    title: "Peer Session",
    body: "Add the endpoint",
    message_kind: "question",
    idempotency_key: "open-a"
  });

  assert.deepEqual(calls, [{
    path: "/internal/collaboration/channel-requests",
    body: {
      sessionAgentId: "agent-b",
      targetProjectId: "project-b",
      title: "Peer Session",
      body: "Add the endpoint",
      messageKind: "question",
      idempotencyKey: "open-a"
    }
  }]);
  assert.equal(result.coordination.delivery, "awaiting_user_confirmation");
  assert.equal(result.coordination.requiresUserAction, true);
  assert.equal(result.coordination.nextAction, "end_current_turn");
});

test("dynamic Channel open rejects an empty success response instead of reporting coordination success", async () => {
  await assert.rejects(
    callCollaborationDynamicTool({ post: async () => ({}) }, "corptie_collaboration_channel_open", {
      session_agent_id: "agent-b",
      target_project_id: "project-b",
      body: "Add the endpoint",
      idempotency_key: "open-empty"
    }),
    (error) => error.code === "CHANNEL_REQUEST_EMPTY_RESPONSE"
  );
});

test("dynamic Channel open reports an active exact Session route as sent", async () => {
  const result = await callCollaborationDynamicTool({
    post: async () => ({
      request: { status: "sent", channel: { channelId: "channel:trusted" } }
    })
  }, "corptie_collaboration_channel_open", {
    recipient_session_id: "session:target",
    body: "Use the active exact Session Channel.",
    idempotency_key: "follow-up"
  });

  assert.equal(result.request.status, "sent");
  assert.equal(result.coordination.delivery, "push");
  assert.equal(result.coordination.nextAction, "continue_current_turn");
  assert.equal(result.coordination.requiresUserAction, false);
});

test("active Channel message send allows independent work to continue", async () => {
  const result = await callCollaborationDynamicTool({
    post: async () => ({ message: { messageId: "message:sent" } })
  }, "corptie_collaboration_message_send", {
    channel_id: "channel:trusted", body: "Review this while I inspect logs.",
    idempotency_key: "send-and-continue"
  });
  assert.equal(result.coordination.nextAction, "continue_current_turn");
  assert.equal(result.coordination.requiresUserAction, false);
  assert.equal(result.coordination.waitRequired, false);
});

test("dynamic read tools use the same backend endpoints as the MCP transport", async () => {
  const calls = [];
  const client = {
    get: async (path, search) => {
      calls.push({ path, search });
      return { agents: [] };
    }
  };

  const result = await callCollaborationDynamicTool(client, "corptie_agents_discover", {
    status: "available"
  });

  assert.deepEqual(calls, [{
    path: "/internal/collaboration/agents",
    search: { status: "available" }
  }]);
  assert.deepEqual(result, { agents: [] });
});

test("Session discovery maps an explicit peer Project boundary", async () => {
  const calls = [];
  const client = {
    get: async (path, search) => {
      calls.push({ path, search });
      return { sessions: [] };
    }
  };

  await callCollaborationDynamicTool(client, "corptie_sessions_discover", {
    agent_id: "agent:marketcow",
    project_id: "work:marketcow",
    session_kind: "projectChat"
  });

  assert.deepEqual(calls, [{
    path: "/internal/collaboration/sessions",
    search: {
      agentId: "agent:marketcow",
      projectId: "work:marketcow",
      workerSessionId: undefined,
      sessionKind: "projectChat"
    }
  }]);
});

test("Channel tools forward explicit wake intent and stable history cursors", async () => {
  const calls = [];
  const client = { get: async (...args) => { calls.push(args); return { messages: [] }; },
    post: async (...args) => { calls.push(args); return { message: { messageId: "one" } }; } };
  await callCollaborationDynamicTool(client, "corptie_collaboration_channel_get", {
    channel_id: "channel:one", limit: 25, before_cursor: "123"
  });
  assert.deepEqual(calls[0], ["/internal/collaboration/channels/channel%3Aone", {
    limit: 25, beforeCursor: "123", afterCursor: undefined
  }]);
  await callCollaborationDynamicTool(client, "corptie_collaboration_message_send", {
    channel_id: "channel:one", body: "FYI", idempotency_key: "notify", delivery_intent: "notification"
  });
  assert.equal(calls[1][1].deliveryIntent, "notification");
});

test('a suppressed report without a mailbox receipt is never reported as sent', async () => {
 await assert.rejects(callCollaborationDynamicTool({post:async()=>({request:{status:'collected_by_host'}})},
   'corptie_collaboration_channel_open',{recipient_session_id:'session:parent',body:'完成',idempotency_key:'result'}),
   {code:'CHANNEL_REQUEST_EMPTY_RESPONSE'});
});


test("child management tools target logical worker IDs on worker-sessions routes", async () => {
  for (const name of ["corptie_child_instruct", "corptie_child_deliver", "corptie_child_auto_reclaim_set"]) {
    const { inputSchema } = collaborationDynamicTools.find(tool => tool.name === name);
    assert.ok(inputSchema.required.includes("worker_session_id"));
    assert.equal(Object.hasOwn(inputSchema.properties, "task_id"), false);
  }
  const calls = [];
  await callCollaborationDynamicTool({post: async (path, body) => {calls.push({path, body}); return {status:"queued"};}},
    "corptie_child_deliver", {worker_session_id:"session:worker",request_key:"deliver-once"});
  assert.deepEqual(calls, [{path:"/internal/collaboration/worker-sessions/children/deliver",
    body:{workerSessionId:"session:worker",requestKey:"deliver-once"}}]);
});

test("shadow routing forwards explicit interruption and delivery dependency", async () => {
  const client = {post: async (_,input) => input};
  const creation = await callCollaborationDynamicTool(client,"corptie_child_create",{items:[{
    title:"Next",text:"derive",idempotency_key:"next",after_delivery_of:"session:base"
  }]});
  assert.equal(creation.items[0].afterDeliveryOf,"session:base");
  const amend = await callCollaborationDynamicTool(client,"corptie_child_instruct",{
    worker_session_id:"session:base",text:"replace",idempotency_key:"change",interrupt_running:true
  });
  assert.equal(amend.interruptRunning,true);
  assert.equal(amend.workerSessionId,"session:base");
});

test("stale direct deletion calls are trapped by the user confirmation boundary, not advertised", async () => {
  assert.equal(collaborationDynamicTools.some(tool => tool.name === "corptie_collaboration_tasks_delete_child"), false);
  const calls = [];
  const result = await callCollaborationDynamicTool({ post: async (path, input) => {
    calls.push({ path, input }); return { accepted: false, requiresUserConfirmation: true };
  } }, "corptie_collaboration_tasks_delete_child", { child_worker_session_id: "session:child", idempotency_key: "old-delete", stop_running: true });
  assert.equal(result.accepted, false);
  assert.equal(result.requiresUserConfirmation, true);
  assert.equal(calls[0].path, "/internal/collaboration/worker-sessions/delete-child");
  assert.equal(calls[0].input.childWorkerSessionId, "session:child");
});

test("child Sessions can read collaboration and manage existing descendants without creating children", () => {
  for (const providerId of ["codex","claude-sdk"]) {
    const metadata={sessionId:"worker",providerId,parentWorkerSessionId:"root"};
    for (const tool of ["corptie_child_instruct","corptie_child_reclaim",
      "corptie_child_auto_reclaim_set","corptie_collaboration_tasks_create","corptie_child_create"]) {
      assert.equal(authorizeCollaborationTool({tool,metadata}),!["corptie_collaboration_tasks_create","corptie_child_create"].includes(tool));
      assert.equal(authorizeCollaborationTool({tool,metadata:{...metadata,parentWorkerSessionId:null}}),true);
    }
    assert.equal(authorizeCollaborationTool({tool:"corptie_collaboration_tasks_get",metadata}),true);
  }
});

test("a retired or rejected request is never described as pushed", async () => {
  for (const status of ["failed", "rejected"]) {
    const failure = status === "failed" ? { code: "CHANNEL_CONFIRMATION_RETIRED", message: "Not sent" } : null;
    await assert.rejects(callCollaborationDynamicTool({ post: async () => ({ request: { requestId: "old", status, failure } }) },
      "corptie_collaboration_channel_open", { recipient_session_id: "b", body: "old", idempotency_key: "old" }),
      { code: failure?.code ?? "CHANNEL_REQUEST_REJECTED" });
  }
});

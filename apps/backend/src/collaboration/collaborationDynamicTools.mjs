import {
  agentIdSchema,
  COLLABORATION_RELATION_TYPES,
  sessionIdSchema,
  projectIdSchema,
  taskFieldsSchema
} from "../domain/taskToolSchema.mjs";

const artifactRelations = [
  "implementation_spec", "security_requirement", "test_plan", "research_evidence",
  "handoff", "acceptance_evidence"
];
const artifactReferenceSchema = {
  type: "object",
  description: "Optional existing Artifact to authorize for the new TaskSession. The authenticated Session must already be able to read it, and it must belong to the same Project.",
  properties: {
    artifact_id: { type: "string", pattern: "^artifact:", description: "Existing Project Artifact identity." },
    relation: { type: "string", enum: artifactRelations },
    required: { type: "boolean" },
    version_policy: { type: "string", enum: ["fixed", "latest_approved"] },
    version: { type: "integer", minimum: 1 }
  },
  required: ["artifact_id"],
  additionalProperties: false
};
const fileReferenceSchema = {
  type: "object",
  description: "Optional readable regular file inside the authenticated Session's active Workspace to reference from the new TaskSession. The file is not copied.",
  properties: {
    path: { type: "string", minLength: 1, description: "Absolute path inside the active Session Workspace." },
    relation: { type: "string", enum: artifactRelations },
    required: { type: "boolean" }
  },
  required: ["path"],
  additionalProperties: false
};

function tool(name, description, properties = {}, required = [], constraints = {}) {
  return {
    type: "function",
    name,
    description,
    deferLoading: false,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
      ...constraints
    }
  };
}

const readTool = (...args) => ({ ...tool(...args), executionEffect: "read" });
const coordinationTool = (...args) => ({ ...tool(...args), executionEffect: "coordination" });

const instructionSchema = { type: "string", minLength: 1, maxLength: 49152 };
const requestKeySchema = { type: "string", minLength: 1, maxLength: 200 };
const conflictJobSchema = { type: "string", minLength: 1, description: "Related paused merge delegated to this child." };

export const collaborationDynamicTools = Object.freeze([
  readTool("corptie_collaboration_capabilities", "Read collaboration actions authorized for this exact authenticated Session. Each Session acts under its own identity and permissions."),
  readTool("corptie_sessions_discover", "Discover collaboration-receiving Sessions only after a direct recipient_session_name lookup returns RECIPIENT_SESSION_NOT_FOUND or RECIPIENT_SESSION_ALIAS_AMBIGUOUS. Results include Sessions across Projects. Filter by project_id, worker_session_id, agent_id or session_kind.", {
    agent_id: agentIdSchema,
    project_id: projectIdSchema,
    worker_session_id: sessionIdSchema,
    session_kind: { type: "string", enum: ["projectChat", "worker", "assistantChat", "legacy"] }
  }),
  readTool("corptie_sessions_get", "Read one visible logical Session without assuming that Sessions owned by the same Agent share context. Includes its bound Workspace and routing information.", {
    session_id: sessionIdSchema
  }, ["session_id"]),
  readTool("corptie_collaboration_tasks_list", "List TaskSessions across Projects for the authenticated Session."),
  readTool("corptie_collaboration_tasks_get", "Read one TaskSession visible to this Session.", {
    worker_session_id: sessionIdSchema
  }, ["worker_session_id"]),
  coordinationTool("corptie_child_create", "Create child TaskSessions under the bound parent and submit each first instruction. Returns a per-child admission receipt.", {
    items: { type: "array", minItems: 1, maxItems: 100, items: {
      type: "object", additionalProperties: false,
      properties: {
        title: { type: "string", minLength: 1 }, role_id: { ...agentIdSchema, description: "Optional contributor Role. Defaults to the parent TaskSession role." },
        text: instructionSchema, idempotency_key: requestKeySchema,
        priority: taskFieldsSchema.priority, provider_id: { type: "string", minLength: 1 },
        artifact_reference: artifactReferenceSchema, file_reference: fileReferenceSchema,
        conflict_job_id: conflictJobSchema,
        after_delivery_of: { ...sessionIdSchema, description: "Direct sibling TaskSession ID whose result must reach this parent before creating the child worktree. A final reply alone does not release it." },
        closeout_mode: { type: "string", enum: ["host_on_result","model_review","user_signoff"] },
        review_criteria: { type: "string", maxLength: 2000 }
      }, required: ["title","text","idempotency_key"]
    } }
  }, ["items"]),
  coordinationTool("corptie_child_instruct", "Submit one follow-up instruction for an existing child TaskSession through its scoped mailbox. Use interrupt_running only when this instruction supersedes the ongoing work. Admission does not indicate execution has finished.", {
    worker_session_id: sessionIdSchema, text: instructionSchema, idempotency_key: requestKeySchema, conflict_job_id: conflictJobSchema, interrupt_running: { type: "boolean" }
  }, ["worker_session_id","text","idempotency_key"]),
  coordinationTool("corptie_child_deliver", "Deliver a direct child or your own bound child TaskSession to its immediate parent. For self-delivery pass your own worker_session_id, then finish your turn so delivery can proceed. Queued does not mean merged. Retains the child and its worktree.", {
    worker_session_id: sessionIdSchema, request_key: requestKeySchema
  }, ["worker_session_id", "request_key"]),
  coordinationTool("corptie_child_reclaim", "Deliver outstanding results and clean up selected direct children or explicitly all direct children. Inspect per-child progress for completion.", {
    worker_session_ids: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: sessionIdSchema },
    all: { const: true }, request_key: { type: "string", minLength: 1, maxLength: 100 }
  }, ["request_key"], { oneOf: [{ required: ["worker_session_ids"] }, { required: ["all"] }] }),
  coordinationTool("corptie_child_auto_reclaim_set","Explicitly change a descendant's persistent automatic reclamation setting.",{
    worker_session_id:sessionIdSchema, enabled:{type:"boolean"}, request_key:{type:"string",minLength:1,maxLength:200}
  },["worker_session_id","enabled","request_key"]),
  tool("corptie_collaboration_tasks_create", "Create an independent TaskSession with authoritative current direct-user turn evidence.", {
    title: { type: "string", minLength: 1 },
    priority: taskFieldsSchema.priority,
    agent_id: agentIdSchema,
    provider_id: { type: "string", minLength: 1, description: "Optional explicit Provider override. Omit to use the user's TaskSession creation defaults, including configured model and reasoning. Do not infer this from the calling Session's Provider." },
    artifact_reference: artifactReferenceSchema,
    file_reference: fileReferenceSchema,
    logical_session_id: { type: "string", minLength: 1, description: "Required only for independent TaskSessions: authoritative logical Session, not a Provider Session id." },
    user_message_event_id: { type: "string", minLength: 1, description: "Required only for independent TaskSessions: authoritative direct-user message event id." },
    user_message_sequence: { type: "integer", minimum: 1, description: "Required only for independent TaskSessions: direct-user message sequence." },
    turn_id: { type: "string", minLength: 1, description: "Required only for independent TaskSessions: authoritative current delivery/turn id." },
    idempotency_key: { type: "string", minLength: 1 }
  }, ["title", "agent_id", "idempotency_key", "logical_session_id", "user_message_event_id", "user_message_sequence", "turn_id"]),
  tool("corptie_collaboration_tasks_relate", "Establish an allowed source/parent/dependency relation inside the authenticated Project; Worker relations must include its bound TaskSession.", {
    worker_session_id: sessionIdSchema,
    target_worker_session_id: sessionIdSchema,
    relationship: { type: "string", enum: [...COLLABORATION_RELATION_TYPES] }
  }, ["worker_session_id", "target_worker_session_id", "relationship"]),
  tool("corptie_collaboration_tasks_share_artifact", "Grant one same-Project, explicitly related TaskSession read-only access to an Artifact. A TaskSession may share only its own Artifacts. Recipients cannot re-share them.", {
    worker_session_id: sessionIdSchema,
    artifact_id: { type: "string", pattern: "^artifact:", description: "Artifact owned by the sharing TaskSession, or any same-Project Artifact when called by Project Chat." },
    relation: { type: "string", enum: artifactRelations },
    required: { type: "boolean" },
    version_policy: { type: "string", enum: ["fixed", "latest_approved"] },
    version: { type: "integer", minimum: 1 }
  }, ["worker_session_id", "artifact_id"]),
  readTool("corptie_agents_discover", "Discover registered peer Agents and their capabilities. Do not use this tool to resolve an @Session name for Channel messaging.", {
    status: { type: "string", enum: ["available", "unavailable"] }
  }),
  tool("corptie_agents_get", "Get one registered Agent, including its current Session binding.", {
    agent_id: { type: "string", minLength: 1 }
  }, ["agent_id"]),
  tool("corptie_services_list", "List services and identify their owning Agents.", {
    role_id: { type: "string", minLength: 1 },
    status: { type: "string", enum: ["unknown", "stopped", "starting", "running", "degraded", "failed", "inactive"] }
  }),
  tool("corptie_services_describe", "Describe a service, its owner, endpoint, version, metadata, and consumers.", {
    service_id: { type: "string", minLength: 1 }
  }, ["service_id"]),
  tool("corptie_collaboration_channel_open", "Send a first or follow-up message directly to an exact @Session name, opening or reusing its durable Channel. Pass recipient_session_name immediately without pre-discovery; the server resolves exact names and aliases (with or without @). Only if it returns structured not-found or ambiguity details should you discover Sessions and retry with recipient_session_id. Existing Sessions send directly across Projects and Providers without first-message confirmation. Revoked Channels stay blocked. A missing target may be created only through explicit user confirmation. Messages are stored directly in the recipient mailbox.", {
    recipient_session_name: { type: "string", minLength: 1, description: "Exact Session name or alias, optionally prefixed with @. Prefer this direct route before Session discovery." },
    recipient_session_id: sessionIdSchema,
    session_agent_id: { ...agentIdSchema, description: "Agent resource used only when Corptie must create the target Worker Session." },
    target_project_id: projectIdSchema,
    worker_session_id: sessionIdSchema,
    title: { type: "string", description: "Optional new TaskSession title. Omit to derive a title from body. Corptie normalizes it before confirmation." },
    body: { type: "string", minLength: 1 },
    message_kind: { type: "string", enum: ["message", "question", "update"] },
    delivery_intent: { type: "string", enum: ["action_required", "response_required", "notification", "acknowledgement"], description: "Default action_required. Use action_required/response_required for requests. Notifications and acknowledgements are saved but do not wake the recipient; no routine receipt reply is needed." },
    idempotency_key: { type: "string", minLength: 1 }
  }, ["body", "idempotency_key"]),
  tool("corptie_collaboration_channels_list", "List collaboration Channels for the authenticated Session to inspect.", {
    status: { type: "array", items: { type: "string", enum: ["active", "revoked", "legacy_unresolved"] } },
    limit: { type: "integer", minimum: 1, maximum: 500 }
  }),
  tool("corptie_collaboration_channel_get", "Get one Channel and its latest messages in chronological order; use cursors to page history. Reading does not consume queued deliveries.", {
    channel_id: { type: "string", minLength: 1 },
    before_cursor: { type: "string", pattern: "^[1-9][0-9]*$" },
    after_cursor: { type: "string", pattern: "^[1-9][0-9]*$" },
    limit: { type: "integer", minimum: 1, maximum: 500 }
  }, ["channel_id"]),
  tool("corptie_collaboration_message_send", "Send a bidirectional message over an active Channel without creating task state or acceptance workflow.", {
    channel_id: { type: "string", minLength: 1 },
    body: { type: "string", minLength: 1 },
    message_kind: { type: "string", enum: ["message", "question", "update"] },
    delivery_intent: { type: "string", enum: ["action_required", "response_required", "notification", "acknowledgement"], description: "Default action_required. Use action_required/response_required for requests. Notifications and acknowledgements are saved but do not wake the recipient; no routine receipt reply is needed." },
    in_reply_to_message_id: { type: "string", minLength: 1 },
    idempotency_key: { type: "string", minLength: 1 }
  }, ["channel_id", "body", "idempotency_key"]),
  tool("corptie_collaboration_channel_revoke", "Revoke a Channel for both Session endpoints while preserving its history.", {
    channel_id: { type: "string", minLength: 1 },
    reason: { type: "string", minLength: 1 }
  }, ["channel_id", "reason"])
]);

export async function callCollaborationDynamicTool(client, name, input = {}) {
  // Compatibility trap only: deliberately absent from discovery and catalog.
  if (name === "corptie_collaboration_tasks_delete_child") return client.post("/internal/collaboration/worker-sessions/delete-child", {
    childWorkerSessionId: input.child_worker_session_id, idempotencyKey: input.idempotency_key, inspectOnly: input.inspect_only,
    artifactDisposition: input.artifact_disposition, stopRunning: input.stop_running, cancelStartup: input.cancel_startup,
    deleteAssociatedWorkerSessions: input.delete_associated_worker_sessions, cancelIntegration: input.cancel_integration
  });
  const handlers = {
    corptie_collaboration_capabilities: () => client.get("/internal/collaboration/session-capabilities"),
    corptie_sessions_discover: () => client.get("/internal/collaboration/sessions", {
      agentId: input.agent_id, projectId: input.project_id,
      workerSessionId: input.worker_session_id, sessionKind: input.session_kind
    }),
    corptie_sessions_get: () => client.get(`/internal/collaboration/sessions/${encodeURIComponent(input.session_id)}`),
    corptie_collaboration_tasks_list: () => client.get("/internal/collaboration/worker-sessions"),
    corptie_collaboration_tasks_get: () => client.get(`/internal/collaboration/worker-sessions/${encodeURIComponent(input.worker_session_id)}`),
    corptie_child_create: () => client.post("/internal/collaboration/worker-sessions/children/create", { items: input.items.map(item => {
      const { title, priority, provider_id, artifact_reference, file_reference } = item;
      return compact({
        text: item.text, idempotencyKey: item.idempotency_key,
        creation: { ...taskCreationBody({ title, priority, provider_id, artifact_reference, file_reference }), roleId: item.role_id },
        afterDeliveryOf: item.after_delivery_of, closeoutMode: item.closeout_mode, reviewCriteria: item.review_criteria, conflictJobId: item.conflict_job_id
      });
    }) }),
    corptie_child_instruct: () => client.post("/internal/collaboration/worker-sessions/children/instruct", compact({
      workerSessionId: input.worker_session_id, text: input.text, interruptRunning: input.interrupt_running, conflictJobId: input.conflict_job_id, idempotencyKey: input.idempotency_key
    })),
    corptie_child_deliver: () => client.post("/internal/collaboration/worker-sessions/children/deliver", { workerSessionId: input.worker_session_id, requestKey: input.request_key }),
    corptie_child_reclaim: () => client.post("/internal/collaboration/worker-sessions/reclaim", compact({
      requestKey: input.request_key, workerSessionIds: input.worker_session_ids, all: input.all
    })),
    corptie_child_auto_reclaim_set: () => client.post("/internal/collaboration/worker-sessions/auto-reclaim",{workerSessionId:input.worker_session_id,enabled:input.enabled,requestKey:input.request_key}),
    corptie_collaboration_tasks_create: () => client.post("/internal/collaboration/worker-sessions", taskCreationBody(input)),
    corptie_collaboration_tasks_relate: () => client.post("/internal/collaboration/task-relations", {
      workerSessionId: input.worker_session_id,
      targetWorkerSessionId: input.target_worker_session_id,
      relationship: input.relationship
    }),
    corptie_collaboration_tasks_share_artifact: () => client.post("/internal/collaboration/task-artifact-references", compact({
      workerSessionId: input.worker_session_id,
      artifactId: input.artifact_id,
      relation: input.relation,
      required: input.required,
      versionPolicy: input.version_policy,
      version: input.version
    })),
    corptie_agents_discover: () => client.get("/internal/collaboration/agents", { status: input.status }),
    corptie_agents_get: () => client.get(`/internal/collaboration/agents/${encodeURIComponent(input.agent_id)}`),
    corptie_services_list: () => client.get("/internal/collaboration/services", {
      roleId: input.role_id,
      status: input.status
    }),
    corptie_services_describe: () => client.get(`/internal/collaboration/services/${encodeURIComponent(input.service_id)}`),
    corptie_collaboration_channel_open: () => client.post("/internal/collaboration/channel-requests", compact({
      sessionAgentId: input.session_agent_id,
      recipientSessionName: input.recipient_session_name,
      recipientSessionId: input.recipient_session_id,
      targetProjectId: input.target_project_id,
      workerSessionId: input.worker_session_id,
      title: input.title,
      body: input.body,
      messageKind: input.message_kind, deliveryIntent: input.delivery_intent,
      idempotencyKey: input.idempotency_key
    })),
    corptie_collaboration_channels_list: () => client.get("/internal/collaboration/channels", {
      status: input.status, limit: input.limit ?? 100
    }),
    corptie_collaboration_channel_get: () => client.get(
      `/internal/collaboration/channels/${encodeURIComponent(input.channel_id)}`,
      { limit: input.limit ?? 100, beforeCursor: input.before_cursor, afterCursor: input.after_cursor }
    ),
    corptie_collaboration_message_send: () => client.post(
      `/internal/collaboration/channels/${encodeURIComponent(input.channel_id)}/messages`,
      compact({ body: input.body, messageKind: input.message_kind, deliveryIntent: input.delivery_intent,
        inReplyToMessageId: input.in_reply_to_message_id, idempotencyKey: input.idempotency_key })
    ),
    corptie_collaboration_channel_revoke: () => client.post(
      `/internal/collaboration/channels/${encodeURIComponent(input.channel_id)}/revoke`,
      { reason: input.reason }
    )
  };
  const handler = handlers[name];
  if (!handler) {
    const error = new Error(`Unsupported Corptie collaboration tool: ${name}`);
    error.code = "UNSUPPORTED_COLLABORATION_TOOL";
    throw error;
  }
  const value = await handler();
  if (name === "corptie_child_reclaim") {
    return {
      batchId: value.batchId,
      accepted: value.accepted,
      children: (value.dispatches ?? []).map(item => ({
        workerSessionId: item.targetWorkerSessionId,
        ...(item.reclamation ?? { state: item.errorCode ? "failed" : "queued",
          errorCode: item.errorCode, errorMessage: item.errorMessage })
      })),
      previouslyReclaimed: value.completed ?? []
    };
  }
  if (name === "corptie_collaboration_channel_open") requireChannelRequestReceipt(value);
  const pendingConfirmation = value?.request?.status === "pending";
  const intent = value?.message?.deliveryIntent ?? value?.request?.message?.deliveryIntent ?? input.delivery_intent;
  const silent = ["notification", "acknowledgement"].includes(intent);
  return afterSendToolNames.has(name)
    ? {
        ...value,
        coordination: {
          delivery: pendingConfirmation ? "awaiting_user_confirmation" : silent ? "saved_without_wake" : "push",
          waitRequired: false,
          requiresUserAction: pendingConfirmation,
          nextAction: pendingConfirmation ? "end_current_turn" : "continue_current_turn",
          note: pendingConfirmation
            ? "Corptie will render and resolve confirmation programmatically. Do not write a confirmation message or continue this turn."
            : silent ? "Message saved without waking the recipient. Continue independent work; no receipt reply or polling is needed."
            : "Continue the current user-requested work when independent steps remain. Sending does not require ending the turn or waiting for a peer reply. Do not resend this message or poll; Corptie pushes peer messages into this Session's unified queue. End normally if the user's request is fulfilled."
        }
      }
    : value;
}

function requireChannelRequestReceipt(value) {
  if (["failed", "rejected"].includes(value?.request?.status)) {
    const error = new Error(value.request.failure?.message ?? "This Channel request did not send a message.");
    error.code = value.request.failure?.code ?? "CHANNEL_REQUEST_REJECTED";
    throw error;
  }
  if (value?.request?.status === "sent" && value.request.channel?.channelId) return value;
  if (typeof value?.request?.requestId === "string" && value.request.requestId.trim()) return value;
  const error = new Error("Corptie Channel request did not return a durable receipt.");
  error.code = "CHANNEL_REQUEST_EMPTY_RESPONSE";
  throw error;
}

const afterSendToolNames = new Set([
  "corptie_collaboration_channel_open",
  "corptie_collaboration_message_send"
]);

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function taskCreationBody(input) {
  return compact({ title: input.title,


    priority: input.priority, agentId: input.agent_id, providerId: input.provider_id,
    artifactReference: input.artifact_reference ? { artifactId: input.artifact_reference.artifact_id,
      relation: input.artifact_reference.relation, required: input.artifact_reference.required,
      versionPolicy: input.artifact_reference.version_policy, version: input.artifact_reference.version } : undefined,
    fileReference: input.file_reference ? { path: input.file_reference.path,
      relation: input.file_reference.relation, required: input.file_reference.required } : undefined,
    logicalSessionId: input.logical_session_id, userMessageEventId: input.user_message_event_id,
    userMessageSequence: input.user_message_sequence, turnId: input.turn_id, idempotencyKey: input.idempotency_key });
}

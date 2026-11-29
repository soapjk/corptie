import { ownedPausedConflictTarget } from "../application/worktreeExecutionBarrier.mjs";
import { collaborationScope, coordinationScope, assertCollaborationCreationSource, resolveCollaborationSession } from "../application/sessionCollaborationScope.mjs";
import { createHash, randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import {
  COLLABORATION_RELATION_TYPES,
  TASK_PRIORITIES
} from "../domain/taskToolSchema.mjs";
import { projectSessionStartupDomainHandlers } from "./projectSessionStartupDomain.mjs";
import { authorizeDirectUserTaskCreation } from "../application/directUserTaskCreationAuthorization.mjs";
import { validateEntityName, validateTaskInput } from "../domain/projectTaskValidation.mjs";
import { resolveTaskCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { taskHierarchyCapabilities } from "../application/taskHierarchyService.mjs";

const RELATIONS = new Set(COLLABORATION_RELATION_TYPES);
const ARTIFACT_RELATIONS = new Set([
  "implementation_spec", "security_requirement", "test_plan", "research_evidence",
  "handoff", "acceptance_evidence"
]);
const ARTIFACT_VERSION_POLICIES = new Set(["fixed", "latest_approved"]);
export const MAX_CHILD_TASK_BATCH_SIZE = 10;

export class SessionCollaborationDatabaseService {
  constructor(options = {}) {
    if(isMainThread)throw new Error("Session collaboration decisions require the central database Worker.");
    this.store = options.store;
    this.projectService = options.projectService;
    this.artifactService = options.artifactService ?? null;
    this.collaborationCore = options.collaborationCore;
    this.projectSessionStartApplicationService = {getSessionBinding: logicalId =>
      projectSessionStartupDomainHandlers.readProjectSessionStartupSessionBinding(this.store,{now:new Date().toISOString(),leaseOwner:'coordination',leaseTtlMs:30000},logicalId)};
    this.channels=options.channels;
    this.defaultProviderId = options.defaultProviderId;
    this.directUserTaskCreationTtlMs = options.directUserTaskCreationTtlMs ?? 30 * 60_000;
    // Singleflight is an optimization; durable Task/startup receipts remain authoritative.
    this.taskCreations = new Map();
    this.onRoutingEvent = options.onRoutingEvent ?? ((event, details) => {
      console.info(`[collaboration-routing] event=${event} ${JSON.stringify(details)}`);
    });
    if (!this.store || !this.projectService || !this.collaborationCore
) {
      throw new TypeError("SessionCollaborationService requires store, projectService, collaborationCore, and ProjectSessionStartApplicationService.");
    }
  }

  capabilities(metadata = {}, actorId = null, options = {}) {
    const scope = this.#scope(metadata, actorId, {
      mutation: false,
      validateContext: options.validateContext === true
    });
    const active = scope.logical?.activeBinding?.state === "active" && !scope.logical.archived && !scope.session.archived && !scope.session.deletedAt;
    const canCreate = active && (scope.session.sessionKind === "projectChat"
      || (scope.session.sessionKind === "worker" && Boolean(scope.session.taskId)));
    const requestDenial = this.#taskCreationDenial(scope);
    const parent = scope.session.taskId ? this.store.getTask(scope.session.taskId) : null;
    const childReason = requestDenial?.code ?? (!canCreate ? "COLLABORATION_CREATE_FORBIDDEN"
      : parent && (parent.archived || parent.deletion_status) ? "TASK_PARENT_UNAVAILABLE" : null);
    const managesChildren = canCreate && !childReason && scope.session.sessionKind === "worker" && parent?.lifecycle_state !== "done";
    return {
      actorAgentId: scope.agent.agentId,
      sourceSessionId: scope.logicalSessionId,
      providerSessionId: scope.session.id,
      sessionKind: scope.session.sessionKind,
      projectId: scope.session.projectId,
      taskId: scope.session.taskId,
      actions: ["sessions.discover", "sessions.get", "channels.open", "channels.list", "channels.get",
        "channels.message_send", "channels.revoke", ...(managesChildren ? ["tasks.dispatch"] : []), ...(scope.session.projectId ? ["tasks.list", "tasks.get"] : []), ...(canCreate && !requestDenial
        ? ["tasks.create", ...(!childReason ? ["tasks.create_child", "tasks.create_batch"] : []), "tasks.relate", "tasks.share_artifact"]
        : [])],
      denials: { ...(requestDenial ? { "tasks.create": requestDenial } : {}),
        ...(childReason ? { "tasks.create_child": { code: childReason } } : {}) },
      taskHierarchyCapabilities: { ...taskHierarchyCapabilities, createChild: !childReason },
      taskCreation: { independent: canCreate && !requestDenial, child: !childReason,
        parentTaskId: scope.session.sessionKind === "worker" ? scope.session.taskId : null,
        requiresExplicitUserIntent: false, independentRequiresExplicitUserIntent: false, independentRequiresDirectUserEvidence: true, requiresParentPreflight: true,
        childCountPolicy: "session_decides", childBatch: !childReason, maxChildBatchSize: MAX_CHILD_TASK_BATCH_SIZE },
      channelPolicy: {
        actor: "authenticated_session",
        firstUse: "user_confirmation",
        activeChannel: "endpoint_members_only",
        createsTaskImplicitly: false
      },
      destructiveActions: [],
      arbitraryUpdate: false
    };
  }

  discoverSessions(metadata, actorId, filters = {}) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    const visible = this.#visibleSessions(scope, filters);
    return visible
      .filter((session) => !filters.agentId || session.agentId === filters.agentId)
      .filter((session) => !filters.projectId || session.projectId === filters.projectId)
      .filter((session) => !filters.taskId || session.taskId === filters.taskId)
      .filter((session) => !filters.sessionKind || session.sessionKind === filters.sessionKind)
      .map((session) => this.#sessionDescriptor(session, scope));
  }

  getSession(metadata, actorId, sessionId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    const target = this.#resolveSession(sessionId);
    if (!target) {
      throw coded("SESSION_NOT_VISIBLE", "The target Session is outside the authenticated Project/Agent scope.");
    }
    if (!this.#isVisibleSession(scope, target, { explicitPeerLookup: true, includeArchived: true })) {
      throw coded("SESSION_NOT_VISIBLE", "The target Session is outside the authenticated Project/Agent scope.");
    }
    return this.#sessionDescriptor(target, scope);
  }

  listTasks(metadata, actorId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    if (!scope.session.projectId) return [];
    const items = this.projectService.listTasksByProject(scope.session.projectId).filter(item => this.#canReadTask(scope, item));
    const summaries = this.store.hierarchySummaries(items.map(item => item.id));
    return items.map(item => this.#presentTask(item, summaries.get(item.id), this.#canReadTask(scope, item, false)));
  }

  getTask(metadata, actorId, taskId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    const item = this.projectService.getTask(required(taskId, "task_id"));
    if (!this.#canReadTask(scope, item)) throw coded("TASK_OUTSIDE_SCOPE", "Task is outside the authenticated Session scope.");
    return this.#presentTask(item, undefined, this.#canReadTask(scope, item, false));
  }

  prepareChildTasksBatch(metadata, actorId, input = {}, { dispatchWorkers = true } = {}) {
    assertKnown(input, ["parentTaskId", "expectedParentResourceVersion", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "items"]);
    if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) {
      throw coded("INVALID_TASK_BATCH_SIZE", "Each request accepts 1-100 items, admitted in groups of ten.", 400);
    }
    const parentTaskId = required(input.parentTaskId, "parentTaskId");
    const scope = this.#scope(metadata, actorId, { mutation: true });
    this.#assertCreationSource(scope);
    this.#authorizeTaskCreation(scope, input);
    this.#assertCreationParent(scope, { ...input, parentTaskId });
    const keys = new Set();
    for (const item of input.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw coded("INVALID_TASK_BATCH_ITEM", "Every batch item must be an object.", 400);
      assertKnown(item, ["title", "priority", "agentId",
        "providerId", "artifactReference", "fileReference", "idempotencyKey"]);
      const key = required(item.idempotencyKey, "items[].idempotencyKey");
      if (keys.has(key)) throw coded("DUPLICATE_TASK_BATCH_KEY", "Each child Task must have a distinct stable idempotency key.", 400);
      keys.add(key);
    }
    if(dispatchWorkers && this.taskCoordinationService && scope.session.sessionKind==="worker") {
      const receipt=this.taskCoordinationService.acceptDispatch(metadata,{items:input.items.map(item=>({
        action:"create",text:`执行子任务：${item.title}`,
        idempotencyKey:item.idempotencyKey,
        creation:Object.fromEntries(Object.entries(item).filter(([key])=>key!=="idempotencyKey").map(([key,value])=>[key==="agentId"?"roleId":key,value]))
      }))});
      return {...receipt,parentTaskId,total:input.items.length,status:"accepted",results:receipt.dispatches};
    }
    return {items:input.items, shared:Object.fromEntries(Object.entries(input).filter(([key])=>key!=="items")), parentTaskId};
  }

  readCreationFileAuthority(metadata,actorId,input={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true});
    this.#authorizeTaskCreation(scope,input);this.#assertCreationParent(scope,input);
    return {workspacePath:scope.logical?.activeBinding?.boundCwd??scope.session.external?.cwd??null,
      bindingId:scope.logical?.activeBinding?.bindingId??null};
  }
  readTaskCreationPreflight(metadata,actorId,input={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeTaskCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),prior=this.#creationReplay(scope,input,intent);
    if(!prior)this.store.assertParentForCreate(intent.taskInput);
    return {taskInput:prior?null:intent.taskInput};
  }
  prepareTaskCreation(metadata,actorId,input={},options={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeTaskCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),prior=this.#creationReplay(scope,input,intent);
    const runtime=prior?.creation_intent_json?JSON.parse(prior.creation_intent_json).runtime
      :options.runtimeConfiguration??resolveTaskCreationDefaults({providerId:input.providerId},this.store.settings?.().newSessionDefaults??{},this.defaultProviderId);
    const taskInput={...intent.taskInput,id:prior?.id??`task:create:${createHash('sha256').update(scope.logicalSessionId).update('\0').update(required(input.idempotencyKey,'idempotencyKey')).digest('hex')}`};
    if(taskInput.parentTaskId&&!prior)this.store.assertParentForCreate(taskInput);
    this.fileEvidence=options.fileEvidence??null;
    let persisted;
    try{persisted=this.createTask(metadata,actorId,input,authorization,{...intent,runtime,taskInput});}
    finally{this.fileEvidence=null;}
    const task=this.store.getTask(persisted.task.id);
    const saved=task.creation_intent_json?JSON.parse(task.creation_intent_json):null;
    const allocated=this.store.selectOne('SELECT startup_operation_id FROM project_session_startup_operations WHERE task_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`])
      ??this.store.selectOne('SELECT execution_space_id FROM execution_spaces WHERE task_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`]);
    const command=allocated&&saved?.startupCommand?saved.startupCommand:{taskId:task.id,assigneeAgentId:task.main_agent_id,
      expectedTaskVersion:Number(task.resource_version??1),providerId:runtime.providerId,
      ...(runtime.model!=null?{model:runtime.model}:{}),...(runtime.reasoningLevel!=null?{reasoningLevel:runtime.reasoningLevel}:{}),
      title:task.title,idempotencyKey:`task-create:${input.idempotencyKey}`,sourceSessionId:scope.logicalSessionId,dispatchInitialTurn:false};
    if(saved)this.store.db.run('UPDATE tasks SET creation_intent_json=? WHERE id=?',[JSON.stringify({...saved,startupCommand:command}),task.id]);
    const session=task.current_session_id&&this.#resolveSession(task.current_session_id);
    if(session)this.#verifyCreationBinding(task,session);
    return {taskId:task.id,sourceSessionId:scope.logicalSessionId,sourceBindingId:scope.logical.activeBinding.bindingId,
      idempotentReplay:persisted.idempotentReplay,existingSessionId:session?.id??null,runtime,startupCommand:command};
  }
  completeTaskCreation(metadata,actorId,input,prepared,started=null) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeTaskCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),task=this.#creationReplay(scope,input,intent);
    if(!task||task.id!==prepared.taskId||scope.logical.activeBinding.bindingId!==prepared.sourceBindingId)throw coded('SOURCE_SESSION_CHANGED','The Task creation source binding changed.',409);
    const session=this.#resolveSession(started?.session?.id??task.current_session_id);
    const proof=this.#verifyCreationBinding(task,session);
    const wasReady=task.creation_state==='ready';this.store.setTaskCreationState(task.id,'ready');
    if(!wasReady)this.projectService.emit?.('TaskChanged',this.store.getTask(task.id),'creation-ready');
    return {...this.#startReceipt(task,session,task.execution_status??'running',prepared.idempotentReplay===true||started?.idempotentReplay===true,input.idempotencyKey),
      task:this.#presentTask(this.store.getTask(task.id)),start:started?.receipt??proof,phase:'started',startupStatus:'ready',runtime:prepared.runtime};
  }
  taskCreationRecovery(metadata,actorId,input) {
    const scope=this.#scope(metadata,actorId,{mutation:true});this.#authorizeTaskCreation(scope,input);
    const task=this.store.selectOne('SELECT * FROM tasks WHERE created_by_session_id=? AND idempotency_key=?',[scope.logicalSessionId,input.idempotencyKey]);
    if(!task)return null;
    const startup=this.store.selectOne('SELECT startup_operation_id,state,error_retryable FROM project_session_startup_operations WHERE task_id=? ORDER BY rowid DESC LIMIT 1',[task.id]);
    const sandbox=!startup&&this.store.selectOne('SELECT execution_space_id,status FROM execution_spaces WHERE task_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`]);
    return {taskId:task.id,parentTaskId:input.parentTaskId??null,startupOperationId:startup?.startup_operation_id??sandbox?.execution_space_id??null,
      phase:startup?.state??sandbox?.status??'created',retryable:startup?Boolean(startup.error_retryable):true,nextAction:'read_task_then_retry_same_request'};
  }

  // Internal metadata primitive retained for existing callers. Transport uses
  // createTaskAndSession; child persistence additionally requires prepared intent.
  createTask(metadata, actorId, input = {}, creationAuthorization = null, prepared = null) {
    assertKnown(input, ["title", "priority", "agentId",
      "parentTaskId", "expectedParentResourceVersion",
      "providerId", "artifactReference", "fileReference", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "idempotencyKey"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    this.#assertCreationParent(scope, input);
    if (input.providerId != null && (typeof input.providerId !== "string" || !input.providerId.trim())) throw coded("INVALID_PROVIDER_ID", "Provider override must be an explicit nonempty identifier.", 400);
    if (input.parentTaskId && (!prepared || !creationAuthorization)) throw coded("TASK_CREATION_WORKFLOW_REQUIRED", "Child creation must use the common Task and Session startup workflow.", 409);
    const title = validateEntityName(input.title, "title", "Task");
    const kind = scope.session.sessionKind;
    if (!scope.session.projectId || !["projectChat", "worker"].includes(kind)) {
      throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Chat or Worker Session is required to create a collaboration Task.");
    }
    const targetAgentId = optional(input.agentId);
    if (targetAgentId) this.#requireContributor(scope.session.projectId, targetAgentId);
    const idempotencyKey = required(input.idempotencyKey, "idempotency_key");
    if (input.artifactReference != null && input.fileReference != null) {
      throw coded("TASK_REFERENCE_CONFLICT", "Choose either artifactReference or fileReference, not both.", 400);
    }
    const creationReferenceFingerprint = fingerprintCreationReference(input);
    const prior = this.store.selectOne(
      "SELECT * FROM tasks WHERE created_by_session_id = ? AND idempotency_key = ?",
      [scope.logicalSessionId, idempotencyKey]
    );
    if (prior) {
      if ((prior.parent_task_id ?? null) !== (input.parentTaskId ?? null)
        || prepared && prior.creation_intent_fingerprint && prior.creation_intent_fingerprint !== prepared.fingerprint) {
        throw coded("IDEMPOTENCY_CONFLICT", "The request is bound to another Task intent.", 409);
      }
      const priorOrigin = this.store.getTaskCreationOrigin(prior.id);
      if ((!prepared || !prior.creation_intent_fingerprint) && prior.title !== title || prior.project_id !== scope.session.projectId
        || (prior.creation_reference_fingerprint ?? null) !== creationReferenceFingerprint
        || (!prepared && creationAuthorization && priorOrigin?.creationContextMessageId !== creationAuthorization.eventId)) {
        throw coded("IDEMPOTENCY_CONFLICT", "The idempotency key is already associated with different Task input.", 409);
      }
      return { task: this.#presentTask(prior), idempotentReplay: true, phase: "created" };
    }
    const artifactReference = input.artifactReference == null
      ? null
      : this.#prepareArtifactReference(scope, input.artifactReference);
    const fileReference = input.fileReference == null
      ? null
      : this.#prepareFileReference(scope, input.fileReference);
    const priority = optional(input.priority) ?? "medium";
    if (!TASK_PRIORITIES.includes(priority)) throw coded("INVALID_PRIORITY", `Unsupported Task priority: ${priority}`);
    let item;
    this.store.runInTransaction(() => {
      if (creationAuthorization && !input.parentTaskId) {
        this.#authorizeDirectUserTaskCreation(scope, input);
      }
      item = this.projectService.createTask(prepared?.taskInput ?? {
        projectId: scope.session.projectId,
        title,

        priority,
        lifecycleState: "todo",
        mainAgentId: targetAgentId
      }, {
        creationOrigin: {
          originType: "session",
          creatorSessionId: scope.logicalSessionId,
          creationContextTaskId: scope.session.taskId,
          creationContextMessageId: creationAuthorization?.eventId,
          operationId: idempotencyKey
        },
        creationPending: Boolean(prepared)
      });
      this.store.db.run(
        `UPDATE tasks SET created_by_session_id=?, idempotency_key=?,
         creation_reference_fingerprint=?, creation_intent_json=?, creation_intent_fingerprint=?, resource_version=1 WHERE id=?`,
        [scope.logicalSessionId, idempotencyKey, creationReferenceFingerprint,
          prepared ? JSON.stringify({ version: 1, request: prepared.request, runtime: prepared.runtime }) : null,
          prepared?.fingerprint ?? null, item.id]
      );
      if (artifactReference) this.artifactService.createPreparedTaskReference(artifactReference, item.id);
      if (fileReference) this.store.createTaskFileReference({
        referenceId: `task_file_reference:${randomUUID()}`,
        projectId: scope.session.projectId,
        taskId: item.id,
        ...fileReference,
        actorId: scope.logicalSessionId,
        sessionId: scope.logicalSessionId,
        authorizedAt: new Date().toISOString()
      });
    });
    this.store.scheduleSave();
    return { task: this.#presentTask(this.store.getTask(item.id)), idempotentReplay: false, phase: "created" };
  }

  #assertCreationParent(scope, input) {
    if (input.parentTaskId == null) {
      if (input.expectedParentResourceVersion != null) throw coded("INVALID_TASK_PARENT", "A parent version requires an explicit parent Task.", 400);
      return;
    }
    const id = required(input.parentTaskId, "parentTaskId");
    // Deprecated transport input: accepted for old clients, never a creation fence.
    if (input.expectedParentResourceVersion != null && (!Number.isSafeInteger(input.expectedParentResourceVersion) || input.expectedParentResourceVersion < 1)) throw coded("INVALID_TASK_PARENT", "Legacy parent version must be a positive integer.", 400);
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Session is required.", 403);
    if (scope.session.sessionKind === "worker" && id !== scope.session.taskId) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Worker can create children only under its own bound Task.", 403);
    const parent = this.store.getTask(id);
    if (!parent || parent.project_id !== scope.session.projectId) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Parent is outside the current Project.", 403);
    if (parent.archived || parent.deletion_status || parent.lifecycle_state === "done") throw coded("TASK_PARENT_UNAVAILABLE", "Parent Task is unavailable.", 409);
  }

  #creationIntent(scope, input, authorization) {
    assertKnown(input, ["title", "priority", "agentId", "providerId",
      "parentTaskId", "expectedParentResourceVersion", "artifactReference", "fileReference", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "idempotencyKey"]);
    this.#assertCreationSource(scope);
    this.#assertCreationParent(scope, input);
    if (input.providerId != null && (typeof input.providerId !== "string" || !input.providerId.trim())) throw coded("INVALID_PROVIDER_ID", "Provider override must be an explicit nonempty identifier.", 400);
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Session is required.", 403);
    const agentId = required(input.agentId, "agentId");
    this.#requireContributor(scope.session.projectId, agentId);
    const taskInput = validateTaskInput({ projectId: scope.session.projectId, title: validateEntityName(input.title, "title", "Task"),

      priority: input.priority ?? "medium", mainAgentId: agentId, parentTaskId: input.parentTaskId ?? null });
    if (input.artifactReference != null && input.fileReference != null) throw coded("TASK_REFERENCE_CONFLICT", "Choose one creation reference.", 400);
    const request = { ...taskInput, providerId: optional(input.providerId),
      referenceFingerprint: fingerprintCreationReference(input), eventId: authorization.eventId };
    // Authorization is revalidated on every attempt. A renewed direct-user
    // grant may resume the same operation after expiry without changing the
    // immutable creation origin or treating its event id as Task definition.
    const { eventId, ...definition } = request;
    return { taskInput, request, fingerprint: createHash("sha256").update(JSON.stringify(definition)).digest("hex") };
  }

  #assertCreationSource(scope) {
    return assertCollaborationCreationSource(this.store, scope);
  }

  #creationReplay(scope, input, intent) {
    const prior = this.store.selectOne("SELECT * FROM tasks WHERE created_by_session_id=? AND idempotency_key=?", [scope.logicalSessionId, required(input.idempotencyKey, "idempotency_key")]);
    if (!prior) return null;
    if (prior.creation_intent_fingerprint) {
      if (prior.creation_intent_fingerprint !== intent.fingerprint) throw coded("IDEMPOTENCY_CONFLICT", "Task creation intent changed.", 409);
      if (prior.main_agent_id !== intent.taskInput.mainAgentId) throw coded("IDEMPOTENCY_CONFLICT", "The existing Task was reassigned; read its current state instead of replaying creation.", 409);
    } else {
      // Historical root requests predate intent storage. Never reinterpret one
      // as a child or silently accept changed persisted definition fields.
      if (intent.taskInput.parentTaskId || prior.parent_task_id || prior.project_id !== scope.session.projectId
        || prior.title !== intent.taskInput.title
        || prior.priority !== intent.taskInput.priority || prior.main_agent_id !== intent.taskInput.mainAgentId
        || (prior.creation_reference_fingerprint ?? null) !== intent.request.referenceFingerprint) throw coded("IDEMPOTENCY_CONFLICT", "Legacy creation intent cannot be changed.", 409);
    }
    if (prior.archived || prior.deletion_status) throw coded("TASK_PARENT_UNAVAILABLE", "Created Task is no longer available.", 409);
    return prior;
  }

  #verifyCreationBinding(task, session) {
    if (!session) throw coded("START_SESSION_UNRESOLVED", "The companion Session is unavailable.", 409);
    const logical = this.store.getLogicalSessionByLegacySessionId(session.id);
    if (!session || session.taskId !== task.id || session.projectId !== task.project_id || session.agentId !== task.main_agent_id || session.archived || logical?.archived
      || logical?.activeBinding?.state !== "active" || task.current_session_id !== session.id) throw coded("START_SESSION_UNRESOLVED", "The companion Session no longer has the expected active binding.", 409);
    if (typeof this.projectSessionStartApplicationService.getSessionBinding !== "function") {
      throw coded("START_REFERENCE_INVALID", "Verified startup proof is unavailable.", 409);
    }
    const proof = this.projectSessionStartApplicationService.getSessionBinding(logical.logicalSessionId);
    if (proof?.status !== "ready" || proof.task?.id !== task.id || proof.session?.id !== session.id) throw coded("START_REFERENCE_INVALID", "Startup receipt does not match this Task and Session.", 409);
    return proof;
  }

  #authorizeDirectUserTaskCreation(scope, input) {
    return authorizeDirectUserTaskCreation({
      store: this.store,
      providerSessionId: scope.session.id,
      expectedLogicalSessionId: scope.logicalSessionId,
      logicalSessionId: input.logicalSessionId,
      userMessageEventId: input.userMessageEventId,
      userMessageSequence: input.userMessageSequence,
      turnId: input.turnId,
      ttlMs: this.directUserTaskCreationTtlMs
    });
  }

  #authorizeTaskCreation(scope, input) {
    if(input.parentTaskId == null) return this.#authorizeDirectUserTaskCreation(scope,input);
    // Child decomposition is an authenticated Session capability, not a
    // per-message user grant. Keep the existing ownership/startup boundaries,
    // and never manufacture user-message provenance for autonomous creation.
    this.#assertCreationSource(scope);
    this.#assertCreationParent(scope,input);
    if(input.logicalSessionId != null && input.logicalSessionId!==scope.logicalSessionId) {
      throw coded("LOGICAL_SESSION_MISMATCH","The supplied logical Session does not match the authenticated Session.",403);
    }
    return {logicalSessionId:scope.logicalSessionId,eventId:null};
  }

  #prepareArtifactReference(scope, input) {
    if (!this.artifactService) {
      throw coded("ARTIFACT_CAPABILITY_UNAVAILABLE", "Artifact references are unavailable for Task creation.", 503);
    }
    assertKnown(input, ["artifactId", "relation", "required", "versionPolicy", "version"]);
    return this.artifactService.prepareTaskCreationReference({
      actorId: scope.session.agentId,
      sessionId: scope.session.id,
      projectId: scope.session.projectId,
      taskId: scope.session.taskId
    }, required(input.artifactId, "artifact_reference.artifact_id"), input);
  }

  #prepareFileReference(scope,input) {
    assertKnown(input,['path','relation','required']);
    const proof=this.fileEvidence,workspacePath=scope.logical?.activeBinding?.boundCwd??scope.session.external?.cwd??null;
    if(!proof||proof.workspacePath!==workspacePath||proof.bindingId!==scope.logical?.activeBinding?.bindingId||proof.requestedPath!==input.path)throw coded('FILE_REFERENCE_AUTHORIZATION_CHANGED','File authorization or source binding changed.',409);
    if(!isAbsolute(proof.canonicalPath)||!isAbsolute(proof.workspaceRoot))throw coded('INVALID_FILE_REFERENCE','Canonical file paths are required.',400);
    const pathFromWorkspace=relative(proof.workspaceRoot,proof.canonicalPath);
    if(pathFromWorkspace==='..'||pathFromWorkspace.startsWith(`..${sep}`)||isAbsolute(pathFromWorkspace))throw coded('FILE_REFERENCE_FORBIDDEN','Referenced file must remain in the authorized Workspace.',403);
    const relation=artifactRelation(input.relation??'implementation_spec');
    if(input.required!=null&&typeof input.required!=='boolean')throw coded('INVALID_FILE_REFERENCE','file_reference.required must be a boolean.',400);
    return {canonicalPath:proof.canonicalPath,workspaceRoot:proof.workspaceRoot,displayName:basename(proof.canonicalPath),relation,required:input.required===true,byteLength:proof.byteLength,modifiedAt:proof.modifiedAt};
  }

  coordinationScope(metadata) {
    return coordinationScope(this.store, metadata);
  }

  assertDirectChild(scope, child) {
    if (!child || child.parent_task_id !== scope.parent.id || child.project_id !== scope.parent.project_id) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Only direct children of this Session's Task are allowed.", 403);
  }

  prepareCoordinationDispatch(scope, item, { replay = false, partialBatch = false } = {}) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw coded("INVALID_DISPATCH", "Invalid dispatch.", 400);
    assertKnown(item, ["action", "taskId", "text", "idempotencyKey", "creation", "conflictJobId","closeoutMode","reviewCriteria"]);
    const request = { action: item.action, taskId: item.taskId ?? null, text: required(item.text, "text"),
      idempotencyKey: required(item.idempotencyKey, "idempotencyKey"), creation: null };
    if (item.conflictJobId != null) {
      request.conflictJobId = required(item.conflictJobId, "conflictJobId");
      if (!replay && !ownedPausedConflictTarget(this.store, scope.parent.id, this.store.getWorktreeIntegrationJob(request.conflictJobId))) {
        throw coded("CONFLICT_TARGET_UNAVAILABLE", "此任务当前没有这条等待处理的合并冲突。", 409);
      }
    }
    if (item.closeoutMode!=null || item.reviewCriteria!=null) {
      if((request.action==="send" && !replay) || request.action==="request_reclamation" || !["host_on_result","model_review","user_signoff"].includes(item.closeoutMode))
        throw coded("INVALID_CLOSEOUT_MODE","收尾策略只能在创建子任务时指定。要修改自动回收，请使用专门的设置操作。",400);
      if(item.closeoutMode==="model_review") {
        if(typeof item.reviewCriteria!=="string" || !item.reviewCriteria.trim() || item.reviewCriteria.length>2000)
          throw coded("REVIEW_CRITERIA_REQUIRED","请说明需要模型评审的具体标准。",400);
        request.reviewCriteria=item.reviewCriteria.trim();
      } else if(item.reviewCriteria!=null) throw coded("INVALID_CLOSEOUT_MODE","评审标准需要对应的模型评审策略。",400);
      request.closeoutMode=item.closeoutMode;
    }
    if (Buffer.byteLength(request.text) > 48 * 1024 || request.idempotencyKey.length > 200) throw coded("DISPATCH_TOO_LARGE", "Dispatch exceeds its input budget.", 400);
    let targetUnavailable = false;
    if (request.action === "request_reclamation") {
      const child = this.store.selectOne("SELECT project_id,parent_task_id FROM tasks WHERE id=?", [required(request.taskId,"taskId")]);
      if (!child || child.parent_task_id !== scope.parent.id || child.project_id !== scope.parent.project_id) throw coded("TASK_PARENT_OUTSIDE_SCOPE","Only direct children can be reclaimed.",403);
      if (item.creation || item.conflictJobId) throw coded("INVALID_DISPATCH","Reclamation accepts only an existing child.",400);
    } else if (request.action === "send") {
      required(request.taskId, "taskId");
      if (!replay) {
        const target=this.store.selectOne("SELECT parent_task_id,project_id FROM tasks WHERE id=?",[request.taskId]);
        try { this.assertDirectChild(scope,target); }
        catch (error) {
          if (!partialBatch || error.code!=="TASK_PARENT_OUTSIDE_SCOPE") throw error;
          targetUnavailable=true;
        }
      }
      if (item.creation != null) throw coded("INVALID_DISPATCH", "send cannot create a Task.", 400);
    } else if (request.action === "create") {
      if (request.taskId !== null) throw coded("INVALID_DISPATCH", "create cannot target an existing Task.", 400);
      const creation = item.creation ?? {};
      assertKnown(creation, ["title", "priority", "roleId", "providerId", "artifactReference", "fileReference"]);
      required(creation.roleId, "roleId");
      if (!replay) this.#requireContributor(scope.session.projectId, creation.roleId);
      const normalized = validateTaskInput({ title: creation.title, projectId: scope.parent.project_id, mainAgentId: creation.roleId,
           priority: creation.priority ?? "medium" });
      if (!replay && creation.artifactReference != null) this.#prepareArtifactReference(scope, creation.artifactReference);
      if (!replay && creation.fileReference != null) this.#prepareFileReference(scope, creation.fileReference);
      if (creation.artifactReference && creation.fileReference) throw coded("TASK_REFERENCE_CONFLICT", "Choose one reference.", 400);
      request.creation = { title: normalized.title,
         priority: normalized.priority, roleId: creation.roleId,
        ...(creation.providerId ? { providerId: creation.providerId } : {}),
        ...(creation.artifactReference ? { artifactReference: creation.artifactReference } : {}),
        ...(creation.fileReference ? { fileReference: creation.fileReference } : {}) };
    } else throw coded("INVALID_DISPATCH", "action must be create or send.", 400);
    return { request, targetUnavailable, runtime: resolveTaskCreationDefaults({ providerId: request.creation?.providerId }, this.store.settings?.().newSessionDefaults ?? {}, this.defaultProviderId) };
  }

  prepareChildDiscard(metadata,actorId,input={}) {
    assertKnown(input,['childTaskId','idempotencyKey','artifactDisposition','stopRunning','cancelStartup','deleteAssociatedTasks','cancelIntegration','inspectOnly']);
    const scope=this.coordinationScope(metadata,actorId),child=this.store.getTask(required(input.childTaskId,'childTaskId'));
    if(!child||child.parent_task_id!==scope.parent.id||child.project_id!==scope.parent.project_id)throw coded('TASK_PARENT_OUTSIDE_SCOPE','只能请求删除当前会话的直接子任务。',403);
    return {taskId:child.id,actor:{type:'parent_session',id:scope.logicalSessionId},input:{...input,deleteWorktree:true,
      ...(input.inspectOnly?{}:{idempotencyKey:`parent:${scope.logicalSessionId}:${required(input.idempotencyKey,'idempotencyKey')}`})}};
  }

  #presentTask(item, hierarchy = undefined, referencesAvailable = true) {
    const { creation_intent_json, creation_intent_fingerprint, ...fields } = item;
    return {
      ...fields,
      parentTaskId: item.parent_task_id ?? null,
      resourceVersion: item.resource_version,
      coordinationEnabled: item.coordination_enabled === 1,
      coordinationDispatches: this.taskCoordinationService?.listForParent(item.id) ?? [],
      hierarchy: hierarchy ?? this.store.hierarchySummaries([item.id]).get(item.id),
      creationOrigin: this.store.getTaskCreationOrigin(item.id),
      referencesAvailable,
      references: {
        artifacts: referencesAvailable ? this.store.listArtifactReferences({ taskId: item.id }) : [],
        files: referencesAvailable ? this.store.listTaskFileReferences(item.id) : []
      }
    };
  }

  relateTasks(metadata, actorId, input = {}) {
    assertKnown(input, ["taskId", "targetTaskId", "relationship"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    const item = this.getTask(metadata, actorId, input.taskId);
    const target = this.getTask(metadata, actorId, input.targetTaskId);
    const relationship = required(input.relationship, "relationship");
    if (!RELATIONS.has(relationship)) throw coded("INVALID_RELATION", `Unsupported Task relation: ${relationship}`);
    if (scope.session.sessionKind === "worker" && ![item.id, target.id].includes(scope.session.taskId)) {
      throw coded("WORKER_RELATION_REQUIRED", "Worker Session relationships must include its bound Task.");
    }
    return this.#relate(item.id, target.id, relationship);
  }

  shareArtifact(metadata, actorId, input = {}) {
    assertKnown(input, ["taskId", "artifactId", "relation", "required", "versionPolicy", "version"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) {
      throw coded("ARTIFACT_SHARE_FORBIDDEN", "A bound Project Chat or Worker Session is required to share an Artifact.", 403);
    }
    const target = this.projectService.getTask(required(input.taskId, "task_id"));
    if (!this.#canReadTask(scope, target)) {
      throw coded("TASK_OUTSIDE_SCOPE", "The target Task is outside the authenticated Session scope.", 403);
    }
    if (scope.session.sessionKind === "worker" && target.id === scope.session.taskId) {
      throw coded("ARTIFACT_SHARE_TARGET_REQUIRED", "Choose another explicitly related Task as the read-only Artifact recipient.", 400);
    }
    const prepared = this.#prepareArtifactReference(scope, {
      artifactId: input.artifactId,
      relation: input.relation,
      required: input.required,
      versionPolicy: input.versionPolicy,
      version: input.version
    });
    const artifact = this.store.getArtifact(prepared.artifactId);
    if (scope.session.sessionKind === "worker" && artifact?.boundTaskId !== scope.session.taskId) {
      throw coded(
        "ARTIFACT_RESHARE_FORBIDDEN",
        "Worker Sessions may share only Artifacts owned by their current Task; received read-only Artifacts cannot be re-shared.",
        403
      );
    }
    let reference;
    let idempotentReplay = false;
    this.store.runInTransaction(() => {
      reference = this.store.listArtifactReferences({ artifactId: prepared.artifactId, taskId: target.id })
        .find((candidate) => candidate.relation === prepared.relation
          && candidate.required === prepared.required
          && candidate.versionPolicy === prepared.versionPolicy
          && candidate.pinnedVersion === prepared.pinnedVersion
          && candidate.pinnedHash === prepared.pinnedHash) ?? null;
      if (reference) {
        idempotentReplay = true;
        return;
      }
      reference = this.artifactService.createPreparedTaskReference(prepared, target.id);
    });
    this.store.scheduleSave();
    return {
      access: "read_only",
      reference,
      task: this.#presentTask(this.store.getTask(target.id)),
      idempotentReplay
    };
  }

  prepareTaskStart(metadata,actorId,input={}) {
    assertStartKnown(input);const scope=this.#scope(metadata,actorId,{mutation:true});
    if(input.sourceSessionId!==scope.logicalSessionId)throw coded('SOURCE_SESSION_ACTOR_MISMATCH','Project Session command source does not match the authenticated Session.',403);
    return {taskId:required(input.taskId,'task_id'),assigneeAgentId:input.assigneeAgentId,expectedTaskVersion:Number(input.expectedTaskVersion),
      providerId:required(input.providerId,'provider_id'),title:optional(input.title),idempotencyKey:input.idempotencyKey,sourceSessionId:input.sourceSessionId};
  }
  completeTaskStart(metadata,actorId,input,started) {
    this.prepareTaskStart(metadata,actorId,input);
    const task=this.store.getTask(input.taskId),session=this.#resolveSession(started?.session?.id??task?.current_session_id);
    this.#verifyCreationBinding(task,session);
    return this.#startReceipt(task,session,'running',false,input.idempotencyKey);
  }

  #scope(metadata, actorId, options = {}) {
    if (metadata?.coordinationDispatchId) {
      const scope = this.coordinationScope(metadata);
      const row = this.taskCoordinationService?.get(metadata.coordinationDispatchId);
      if (!row || row.parent_task_id !== scope.parent.id ||
          this.taskCoordinationService.reportOwner(row) !== scope.logicalSessionId) {
        throw coded("TASK_PARENT_OUTSIDE_SCOPE", "The dispatch belongs to another parent Session.", 403);
      }
      return scope;
    }
    return collaborationScope(this.store, this.collaborationCore, metadata, actorId, options);
  }

  #taskCreationDenial(scope) {
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: "Task creation requires an Project Chat or Worker Session bound to an Project."
      };
    }
    if (scope.session.sessionKind === "projectChat") return null;
    if (!scope.session.taskId) {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: "Task creation requires the Worker Session to be bound to a current parent Task."
      };
    }
    const task = this.store.getTask(scope.session.taskId);
    if (!task || task.project_id !== scope.session.projectId) {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: `The Worker Session parent Task ${scope.session.taskId} is missing or outside its bound Project.`
      };
    }
    if (task.lifecycle_state === "done") {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: `The Worker Session parent Task ${scope.session.taskId} is terminal and cannot initiate a new collaboration request.`
      };
    }
    return null;
  }

  #visibleSessions(scope, filters = {}) {
    if (scope.session.projectId) {
      const own = this.store.listSessionsByProject(scope.session.projectId)
        .filter((session) => this.#isVisibleSession(scope, session));
      if (!filters.agentId && !filters.projectId) return own;
      const peerCandidates = filters.projectId
        ? this.store.listSessionsByProject(filters.projectId)
        : this.store.listSessionsByAgent(filters.agentId);
      const peer = peerCandidates
        .filter((session) => session.projectId !== scope.session.projectId)
        .filter((session) => !filters.agentId || session.agentId === filters.agentId)
        .filter((session) => !filters.projectId || session.projectId === filters.projectId)
        .filter((session) => this.#isVisibleSession(scope, session, { explicitPeerLookup: true }));
      return uniqueSessions([...own, ...peer]);
    }
    return this.store.listSessionsByAgent(scope.agent.agentId);
  }

  #isVisibleSession(scope, session, options = {}) {
    const agentId = session.agentId ?? this.collaborationCore.getAgentForSession(session.id)?.agentId;
    if (!agentId) return false;
    if (scope.session.projectId && session.projectId === scope.session.projectId) {
      const project = this.projectService.getProject(scope.session.projectId);
      return agentId === scope.agent.agentId || (project.contributorAgentIds ?? []).includes(agentId);
    }
    if (!scope.session.projectId && !options.explicitPeerLookup) return agentId === scope.agent.agentId;
    if (options.explicitPeerLookup && session.sessionKind === "assistantChat") {
      const logical = this.store.getLogicalSessionByLegacySessionId(session.id);
      return (!session.archived || options.includeArchived) && Boolean(logical);
    }
    if (!options.explicitPeerLookup
      || !session.projectId
      || (session.archived && !options.includeArchived)) return false;
    const project = this.store.getProject(session.projectId);
    if (!project) return false;
    const assignedTask = session.taskId ? this.store.getTask(session.taskId) : null;
    const agentAuthorized = (project.contributorAgentIds ?? []).includes(agentId)
      || assignedTask?.main_agent_id === agentId;
    if (!agentAuthorized) return false;
    const logical = this.store.getLogicalSession(session.logicalSessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(session.id);
    return Boolean(logical);
  }

  #sessionDescriptor(session, scope) {
    const logical = this.store.getLogicalSession(session.logicalSessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(session.id);
    const binding = logical?.activeBinding ?? null;
    const agentId = session.agentId ?? this.collaborationCore.getAgentForSession(session.id)?.agentId ?? null;
    const sameProject = Boolean(scope.session.projectId && session.projectId === scope.session.projectId);
    // Exact cross-scope lookup exposes a route, never another Session's
    // Provider or Workspace details, including callers without a Project.
    const peerProject = session.id !== scope.session.id && !sameProject;
    const eligibility = collaborationSessionEligibility(this.store, session);
    return {
      sessionId: logical?.logicalSessionId ?? session.logicalSessionId ?? session.id,
      providerSessionId: peerProject ? null : session.id,
      agentId,
      sessionKind: session.sessionKind,
      projectId: session.projectId,
      taskId: session.taskId,
      lifecycle: session.archived ? "archived" : session.status,
      routeStatus: binding?.state ?? (logical ? "unresolved" : "legacy_unresolved"),
      active: eligibility.active,
      routingRejectionReasons: eligibility.reasons,
      superseded: binding?.state === "superseded",
      routingVersion: peerProject ? null : logical?.routingVersion ?? null,
      bindingId: peerProject ? null : binding?.bindingId ?? null,
      providerId: peerProject ? null : binding?.providerId ?? session.external?.provider ?? null,
      visibilityScope: peerProject ? "peer_project" : "current_scope",
      workspace: peerProject ? { repositoryId: null, worktreeId: null, path: null } : {
        repositoryId: logical?.repositoryId ?? null,
        worktreeId: logical?.activeWorkspaceId ?? null,
        path: binding?.boundCwd ?? session.external?.cwd ?? null
      },
      collaborationCapabilities: sameProject || (!scope.session.projectId && agentId === scope.agent.agentId)
        ? ["receive_message", "deliver_artifact"]
        : peerProject ? ["receive_message"] : []
    };
  }

  prepareChannelRequestTarget(channelRequest) {
    channelRequest=this.channels.getRequest(channelRequest?.requestId);
    if (!channelRequest?.requestId || channelRequest.status !== "pending") {
      throw coded("CHANNEL_REQUEST_REQUIRED", "A pending Channel request is required before preparing its target Session.");
    }
    if (channelRequest.requestedRecipientSessionId) {
      const session = this.#resolveSession(channelRequest.requestedRecipientSessionId);
      if (!session) throw coded("SESSION_NOT_FOUND", "The selected mailbox does not exist.", 404);
      return {
        recipientSessionId: channelRequest.requestedRecipientSessionId,
        taskId: session.taskId,
        created: false
      };
    }

    const request = channelRequest.request ?? {};
    const targetProjectId = required(request.targetProjectId, "target_project_id");
    const agent = this.#requireContributor(targetProjectId, required(request.sessionAgentId, "session_agent_id"));
    const project = this.projectService.getProject(targetProjectId);
    const taskId = request.taskId ?? `task:channel:${channelRequest.requestId}`;
    let task = this.store.getTask(taskId);
    if (!task) {
      task = this.projectService.createTask({
        id: taskId,
        projectId: targetProjectId,
        title: request.title,

        priority: "medium",
        lifecycleState: "todo",
        mainAgentId: agent.agentId
      }, {
        creationOrigin: {
          originType: "session",
          creatorSessionId: channelRequest.requestingSessionId,
          creationContextTaskId: request.sourceContext?.taskId ?? null,
          operationId: `channel-request:${channelRequest.requestId}`
        }, creationPending: true
      });
    }
    if (task.project_id !== targetProjectId || task.main_agent_id !== agent.agentId) {
      throw coded("CHANNEL_TARGET_RESOURCE_MISMATCH", "The prepared Task does not match the target Project and Agent resource.", 409);
    }
    let session = task.current_session_id ? this.#resolveSession(task.current_session_id) : null;
    let eligibility = session ? collaborationSessionEligibility(this.store, session) : null;
    if (!eligibility?.active) {
      return {startupCommand:{
        taskId: task.id,
        assigneeAgentId: agent.agentId,
        expectedTaskVersion: Number(task.resource_version ?? 1),
        providerId: this.store.settings?.().newSessionDefaults?.taskCreation?.providerId ?? this.defaultProviderId,
        title: task.title,
        idempotencyKey: `channel-request:${channelRequest.requestId}:start`,
        sourceSessionId: channelRequest.requestingSessionId
      }};
    }
    if (!eligibility?.active) {
      throw coded("CREATED_SESSION_NOT_ACTIVE", `The target Worker Session was not created successfully: ${eligibility?.reasons.join(", ") || "unresolved"}.`, 503);
    }
    this.store.setTaskCreationState(task.id, "ready");
    return {
      recipientSessionId: eligibility.logicalSessionId,
      taskId: task.id,
      created: true
    };
  }

  #resolveSession(sessionId) {
    return resolveCollaborationSession(this.store, sessionId);
  }

  #canReadTask(scope, item, includeHierarchy = true) {
    if (!scope.session.projectId || item.project_id !== scope.session.projectId) return false;
    if (scope.session.sessionKind === "projectChat") return true;
    if (scope.session.sessionKind !== "worker") return false;
    if (item.id === scope.session.taskId) return true;
    const bound = this.store.getTask(scope.session.taskId);
    if (includeHierarchy && (item.parent_task_id === bound?.id || bound?.parent_task_id === item.id)) return true;
    if (item.created_by_session_id === scope.logicalSessionId) return true;
    return this.store.listTaskDependencies(item.id).some((edge) => edge.target_task_id === scope.session.taskId)
      || this.store.listTaskDependents(item.id).some((edge) => edge.task_id === scope.session.taskId);
  }

  #requireContributor(projectId, agentId) {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw coded("AGENT_NOT_FOUND", `Agent not found: ${agentId}`);
    const project = this.projectService.getProject(projectId);
    if (!(project.contributorAgentIds ?? []).includes(agentId)) {
      throw coded("AGENT_OUTSIDE_PROJECT", "Target Agent must be attached to the authenticated Project.");
    }
    return agent;
  }

  #requireWorkspace(projectId, workspaceId) {
    const project = this.projectService.getProject(projectId);
    if (this.store.getGitRepositoryForWorkspace(project.workspaceId)?.id !== workspaceId) {
      throw coded("WORKSPACE_OUTSIDE_PROJECT", "Workspace must be a registered repository: ID attached to the authenticated Project.");
    }
  }

  #relate(taskId, targetTaskId, relationship) {
    if (relationship === "blocks") return this.projectService.addDependency(targetTaskId, taskId, relationship);
    return this.projectService.addDependency(taskId, targetTaskId, relationship);
  }

  #startReceipt(item, session, executionStatus, idempotentReplay, idempotencyKey = null) {
    const logical = session ? this.store.getLogicalSession(session.logicalSessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(session.id) : null;
    const agent = item.main_agent_id ? this.store.getAgent(item.main_agent_id) : null;
    return {
      phase: executionStatus === "running" ? "started" : "created",
      task: item,
      session: session ? this.#sessionDescriptor(session, {
        session: { projectId: item.project_id }, agent: agent ?? { agentId: session.agentId }
      }) : null,
      agent: agent ? { agentId: agent.agentId, name: agent.name } : null,
      providerBinding: logical?.activeBinding ?? null,
      logicalWorktree: logical ? { repositoryId: logical.repositoryId, worktreeId: logical.activeWorkspaceId } : null,
      executionStatus,
      resourceVersion: String(item.resource_version ?? 1),
      idempotencyKey,
      idempotentReplay
    };
  }
}


export function collaborationSessionEligibility(store, sessionOrId) {
  const logical = typeof sessionOrId === "string"
    ? (store.getLogicalSession(sessionOrId) ?? store.getLogicalSessionByLegacySessionId(sessionOrId))
    : (store.getLogicalSession(sessionOrId?.logicalSessionId) ?? store.getLogicalSessionByLegacySessionId(sessionOrId?.id));
  const session = typeof sessionOrId === "string"
    ? (logical?.legacySessionId ? store.getSession(logical.legacySessionId) : store.getSession(sessionOrId))
    : sessionOrId;
  const reasons = [];
  if (!session) reasons.push("session_missing");
  if (!logical) reasons.push("logical_route_missing");
  if (session?.archived || logical?.archived) reasons.push("session_archived");
  if (!logical?.activeBinding) reasons.push("active_binding_missing");
  else if (logical.activeBinding.state !== "active") reasons.push(`binding_${logical.activeBinding.state}`);
  const interrupted = ["cancelled", "canceled"].includes(session?.status);
  if (session?.status === "failed") reasons.push("session_failed");
  if (!interrupted && (
    session?.capabilities?.canSend === false
    || session?.rawStatus?.capabilities?.canSend === false
  )) {
    reasons.push("send_capability_unavailable");
  }
  return {
    active: reasons.length === 0,
    reasons,
    session,
    logical,
    logicalSessionId: logical?.logicalSessionId ?? session?.logicalSessionId ?? null,
    providerSessionId: logical?.legacySessionId ?? session?.id ?? null
  };
}

function uniqueSessions(sessions) {
  return [...new Map(sessions.map((session) => [session.id, session])).values()];
}

function required(value, field) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw coded("INVALID_INPUT", `${field} is required.`);
  return result;
}
function optional(value) { const result = typeof value === "string" ? value.trim() : ""; return result || null; }
function artifactRelation(value) {
  const relation = required(value, "reference.relation");
  if (!ARTIFACT_RELATIONS.has(relation)) {
    throw coded("INVALID_REFERENCE_RELATION", `Unsupported Task reference relation: ${relation}.`);
  }
  return relation;
}
function fingerprintCreationReference(input) {
  if (input.artifactReference == null && input.fileReference == null) return null;
  let normalized;
  if (input.artifactReference != null) {
    const value = input.artifactReference;
    assertKnown(value, ["artifactId", "relation", "required", "versionPolicy", "version"]);
    const artifactId = required(value.artifactId, "artifact_reference.artifact_id");
    const relation = artifactRelation(value.relation ?? "implementation_spec");
    const versionPolicy = value.versionPolicy ?? "fixed";
    if (!ARTIFACT_VERSION_POLICIES.has(versionPolicy)) {
      throw coded("ARTIFACT_VERSION_POLICY_INVALID", `Unsupported Artifact version policy: ${versionPolicy}.`);
    }
    if (value.required != null && typeof value.required !== "boolean") {
      throw coded("ARTIFACT_INVALID_INPUT", "artifact_reference.required must be a boolean.");
    }
    if (value.version != null && (!Number.isSafeInteger(value.version) || value.version < 1)) {
      throw coded("ARTIFACT_INVALID_INPUT", "artifact_reference.version must be a positive integer.");
    }
    normalized = {
      type: "artifact", artifactId, relation, required: value.required === true,
      versionPolicy, version: value.version ?? null
    };
  } else {
    const value = input.fileReference;
    assertKnown(value, ["path", "relation", "required"]);
    const path = required(value.path, "file_reference.path");
    if (!isAbsolute(path)) throw coded("INVALID_FILE_REFERENCE", "Task file references require an absolute path.");
    if (value.required != null && typeof value.required !== "boolean") {
      throw coded("INVALID_FILE_REFERENCE", "file_reference.required must be a boolean.");
    }
    normalized = {
      type: "file", requestedPath: resolve(path),
      relation: artifactRelation(value.relation ?? "implementation_spec"),
      required: value.required === true
    };
  }
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}
function assertKnown(input, fields) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw coded("INVALID_INPUT", "Tool input must be an object.");
  const allowed = new Set(fields);
  const unknown = Object.keys(input).find((field) => !allowed.has(field));
  if (unknown) throw coded("UNKNOWN_FIELD", `Unknown collaboration Task field: ${unknown}.`);
}
function assertStartKnown(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw coded("UNKNOWN_START_FIELD", "Project Session start input must be an object.");
  }
  const allowed = new Set([
    "taskId", "assigneeAgentId", "providerId", "title", "expectedTaskVersion",
    "idempotencyKey", "sourceSessionId"
  ]);
  const unknown = Object.keys(input).filter((field) => !allowed.has(field));
  if (unknown.length > 0) {
    throw coded("UNKNOWN_START_FIELD", `Unknown Project Session start field: ${unknown.sort().join(", ")}.`);
  }
}
function coded(code, message, statusCode = 400) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }

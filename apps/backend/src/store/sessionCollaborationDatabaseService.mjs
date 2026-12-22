import { ordinaryWorker, workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import { requireAccess } from "../domain/sessionAuthorization.mjs";
import { assertChildManagementAllowed, childManagementDenial } from "../collaboration/collaborationToolAuthorization.mjs";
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
import { validateEntityName, validateWorkerSessionInput } from "../domain/projectTaskValidation.mjs";
import { resolveTaskCreationDefaults, taskCreationScene } from "../utils/newSessionDefaults.mjs";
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
    if (!this.store || !this.projectService || !this.collaborationCore) {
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
      || (scope.session.sessionKind === "worker" && Boolean(scope.session.workerSessionId)));
    const requestDenial = this.#taskCreationDenial(scope);
    const parent = scope.session.workerSessionId ? this.store.getWorkerSession(scope.session.workerSessionId) : null;
    const childReason = requestDenial?.code ?? (!canCreate ? "COLLABORATION_CREATE_FORBIDDEN"
      : parent && (parent.archived || parent.deletion_status) ? "TASK_PARENT_UNAVAILABLE" : null);
    const managesChildren = canCreate && (!childReason || childReason === "CHILD_TASK_MANAGEMENT_FORBIDDEN") && scope.session.sessionKind === "worker" && parent?.lifecycle_state !== "done";
    return {
      actorAgentId: scope.agent?.agentId ?? null,
      sourceSessionId: scope.logicalSessionId,
      providerSessionId: scope.session.id,
      sessionKind: scope.session.sessionKind,
      projectId: scope.session.projectId,
      workerSessionId: scope.session.workerSessionId,
      actions: ["sessions.discover", "sessions.get", "channels.open", "channels.list", "channels.get",
        "channels.message_send", "channels.revoke", ...(managesChildren ? ["tasks.instruct_child", "tasks.deliver_child", "tasks.reclaim_child"] : []), "tasks.list", "tasks.get", ...(canCreate && !requestDenial
        ? ["tasks.create", ...(!childReason ? ["tasks.create_child"] : [])]
        : []), ...(canCreate ? ["tasks.relate", "tasks.share_artifact"] : [])],
      denials: { ...(requestDenial ? { "tasks.create": requestDenial } : {}),
        ...(childReason ? { "tasks.create_child": { code: childReason } } : {}) },
      taskHierarchyCapabilities: { ...taskHierarchyCapabilities, createChild: !childReason },
      taskCreation: { independent: canCreate && !requestDenial, child: !childReason,
        parentWorkerSessionId: scope.session.sessionKind === "worker" ? scope.session.workerSessionId : null,
        requiresExplicitUserIntent: false, independentRequiresExplicitUserIntent: false, independentRequiresDirectUserEvidence: true, requiresParentPreflight: true,
        childCountPolicy: "session_decides", childBatch: !childReason, maxChildBatchSize: 100 },
      channelPolicy: {
        actor: "authenticated_session",
        firstUse: "direct_session",
        activeChannel: "endpoint_members_only",
        createsTaskImplicitly: false
      },
      destructiveActions: [],
      arbitraryUpdate: false
    };
  }

  discoverSessions(metadata, actorId, filters = {}) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    requireAccess(scope,"read");
    const visible = filters.projectId ? this.store.listSessionsByProject(filters.projectId) : this.store.listSessions();
    return visible
      .filter((session) => !filters.agentId || session.agentId === filters.agentId)
      .filter((session) => !filters.projectId || session.projectId === filters.projectId)
      .filter((session) => !filters.workerSessionId || session.workerSessionId === filters.workerSessionId)
      .filter((session) => !filters.sessionKind || session.sessionKind === filters.sessionKind)
      .map((session) => this.#sessionDescriptor(session, scope));
  }

  getSession(metadata, actorId, sessionId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    const target = this.#resolveSession(sessionId);
    if (!target) {
      throw coded("SESSION_NOT_FOUND", "The target Session does not exist.",404);
    }
    requireAccess(scope,"read");
    return this.#sessionDescriptor(target, scope);
  }

  listWorkerSessions(metadata, actorId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    requireAccess(scope,"read");
    const items = this.store.listWorkerSessions();
    const summaries = this.store.hierarchySummaries(items.map(item => item.id));
    return items.map(item => this.#presentWorkerSession(item, summaries.get(item.id), true));
  }

  getWorkerSession(metadata, actorId, workerSessionId) {
    const scope = this.#scope(metadata, actorId, { mutation: false });
    const item = this.projectService.getWorkerSession(required(workerSessionId, "worker_session_id"));
    requireAccess(scope,"read");
    return this.#presentWorkerSession(item, undefined, true);
  }

  prepareChildWorkerSessionsBatch(metadata, actorId, input = {}, { dispatchWorkers = true } = {}) {
    assertKnown(input, ["parentWorkerSessionId", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "items"]);
    if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) {
      throw coded("INVALID_TASK_BATCH_SIZE", "Each request accepts 1-100 items, admitted in groups of ten.", 400);
    }
    const parentWorkerSessionId = required(input.parentWorkerSessionId, "parentWorkerSessionId");
    const scope = this.#scope(metadata, actorId, { mutation: true });
    this.#assertCreationSource(scope);
    this.#authorizeWorkerSessionCreation(scope, input);
    this.#assertCreationParent(scope, { ...input, parentWorkerSessionId });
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
      return {...receipt,parentWorkerSessionId,total:input.items.length,status:"accepted",results:receipt.dispatches};
    }
    return {items:input.items, shared:Object.fromEntries(Object.entries(input).filter(([key])=>key!=="items")), parentWorkerSessionId};
  }

  readCreationFileAuthority(metadata,actorId,input={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true});
    this.#authorizeWorkerSessionCreation(scope,input);this.#assertCreationParent(scope,input);
    return {workspacePath:scope.logical?.activeBinding?.boundCwd??scope.session.external?.cwd??null,
      bindingId:scope.logical?.activeBinding?.bindingId??null};
  }
  readWorkerSessionCreationPreflight(metadata,actorId,input={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeWorkerSessionCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),prior=this.#creationReplay(scope,input,intent);
    if(!prior)this.store.assertParentForCreate(intent.taskInput);
    return {taskInput:prior?null:intent.taskInput};
  }
  prepareWorkerSessionCreation(metadata,actorId,input={},options={}) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeWorkerSessionCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),prior=this.#creationReplay(scope,input,intent);
    const persistedRuntime=prior?.creation_intent_json && JSON.parse(prior.creation_intent_json).runtime;
    const runtime=persistedRuntime??options.runtimeConfiguration??resolveTaskCreationDefaults({providerId:input.providerId},
        this.store.settings?.().newSessionDefaults??{},this.defaultProviderId,taskCreationScene(intent.taskInput));
    const taskInput={...intent.taskInput,id:prior?.id??`session:${randomUUID()}`};
    if(taskInput.parentWorkerSessionId&&!prior)this.store.assertParentForCreate(taskInput);
    this.fileEvidence=options.fileEvidence??null;
    let persisted;
    try{persisted=this.createWorkerSession(metadata,actorId,input,authorization,{...intent,runtime,taskInput});}
    finally{this.fileEvidence=null;}
    const task=this.store.getWorkerSession(persisted.task.id);
    const saved=task.creation_intent_json?JSON.parse(task.creation_intent_json):null;
    const allocated=this.store.selectOne('SELECT reserved_session_id FROM project_session_startup_operations WHERE worker_session_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`])
      ??this.store.selectOne('SELECT reserved_session_id FROM execution_spaces WHERE worker_session_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`]);
    const command=allocated&&saved?.startupCommand?saved.startupCommand:{workerSessionId:task.id,assigneeAgentId:task.role_id,
      providerId:runtime.providerId,
      ...(runtime.model!=null?{model:runtime.model}:{}),...(runtime.reasoningLevel!=null?{reasoningLevel:runtime.reasoningLevel}:{}),
      ...(runtime.serviceTier!=null?{serviceTier:runtime.serviceTier}:{}),
      title:task.title,idempotencyKey:`task-create:${input.idempotencyKey}`,sourceSessionId:scope.logicalSessionId,dispatchInitialTurn:false};
    if(saved)this.store.db.run(`UPDATE logical_sessions AS t SET creation_intent_json=? WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[JSON.stringify({...saved,startupCommand:command}),task.id]);
    const projection=task.legacy_session_id&&this.#resolveSession(task.legacy_session_id);
    // A replay can see the placeholder before its first Provider binding. Only
    // the allocation for this request may resume it. Completion still checks the ready receipt.
    const reserved=projection?.awaitingStartupBinding && !task.active_thread_id && !projection.deletedAt && !projection.archived
      && projection.sessionKind==="worker" && projection.id===task.legacy_session_id && allocated?.reserved_session_id===projection.id
      && projection.workerSessionId===task.id && projection.projectId===task.project_id && projection.agentId===task.role_id;
    const session=reserved ? null : projection;
    if(session)this.#verifyCreationBinding(task,session);
    return {workerSessionId:task.id,sourceSessionId:scope.logicalSessionId,sourceBindingId:scope.logical.activeBinding.bindingId,
      idempotentReplay:persisted.idempotentReplay,existingSessionId:session?.id??null,runtime,startupCommand:command};
  }
  completeWorkerSessionCreation(metadata,actorId,input,prepared,started=null) {
    const scope=this.#scope(metadata,actorId,{mutation:true}),authorization=this.#authorizeWorkerSessionCreation(scope,input);
    const intent=this.#creationIntent(scope,input,authorization),task=this.#creationReplay(scope,input,intent);
    if(!task||task.id!==prepared.workerSessionId||scope.logical.activeBinding.bindingId!==prepared.sourceBindingId)throw coded('SOURCE_SESSION_CHANGED','The Task creation source binding changed.',409);
    const session=this.#resolveSession(started?.session?.id??task.legacy_session_id);
    const proof=this.#verifyCreationBinding(task,session);
    this.#attachCreationReference(scope,task);
    const wasReady=task.creation_state==='ready';this.store.setWorkerSessionCreationState(task.id,'ready');
    if(!wasReady)this.projectService.emit?.('WorkerSessionChanged',this.store.getWorkerSession(task.id),'creation-ready');
    return {...this.#startReceipt(task,session,task.execution_status??'running',prepared.idempotentReplay===true||started?.idempotentReplay===true,input.idempotencyKey),
      task:this.#presentWorkerSession(this.store.getWorkerSession(task.id)),start:started?.receipt??proof,phase:'started',startupStatus:'ready',runtime:prepared.runtime};
  }
  workerSessionCreationRecovery(metadata,actorId,input) {
    const scope=this.#scope(metadata,actorId,{mutation:true});this.#authorizeWorkerSessionCreation(scope,input);
    const task=this.#createdByKey(scope.logicalSessionId,input.idempotencyKey);
    if(!task)return null;
    const startup=this.store.selectOne('SELECT startup_operation_id,state,error_retryable FROM project_session_startup_operations WHERE worker_session_id=? ORDER BY rowid DESC LIMIT 1',[task.id]);
    const sandbox=!startup&&this.store.selectOne('SELECT execution_space_id,status FROM execution_spaces WHERE worker_session_id=? AND idempotency_key=?',[task.id,`task-create:${input.idempotencyKey}`]);
    return {workerSessionId:task.id,parentWorkerSessionId:input.parentWorkerSessionId??null,startupOperationId:startup?.startup_operation_id??sandbox?.execution_space_id??null,
      phase:startup?.state??sandbox?.status??'created',retryable:startup?Boolean(startup.error_retryable):true,nextAction:'read_task_then_retry_same_request'};
  }

  // Internal metadata primitive retained for existing callers. Transport uses
  // createWorkerSessionAndSession; child persistence additionally requires prepared intent.
  createWorkerSession(metadata, actorId, input = {}, creationAuthorization = null, prepared = null) {
    assertKnown(input, ["title", "priority", "agentId",
      "parentWorkerSessionId",
      "providerId", "artifactReference", "fileReference", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "idempotencyKey"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    this.#assertCreationParent(scope, input);
    if (input.providerId != null && (typeof input.providerId !== "string" || !input.providerId.trim())) throw coded("INVALID_PROVIDER_ID", "Provider override must be an explicit nonempty identifier.", 400);
    if (input.parentWorkerSessionId && (!prepared || !creationAuthorization)) throw coded("TASK_CREATION_WORKFLOW_REQUIRED", "Child creation must use the common TaskSession startup workflow.", 409);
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
    const prior = this.#createdByKey(scope.logicalSessionId,idempotencyKey);
    if (prior) {
      if ((prior.parent_logical_session_id ?? null) !== (input.parentWorkerSessionId ?? null)
        || prepared && prior.creation_intent_fingerprint && prior.creation_intent_fingerprint !== prepared.fingerprint) {
        throw coded("IDEMPOTENCY_CONFLICT", "The request is bound to another Task intent.", 409);
      }
      const priorOrigin = this.store.getWorkerSessionCreationOrigin(prior.id);
      if ((!prepared || !prior.creation_intent_fingerprint) && prior.title !== title || prior.project_id !== scope.session.projectId
        || (prior.creation_reference_fingerprint ?? null) !== creationReferenceFingerprint
        || (!prepared && creationAuthorization && priorOrigin?.creationContextMessageId !== creationAuthorization.eventId)) {
        throw coded("IDEMPOTENCY_CONFLICT", "The idempotency key is already associated with different Task input.", 409);
      }
      return { task: this.#presentWorkerSession(prior), idempotentReplay: true, phase: "created" };
    }
    const artifactReference = input.artifactReference == null
      ? null
      : this.#prepareArtifactReference(scope, input.artifactReference);
    const fileReference = input.fileReference == null
      ? null
      : this.#prepareFileReference(scope, input.fileReference);
    // A reservation has no public Session yet. Keep only the pinned inputs
    // until startup proves the exact projection that may receive the grant.
    const pendingReference = artifactReference && {
      artifactId: artifactReference.artifactId, relation: artifactReference.relation, required: artifactReference.required,
      versionPolicy: artifactReference.versionPolicy, version: artifactReference.pinnedVersion, hash: artifactReference.pinnedHash
    };
    const priority = optional(input.priority) ?? "medium";
    if (!TASK_PRIORITIES.includes(priority)) throw coded("INVALID_PRIORITY", `Unsupported Task priority: ${priority}`);
    let item;
    this.store.runInTransaction(() => {
      if (creationAuthorization && !input.parentWorkerSessionId) {
        this.#authorizeDirectUserWorkerSessionCreation(scope, input);
      }
      item = this.projectService.createWorkerSession(prepared?.taskInput ?? {
        projectId: scope.session.projectId,
        title,

        priority,
        lifecycleState: "todo",
        mainAgentId: targetAgentId
      }, {
        creationOrigin: {
          originType: "session",
          creatorSessionId: scope.logicalSessionId,
          creationContextWorkerSessionId: scope.session.workerSessionId,
          creationContextMessageId: creationAuthorization?.eventId,
          operationId: idempotencyKey
        },
        creationPending: Boolean(prepared)
      });
      this.store.db.run(
        `UPDATE logical_sessions AS t SET created_by_session_id=?, idempotency_key=?,
         creation_reference_fingerprint=?, creation_intent_json=?, creation_intent_fingerprint=?
         WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,
        [scope.logicalSessionId, idempotencyKey, creationReferenceFingerprint,
          prepared || pendingReference ? JSON.stringify({ version: 1, request: prepared?.request, runtime: prepared?.runtime,
            ...(pendingReference && { pendingReference }) }) : null,
          prepared?.fingerprint ?? null, item.id]
      );
      if (fileReference) this.store.createWorkerSessionFileReference({
        referenceId: `task_file_reference:${randomUUID()}`,
        projectId: scope.session.projectId,
        workerSessionId: item.id,
        ...fileReference,
        actorId: scope.logicalSessionId,
        sessionId: scope.logicalSessionId,
        authorizedAt: new Date().toISOString()
      });
    });
    this.store.scheduleSave();
    return { task: this.#presentWorkerSession(this.store.getWorkerSession(item.id)), idempotentReplay: false, phase: "created" };
  }

  #assertCreationParent(scope, input) {
    if (input.parentWorkerSessionId == null) {
      return;
    }
    const id = required(input.parentWorkerSessionId, "parentWorkerSessionId");
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Session is required.", 403);
    if (scope.session.sessionKind === "worker" && id !== scope.session.workerSessionId) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Worker can create children only under its own bound Task.", 403);
    const parent = this.store.getWorkerSession(id);
    if (!parent || parent.project_id !== scope.session.projectId) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Parent is outside the current Project.", 403);
    assertChildManagementAllowed(parent);
    if (parent.archived || parent.deletion_status || parent.lifecycle_state === "done") throw coded("TASK_PARENT_UNAVAILABLE", "Parent Task is unavailable.", 409);
  }

  #creationIntent(scope, input, authorization) {
    assertKnown(input, ["title", "priority", "agentId", "providerId",
      "parentWorkerSessionId", "artifactReference", "fileReference", "logicalSessionId",
      "userMessageEventId", "userMessageSequence", "turnId", "idempotencyKey"]);
    this.#assertCreationSource(scope);
    this.#assertCreationParent(scope, input);
    if (input.providerId != null && (typeof input.providerId !== "string" || !input.providerId.trim())) throw coded("INVALID_PROVIDER_ID", "Provider override must be an explicit nonempty identifier.", 400);
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Session is required.", 403);
    const agentId = required(input.agentId, "agentId");
    this.#requireContributor(scope.session.projectId, agentId);
    const taskInput = validateWorkerSessionInput({ projectId: scope.session.projectId, title: validateEntityName(input.title, "title", "Task"),

      priority: input.priority ?? "medium", mainAgentId: agentId, parentWorkerSessionId: input.parentWorkerSessionId ?? null });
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

  #createdByKey(sourceId, key) {
    return this.store.selectOne(`SELECT t.*,t.logical_session_id AS id FROM logical_sessions t
      WHERE t.created_by_session_id=? AND t.idempotency_key=? AND ${ordinaryWorker()}`, [sourceId, key]);
  }

  #creationReplay(scope, input, intent) {
    const prior = this.#createdByKey(scope.logicalSessionId, required(input.idempotencyKey, "idempotency_key"));
    if (!prior) return null;
    if (prior.project_id !== scope.session.projectId || (prior.parent_logical_session_id ?? null) !== (input.parentWorkerSessionId ?? null))
      throw coded("IDEMPOTENCY_CONFLICT", "The worker Session belongs to a different parent or Project.", 409);
    if (prior.creation_intent_fingerprint) {
      if (prior.creation_intent_fingerprint !== intent.fingerprint) throw coded("IDEMPOTENCY_CONFLICT", "Task creation intent changed.", 409);
      if (prior.role_id !== intent.taskInput.mainAgentId) throw coded("IDEMPOTENCY_CONFLICT", "The existing Task was reassigned; read its current state instead of replaying creation.", 409);
    } else {
      // Historical root requests predate intent storage. Never reinterpret one
      // as a child or silently accept changed persisted definition fields.
      if (intent.taskInput.parentWorkerSessionId || prior.parent_logical_session_id || prior.project_id !== scope.session.projectId
        || prior.title !== intent.taskInput.title
        || prior.priority !== intent.taskInput.priority || prior.role_id !== intent.taskInput.mainAgentId
        || (prior.creation_reference_fingerprint ?? null) !== intent.request.referenceFingerprint) throw coded("IDEMPOTENCY_CONFLICT", "Legacy creation intent cannot be changed.", 409);
    }
    if (prior.archived || prior.deletion_status) throw coded("TASK_PARENT_UNAVAILABLE", "Created Task is no longer available.", 409);
    return prior;
  }

  #verifyCreationBinding(task, session) {
    if (!task || !session || session.deletedAt || session.sessionKind !== "worker") throw coded("START_SESSION_UNRESOLVED", "The companion Session is unavailable.", 409);
    const logical = this.store.getLogicalSessionByLegacySessionId(session.id);
    if (logical?.logicalSessionId !== task.id || session.workerSessionId !== task.id || session.projectId !== task.project_id || session.agentId !== task.role_id || session.archived || logical?.archived
      || logical?.activeBinding?.state !== "active" || task.legacy_session_id !== session.id) throw coded("START_SESSION_UNRESOLVED", "The companion Session no longer has the expected active binding.", 409);
    if (typeof this.projectSessionStartApplicationService.getSessionBinding !== "function") {
      throw coded("START_REFERENCE_INVALID", "Verified startup proof is unavailable.", 409);
    }
    const proof = this.projectSessionStartApplicationService.getSessionBinding(logical.logicalSessionId);
    if (proof?.status !== "ready" || proof.task?.id !== task.id || proof.session?.id !== session.id) throw coded("START_REFERENCE_INVALID", "Startup receipt does not match this TaskSession and its runtime projection.", 409);
    return proof;
  }

  #authorizeDirectUserWorkerSessionCreation(scope, input) {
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

  #authorizeWorkerSessionCreation(scope, input) {
    if (scope.session.workerSessionId) assertChildManagementAllowed(this.store.getWorkerSession(scope.session.workerSessionId));
    if(input.parentWorkerSessionId == null) return this.#authorizeDirectUserWorkerSessionCreation(scope,input);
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

  #attachCreationReference(scope, task) {
    if (!task.creation_intent_json) return;
    const { pendingReference, ...intent } = JSON.parse(task.creation_intent_json);
    if (!pendingReference) return;
    if (task.created_by_session_id !== scope.logicalSessionId || !task.legacy_session_id)
      throw coded("ARTIFACT_REFERENCE_CHANGED", "The authorizing Session or recipient changed.", 409);
    const { hash, ...input } = pendingReference;
    const prepared = this.#prepareArtifactReference(scope, input);
    if (prepared.pinnedHash !== hash || prepared.pinnedVersion !== input.version)
      throw coded("ARTIFACT_REFERENCE_CHANGED", "The selected Artifact version changed.", 409);
    this.artifactService.createPreparedWorkerSessionReference(prepared, task.id);
    this.store.db.run(`UPDATE logical_sessions AS t SET creation_intent_json=?
      WHERE t.logical_session_id=? AND ${ordinaryWorker()}`, [JSON.stringify(intent), task.id]);
    this.store.scheduleSave();
  }

  #prepareArtifactReference(scope, input) {
    if (!this.artifactService) {
      throw coded("ARTIFACT_CAPABILITY_UNAVAILABLE", "Artifact references are unavailable for Task creation.", 503);
    }
    assertKnown(input, ["artifactId", "relation", "required", "versionPolicy", "version"]);
    return this.artifactService.prepareWorkerSessionCreationReference({
      actorId: scope.session.agentId,
      sessionId: scope.session.id,
      projectId: scope.session.projectId,
      workerSessionId: scope.session.workerSessionId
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
    if (!child || child.parent_logical_session_id !== scope.parent.id || child.project_id !== scope.parent.project_id) throw coded("TASK_PARENT_OUTSIDE_SCOPE", "Only direct children of this Session's Task are allowed.", 403);
  }

  prepareCoordinationDispatch(scope, item, { replay = false, partialBatch = false } = {}) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw coded("INVALID_DISPATCH", "Invalid dispatch.", 400);
    assertKnown(item, ["action", "workerSessionId", "text", "idempotencyKey", "creation", "conflictJobId","closeoutMode","reviewCriteria","afterDeliveryOf"]);
    const request = { action: item.action, workerSessionId: item.workerSessionId ?? null, text: required(item.text, "text"),
      idempotencyKey: required(item.idempotencyKey, "idempotencyKey"), creation: null };
    if (item.conflictJobId != null) {
      request.conflictJobId = required(item.conflictJobId, "conflictJobId");
      if (!replay && !ownedPausedConflictTarget(this.store, scope.parent.id, this.store.getWorktreeIntegrationJob(request.conflictJobId))) {
        throw coded("CONFLICT_TARGET_UNAVAILABLE", "此任务当前没有这条等待处理的合并冲突。", 409);
      }
    }
    if (item.afterDeliveryOf != null) {
      if (request.action !== "create") throw coded("INVALID_DISPATCH", "只有新建子任务可以等待前置交付。", 400);
      request.afterDeliveryOf = required(item.afterDeliveryOf, "afterDeliveryOf");
      if (!replay) this.assertDirectChild(scope, this.store.getWorkerSession(request.afterDeliveryOf));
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
      const child = workerIncludingDeleted(this.store,required(request.workerSessionId,"workerSessionId"));
      requireAccess(scope,"manage_descendant",child,this.store);
      if (item.creation || item.conflictJobId) throw coded("INVALID_DISPATCH","Reclamation accepts only an existing child.",400);
    } else if (request.action === "send") {
      required(request.workerSessionId, "workerSessionId");
      if (!replay) {
        const target=workerIncludingDeleted(this.store,request.workerSessionId);
        try { requireAccess(scope,"manage_descendant",target,this.store); }
        catch (error) {
          if (!partialBatch || error.code!=="TASK_PARENT_OUTSIDE_SCOPE") throw error;
          targetUnavailable=true;
        }
      }
      if (item.creation != null) throw coded("INVALID_DISPATCH", "send cannot create a Task.", 400);
    } else if (request.action === "create") {
      requireAccess(scope,"create_child");
      if (request.workerSessionId !== null) throw coded("INVALID_DISPATCH", "create cannot target an existing Task.", 400);
      const creation = item.creation ?? {};
      assertKnown(creation, ["title", "priority", "roleId", "providerId", "artifactReference", "fileReference"]);
      const roleId = required(creation.roleId ?? scope.parent.role_id, "roleId");
      if (!replay) this.#requireContributor(scope.session.projectId, roleId);
      const normalized = validateWorkerSessionInput({ title: creation.title, projectId: scope.parent.project_id, mainAgentId: roleId,
           priority: creation.priority ?? "medium" });
      if (!replay && creation.artifactReference != null) this.#prepareArtifactReference(scope, creation.artifactReference);
      if (!replay && creation.fileReference != null) this.#prepareFileReference(scope, creation.fileReference);
      if (creation.artifactReference && creation.fileReference) throw coded("TASK_REFERENCE_CONFLICT", "Choose one reference.", 400);
      request.creation = { title: normalized.title,
         priority: normalized.priority, roleId,
        ...(creation.providerId ? { providerId: creation.providerId } : {}),
        ...(creation.artifactReference ? { artifactReference: creation.artifactReference } : {}),
        ...(creation.fileReference ? { fileReference: creation.fileReference } : {}) };
    } else throw coded("INVALID_DISPATCH", "action must be create or send.", 400);
    return { request, targetUnavailable, runtime: resolveTaskCreationDefaults({ providerId: request.creation?.providerId },
      this.store.settings?.().newSessionDefaults ?? {}, this.defaultProviderId, "childTask") };
  }

  prepareChildDiscard(metadata,actorId,input={}) {
    assertKnown(input,['childWorkerSessionId','idempotencyKey','artifactDisposition','stopRunning','cancelStartup','deleteAssociatedWorkerSessions','cancelIntegration','inspectOnly']);
    const scope=this.coordinationScope(metadata,actorId),child=this.store.getWorkerSession(required(input.childWorkerSessionId,'childWorkerSessionId'));
    requireAccess(scope,"manage_descendant",child,this.store);
    return {workerSessionId:child.id,actor:{type:'parent_session',id:scope.logicalSessionId},input:{...input,deleteWorktree:true,
      ...(input.inspectOnly?{}:{idempotencyKey:`parent:${scope.logicalSessionId}:${required(input.idempotencyKey,'idempotencyKey')}`})}};
  }

  #presentWorkerSession(item, hierarchy = undefined, referencesAvailable = true) {
    const { creation_intent_json, creation_intent_fingerprint, ...fields } = item;
    return {
      ...fields,
      parentWorkerSessionId: item.parent_logical_session_id ?? null,
      ownershipRevision: item.ownership_revision,
      coordinationEnabled: item.coordination_enabled === 1,
      coordinationDispatches: this.taskCoordinationService?.listForParent(item.id) ?? [],
      hierarchy: hierarchy ?? this.store.hierarchySummaries([item.id]).get(item.id),
      creationOrigin: this.store.getWorkerSessionCreationOrigin(item.id),
      referencesAvailable,
      references: {
        artifacts: referencesAvailable && item.legacy_session_id ? this.store.listArtifactReferences({ sessionId: item.legacy_session_id }) : [],
        files: referencesAvailable ? this.store.listWorkerSessionFileReferences(item.id) : []
      }
    };
  }

  relateWorkerSessions(metadata, actorId, input = {}) {
    assertKnown(input, ["workerSessionId", "targetWorkerSessionId", "relationship"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    const item = this.getWorkerSession(metadata, actorId, input.workerSessionId);
    const target = this.getWorkerSession(metadata, actorId, input.targetWorkerSessionId);
    requireAccess(scope, "relate_tasks", [item, target]);
    const relationship = required(input.relationship, "relationship");
    if (!RELATIONS.has(relationship)) throw coded("INVALID_RELATION", `Unsupported Task relation: ${relationship}`);
    return this.#relate(item.id, target.id, relationship);
  }

  shareArtifact(metadata, actorId, input = {}) {
    assertKnown(input, ["workerSessionId", "artifactId", "relation", "required", "versionPolicy", "version"]);
    const scope = this.#scope(metadata, actorId, { mutation: true });
    if (!scope.session.projectId || !["projectChat", "worker"].includes(scope.session.sessionKind)) {
      throw coded("ARTIFACT_SHARE_FORBIDDEN", "A bound Project Chat or Worker Session is required to share an Artifact.", 403);
    }
    const target = this.projectService.getWorkerSession(required(input.workerSessionId, "worker_session_id"));
    requireAccess(scope, "share_artifact", target, this.store);
    if (scope.session.sessionKind === "worker" && target.id === scope.session.workerSessionId) {
      throw coded("ARTIFACT_SHARE_TARGET_REQUIRED", "Choose another explicitly related Task as the read-only Artifact recipient.", 400);
    }
    if (scope.session.sessionKind === "worker") {
      const artifact = this.store.getArtifact(required(input.artifactId, "artifact_reference.artifact_id"));
      const owned = artifact?.projectId === scope.session.projectId && (
        artifact.scope === "session" && artifact.boundSessionId === scope.session.id);
      if (!owned) throw coded("ARTIFACT_RESHARE_FORBIDDEN",
        "Only the owner may share a private attachment. A read-only grant cannot be re-shared.", 403);
    }
    const prepared = this.#prepareArtifactReference(scope, {
      artifactId: input.artifactId,
      relation: input.relation,
      required: input.required,
      versionPolicy: input.versionPolicy,
      version: input.version
    });
    if (!target.legacy_session_id) throw coded("ARTIFACT_SHARE_TARGET_REQUIRED", "The recipient Session has not started.", 409);
    let reference;
    let idempotentReplay = false;
    this.store.runInTransaction(() => {
      reference = this.store.listArtifactReferences({ artifactId: prepared.artifactId, sessionId: target.legacy_session_id })
        .find((candidate) => candidate.relation === prepared.relation
          && candidate.required === prepared.required
          && candidate.versionPolicy === prepared.versionPolicy
          && candidate.pinnedVersion === prepared.pinnedVersion
          && candidate.pinnedHash === prepared.pinnedHash) ?? null;
      if (reference) {
        idempotentReplay = true;
        return;
      }
      reference = this.artifactService.createPreparedWorkerSessionReference(prepared, target.id);
    });
    this.store.scheduleSave();
    return {
      access: "read_only",
      reference,
      task: this.#presentWorkerSession(this.store.getWorkerSession(target.id)),
      idempotentReplay
    };
  }

  prepareWorkerSessionStart(metadata,actorId,input={}) {
    assertStartKnown(input);const scope=this.#scope(metadata,actorId,{mutation:true});
    if(input.sourceSessionId!==scope.logicalSessionId)throw coded('SOURCE_SESSION_ACTOR_MISMATCH','Project Session command source does not match the authenticated Session.',403);
    return {workerSessionId:required(input.workerSessionId,'worker_session_id'),assigneeAgentId:input.assigneeAgentId,
      providerId:required(input.providerId,'provider_id'),title:optional(input.title),idempotencyKey:input.idempotencyKey,sourceSessionId:input.sourceSessionId};
  }
  completeWorkerSessionStart(metadata,actorId,input,started) {
    this.prepareWorkerSessionStart(metadata,actorId,input);
    const task=this.store.getWorkerSession(input.workerSessionId),session=this.#resolveSession(started?.session?.id??task?.legacy_session_id);
    this.#verifyCreationBinding(task,session);
    this.#attachCreationReference(this.#scope(metadata,actorId,{mutation:true}),task);
    return this.#startReceipt(task,session,'running',false,input.idempotencyKey);
  }

  #scope(metadata, actorId, options = {}) {
    if (metadata?.coordinationDispatchId) {
      const scope = this.coordinationScope(metadata);
      const row = this.taskCoordinationService?.get(metadata.coordinationDispatchId);
      if (!row || row.parent_worker_session_id !== scope.parent.id ||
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
    if (!scope.session.workerSessionId) {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: "Task creation requires the Worker Session to be bound to a current parent Task."
      };
    }
    const task = this.store.getWorkerSession(scope.session.workerSessionId);
    if (!task || task.project_id !== scope.session.projectId) {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: `The Worker Session parent Task ${scope.session.workerSessionId} is missing or outside its bound Project.`
      };
    }
    const denial = childManagementDenial(task);
    if (denial) return denial;
    if (task.lifecycle_state === "done") {
      return {
        code: "COLLABORATION_REQUEST_FORBIDDEN",
        reason: `The Worker Session parent Task ${scope.session.workerSessionId} is terminal and cannot initiate a new collaboration request.`
      };
    }
    return null;
  }

  #sessionDescriptor(session, scope) {
    const logical = this.store.getLogicalSession(session.logicalSessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(session.id);
    const binding = logical?.activeBinding ?? null;
    const agentId = session.agentId ?? this.collaborationCore.getAgentForSession(session.id)?.agentId ?? null;
    const sameProject = Boolean(scope.session.projectId && session.projectId === scope.session.projectId);
    const peerProject = session.id !== scope.session.id && !sameProject;
    const eligibility = collaborationSessionEligibility(this.store, session);
    return {
      sessionId: logical?.logicalSessionId ?? session.logicalSessionId ?? session.id,
      providerSessionId: session.id,
      agentId,
      sessionKind: session.sessionKind,
      projectId: session.projectId,
      workerSessionId: session.workerSessionId,
      lifecycle: session.archived ? "archived" : session.status,
      routeStatus: binding?.state ?? (logical ? "unresolved" : "legacy_unresolved"),
      active: eligibility.active,
      routingRejectionReasons: eligibility.reasons,
      superseded: binding?.state === "superseded",
      routingVersion: logical?.routingVersion ?? null,
      bindingId: binding?.bindingId ?? null,
      providerId: binding?.providerId ?? session.external?.provider ?? null,
      visibilityScope: peerProject ? "peer_project" : "current_scope",
      workspace: {
        repositoryId: logical?.repositoryId ?? null,
        worktreeId: logical?.activeWorkspaceId ?? null,
        path: binding?.boundCwd ?? session.external?.cwd ?? null
      },
      collaborationCapabilities: sameProject || (!scope.session.projectId && agentId === scope.agent?.agentId)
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
      throw coded("CHANNEL_CONFIRMATION_RETIRED", "Existing Sessions no longer require confirmation.", 409);
    }
    const request = channelRequest.request ?? {};
    const targetProjectId = required(request.targetProjectId, "target_project_id");
    const agent = this.#requireContributor(targetProjectId, required(request.sessionAgentId, "session_agent_id"));
    this.projectService.getProject(targetProjectId);
    const workerSessionId = request.workerSessionId ?? request.reservedWorkerSessionId;
    let task = workerSessionId && this.store.getWorkerSession(workerSessionId);
    if (!task && workerSessionId) throw coded("CHANNEL_TARGET_RESOURCE_MISMATCH", "The selected worker Session is unavailable.", 409);
    if (!task) {
      task = this.projectService.createWorkerSession({
        id: `session:${randomUUID()}`,
        projectId: targetProjectId,
        title: request.title,

        priority: "medium",
        lifecycleState: "todo",
        mainAgentId: agent.agentId
      }, {
        creationOrigin: {
          originType: "session",
          creatorSessionId: channelRequest.requestingSessionId,
          creationContextWorkerSessionId: request.sourceContext?.workerSessionId ?? null,
          operationId: `channel-request:${channelRequest.requestId}`
        }, creationPending: true
      });
      // Persist the reservation with the pending request before starting a Provider.
      this.store.db.run(`UPDATE session_collaboration_channel_requests
        SET request_json=json_set(request_json,'$.reservedWorkerSessionId',?)
        WHERE request_id=? AND status='pending'`, [task.id, channelRequest.requestId]);
      this.store.scheduleSave();
    }
    if (task.project_id !== targetProjectId || task.role_id !== agent.agentId || task.archived || task.deletion_status) {
      throw coded("CHANNEL_TARGET_RESOURCE_MISMATCH", "The prepared Task does not match the target Project and Agent resource.", 409);
    }
    let session = task.legacy_session_id ? this.#resolveSession(task.legacy_session_id) : null;
    let eligibility = session ? collaborationSessionEligibility(this.store, session) : null;
    if (!eligibility?.active) {
      return {startupCommand:{
        workerSessionId: task.id,
        assigneeAgentId: agent.agentId,

        providerId: this.store.settings?.().newSessionDefaults?.taskCreation?.providerId ?? this.defaultProviderId,
        title: task.title,
        idempotencyKey: `channel-request:${channelRequest.requestId}:start`,
        sourceSessionId: channelRequest.requestingSessionId
      }};
    }
    if (eligibility.logicalSessionId !== task.id || session.workerSessionId !== task.id)
      throw coded("CHANNEL_TARGET_RESOURCE_MISMATCH", "The prepared Session route changed.", 409);
    this.store.setWorkerSessionCreationState(task.id, "ready");
    return {
      recipientSessionId: eligibility.logicalSessionId,
      workerSessionId: task.id,
      created: true
    };
  }

  #resolveSession(sessionId) {
    return resolveCollaborationSession(this.store, sessionId);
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

  #relate(workerSessionId, targetWorkerSessionId, relationship) {
    if (relationship === "blocks") return this.projectService.addDependency(targetWorkerSessionId, workerSessionId, relationship);
    return this.projectService.addDependency(workerSessionId, targetWorkerSessionId, relationship);
  }

  #startReceipt(item, session, executionStatus, idempotentReplay, idempotencyKey = null) {
    const logical = session ? this.store.getLogicalSession(session.logicalSessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(session.id) : null;
    const agent = item.role_id ? this.store.getAgent(item.role_id) : null;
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
      ownershipRevision: item.ownership_revision,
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
    "workerSessionId", "assigneeAgentId", "providerId", "title",
    "idempotencyKey", "sourceSessionId"
  ]);
  const unknown = Object.keys(input).filter((field) => !allowed.has(field));
  if (unknown.length > 0) {
    throw coded("UNKNOWN_START_FIELD", `Unknown Project Session start field: ${unknown.sort().join(", ")}.`);
  }
}
function coded(code, message, statusCode = 400) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }

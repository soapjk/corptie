import {randomUUID,createHash} from 'node:crypto';
import {CollaborationCore} from '../collaboration/collaborationCore.mjs';
import {isMainThread} from 'node:worker_threads';
class SessionWorkspaceDatabase {
 constructor(store){if(isMainThread)throw new Error('Workspace scope requires the database Worker.');this.store=store;this.collaborationCore=new CollaborationCore(store,{initialize:false});}
 scope(...args){return this.#scope(...args);}
 claim(metadata,actorId,key,fingerprint,path,input,expectedRoute){
   const scope=this.#scope(metadata,actorId,{mutation:true});
   if(scope.logical.routingVersion!==expectedRoute.routingVersion||scope.logical.activeBinding?.bindingId!==expectedRoute.activeBinding?.bindingId)throw coded('WORKSPACE_SESSION_ROUTE_STALE','Source Session changed.',409,'authorization');
   return this.#claim(scope,actorId,key,fingerprint,path,input);
 }
  #claim(scope, actorId, idempotencyKey, fingerprint, targetPath, input) {
    const existing = this.store.selectOne(
      `SELECT * FROM workspace_creation_requests
       WHERE logical_session_id=? AND idempotency_key=?`,
      [scope.logical.logicalSessionId, idempotencyKey]
    );
    if (existing) {
      if (existing.input_fingerprint !== fingerprint) {
        throw coded(
          "WORKSPACE_IDEMPOTENCY_CONFLICT",
          `idempotency_key ${idempotencyKey} is already associated with different Workspace creation input.`,
          409,
          "idempotency"
        );
      }
      if (existing.status === "succeeded" && existing.result_json) {
        const result = JSON.parse(existing.result_json);
        result.request = { ...result.request, idempotentReplay: true };
        return { replay: true, result };
      }
      if (existing.status === "pending") {
        throw coded(
          "WORKSPACE_CREATION_IN_PROGRESS",
          `Workspace creation request ${existing.operation_id} is still in progress.`,
          409,
          "idempotency"
        );
      }
      throw coded(
        "WORKSPACE_CREATION_RETRY_REQUIRES_NEW_KEY",
        `Workspace creation request ${existing.operation_id} previously failed at ${existing.failure_stage ?? "unknown"}; use a new idempotency_key after resolving the failure.`,
        409,
        "idempotency"
      );
    }
    const operationId = `workspace_operation:${randomUUID()}`;
    const timestamp = now();
    this.store.db.run(
      `INSERT INTO workspace_creation_requests (
        operation_id, idempotency_key, input_fingerprint, actor_agent_id,
        source_session_id, logical_session_id, work_id, task_id,
        repository_id, target_path, status, failure_stage, request_json, result_json,
        error_code, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'workspace_creation', ?, NULL, NULL, NULL, ?, ?)`,
      [operationId, idempotencyKey, fingerprint, actorId, scope.session.id,
        scope.logical.logicalSessionId, scope.session.workId, scope.session.taskId ?? null,
        scope.logical.repositoryId, targetPath, JSON.stringify(input), timestamp, timestamp]
    );
    this.store.scheduleSave();
    return { replay: false, operationId, targetPath };
  }

  #scope(metadata, actorId, options = {}) {
    const sourceSessionId = required(
      metadata?.sessionId,
      "x-corptie-session-id",
      "WORKSPACE_SESSION_CONTEXT_REQUIRED",
      "context_validation"
    );
    const logicalById = this.store.getLogicalSession(sourceSessionId);
    const session = logicalById?.legacySessionId
      ? this.store.getSession(logicalById.legacySessionId)
      : this.store.getSession(sourceSessionId);
    const logical = logicalById ?? (session ? this.store.getLogicalSessionByLegacySessionId(session.id) : null);
    if (!session || !logical) {
      throw coded(
        "WORKSPACE_SOURCE_SESSION_NOT_FOUND",
        `Workspace source Session ${sourceSessionId} was not found or has no logical route.`,
        404,
        "context_validation"
      );
    }
    const workId = required(
      metadata?.workId,
      "x-corptie-work-id",
      "WORKSPACE_WORK_CONTEXT_REQUIRED",
      "context_validation"
    );
    if (!session.workId || session.workId !== workId) {
      throw coded(
        "WORKSPACE_WORK_CONTEXT_MISMATCH",
        `Request Work ${workId} does not match source Session ${logical.logicalSessionId}.`,
        403,
        "context_validation"
      );
    }
    if (session.taskId && metadata?.taskId !== session.taskId) {
      throw coded(
        "WORKSPACE_TASK_CONTEXT_MISMATCH",
        `Request Task context does not match source Session ${logical.logicalSessionId}.`,
        403,
        "context_validation"
      );
    }
    const bound = this.collaborationCore.getAgentForSession(session.id);
    if (!bound || bound.agentId !== actorId) {
      throw coded(
        "WORKSPACE_ACTOR_FORBIDDEN",
        `Agent ${actorId || "<missing>"} does not own source Session ${logical.logicalSessionId}.`,
        403,
        "authorization"
      );
    }
    if (options.mutation && logical.activeBinding?.state !== "active") {
      throw coded(
        "WORKSPACE_SESSION_ROUTE_STALE",
        `Source Session ${logical.logicalSessionId} has no active Provider route.`,
        409,
        "route_validation"
      );
    }
    const work = this.store.getWork(workId);
    if (!work) {
      throw coded("WORKSPACE_WORK_NOT_FOUND", `Work ${workId} was not found.`, 404, "context_validation");
    }
    if (!(work.contributorAgentIds ?? []).includes(actorId)) {
      throw coded(
        "WORKSPACE_WORK_ACCESS_DENIED",
        `Agent ${actorId} is not a contributor to Work ${workId}.`,
        403,
        "authorization"
      );
    }
    if (!logical.repositoryId || this.store.getGitRepositoryForWorkspace(work.workspaceId)?.id !== logical.repositoryId) {
      throw coded(
        "WORKSPACE_WORK_ACCESS_DENIED",
        `Work ${workId} is not authorized for Session repository ${logical.repositoryId ?? "<missing>"}.`,
        403,
        "authorization"
      );
    }
    return { session, logical, work };
  }

}

function context(scope) {
  return {
    sourceSessionId: scope.logical.logicalSessionId,
    providerSessionId: scope.session.id,
    workId: scope.session.workId,
    taskId: scope.session.taskId ?? null,
    repositoryId: scope.logical.repositoryId
  };
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function assertKnown(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw coded("WORKSPACE_INPUT_INVALID", "Workspace creation input must be an object.", 400, "input_validation");
  }
  const unknown = Object.keys(input).find((field) => !allowed.has(field));
  if (unknown) {
    throw coded("WORKSPACE_INPUT_UNKNOWN_FIELD", `Unknown Workspace creation field: ${unknown}.`, 400, "input_validation");
  }
}

function required(value, field, code, stage = "input_validation") {
  const text = optional(value);
  if (!text) throw coded(code, `${field} is required.`, 400, stage);
  return text;
}

function optional(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || null;
}

function coded(code, message, statusCode, stage) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  error.stage = stage;
  return error;
}

function now() {
  return new Date().toISOString();
}

export const sessionWorkspaceDomainHandlers=Object.freeze({
 readSessionWorkspaceScope:(store,...args)=>new SessionWorkspaceDatabase(store).scope(...args),
 claimSessionWorkspaceCreation:(store,...args)=>new SessionWorkspaceDatabase(store).claim(...args),
 recordSessionWorkspaceCreationResult(store,operationId,result){
  const current=store.selectOne('SELECT * FROM workspace_creation_requests WHERE operation_id=?',[operationId]);
  if(!current||current.status!=='pending')throw coded('WORKSPACE_CREATION_STATE_CHANGED','Workspace operation changed.',409,'commit');
  store.db.run(`UPDATE workspace_creation_requests SET status='succeeded',failure_stage=NULL,error_code=NULL,error_message=NULL,result_json=?,updated_at=? WHERE operation_id=? AND status='pending'`,[JSON.stringify(result),now(),operationId]);return result;
 },
 recordSessionWorkspaceCreationFailure(store,operationId,error){
  store.db.run(`UPDATE workspace_creation_requests SET status='failed',failure_stage=?,error_code=?,error_message=?,updated_at=? WHERE operation_id=? AND status='pending'`,[error.stage,error.code,error.message,now(),operationId]);return {recorded:store.db.getRowsModified()===1};
 }
});

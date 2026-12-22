import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

const CREATE_FIELDS = new Set([
  "target_path", "branch", "base_ref", "create_branch", "detach",
  "switch_after_create", "inventory_version", "continuation_checkpoint", "idempotency_key"
]);

export class SessionWorkspaceOperationService {
  constructor(options = {}) {
    this.store = options.store;
    this.collaborationCore = options.collaborationCore;
    this.worktrees = options.worktrees;
    this.inventory = options.inventory;
    this.onAudit = options.onAudit ?? (() => {});
    this.inflight = new Map();
    if (!this.store || !this.collaborationCore || !this.worktrees || typeof this.inventory !== "function") {
      throw new TypeError("SessionWorkspaceOperationService requires store, collaborationCore, worktrees, and inventory().");
    }
  }

  async listWorkspaces(metadata, actorId) {
    const scope = (await this.#scope(metadata, actorId));
    const [result,foreignIds] = await Promise.all([
      this.inventory(scope.logical),
      this.store.otherProjectWorktrees(scope.session.projectId,scope.logical.repositoryId)
    ]);
    const hidden = new Set(foreignIds);
    return {
      ...result,
      sourceContext: context(scope),
      workspaces: (result.workspaces ?? []).filter((item) => item.repositoryId === scope.logical.repositoryId
        && !hidden.has(item.worktreeId ?? item.id))
    };
  }

  async createWorktree(metadata, actorId, input = {}) {
    let scope;
    try {
      scope = (await this.#scope(metadata, actorId, { mutation: true }));
      assertKnown(input, CREATE_FIELDS);
      required(input.target_path, "target_path", "WORKSPACE_TARGET_PATH_REQUIRED");
      if (!isAbsolute(input.target_path)) {
        throw coded("WORKSPACE_TARGET_PATH_INVALID", "target_path must be an absolute local filesystem path.", 400, "input_validation");
      }
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      this.#failureAudit(metadata, actorId, input, error);
      throw error;
    }

    const targetPath = resolve(input.target_path);
    const idempotencyKey = optional(input.idempotency_key) ?? `target:${targetPath}`;
    const fingerprint = digest({
      targetPath,
      branch: optional(input.branch),
      baseRef: optional(input.base_ref),
      createBranch: input.create_branch ?? true,
      detach: input.detach === true,
      switchAfterCreate: input.switch_after_create ?? true,
      inventoryVersion: optional(input.inventory_version),
      continuationCheckpoint: optional(input.continuation_checkpoint)
    });
    const flightKey = `${scope.logical.logicalSessionId}\u0000${idempotencyKey}`;
    const running = this.inflight.get(flightKey);
    if (running) {
      if (running.fingerprint !== fingerprint) throw coded("WORKSPACE_IDEMPOTENCY_CONFLICT", "Conflicting workspace input.", 409, "idempotency");
      return running.promise;
    }
    let operation;
    try {
      operation = (await this.#claim(scope, actorId, idempotencyKey, fingerprint, targetPath, input));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      this.#failureAudit(metadata, actorId, input, error);
      throw error;
    }
    if (operation.replay) {
      this.#audit("workspace_creation_replayed", {operationId: operation.result.request.operationId,
        ...context(scope), sourceRoleId: scope.session.agentId ?? null, targetPath, idempotencyKey});
      return operation.result;
    }

    const promise = this.#performCreate(scope, actorId, input, operation, idempotencyKey)
      .finally(() => this.inflight.delete(flightKey));
    this.inflight.set(flightKey, {fingerprint, promise});
    return promise;
  }

  async switchWorkspace(metadata, actorId, input = {}) {
    const scope = (await this.#scope(metadata, actorId, { mutation: true }));
    const targetWorktreeId = required(input.target_worktree_id, "target_worktree_id", "WORKSPACE_TARGET_REQUIRED");
    const target = (await this.store.getGitWorktree(targetWorktreeId, scope.logical.repositoryId));
    if (!target || target.repositoryId !== scope.logical.repositoryId ||
      (await this.store.otherProjectWorktrees(scope.session.projectId,scope.logical.repositoryId)).includes(targetWorktreeId)) {
      throw coded(
        "WORKSPACE_OUTSIDE_PROJECT",
        `Worktree ${targetWorktreeId} is not in the repository authorized for Project ${scope.session.projectId}.`,
        403,
        "authorization"
      );
    }
    this.#audit("workspace_switch_requested", { ...context(scope), sourceRoleId: scope.session.agentId ?? null, targetWorktreeId });
    try {
      const transition = await this.worktrees.switchWorkspace(
        scope.session.id,
        targetWorktreeId,
        input.continuation_checkpoint
      );
      this.#audit("workspace_switch_succeeded", {
        ...context(scope), sourceRoleId: scope.session.agentId ?? null, targetWorktreeId, status: transition?.status ?? "completed"
      });
      return { ...transition, transition, sourceContext: context(scope) };
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      error.code ??= "WORKSPACE_SWITCH_FAILED";
      error.stage ??= "workspace_transition";
      this.#audit("workspace_switch_failed", {
        ...context(scope), sourceRoleId: scope.session.agentId ?? null, targetWorktreeId,
        failureStage: error.stage, errorCode: error.code, errorMessage: error.message
      });
      throw error;
    }
  }

  async #performCreate(scope, actorId, input, operation, idempotencyKey) {
    this.#audit("workspace_creation_requested", {
      operationId: operation.operationId,
      ...context(scope),
      sourceRoleId: scope.session.agentId ?? null,
      targetPath: operation.targetPath,
      idempotencyKey
    });
    try {
      const created = await this.worktrees.createWorktree(scope.session.id, {
        logicalSessionId: scope.logical.logicalSessionId,
        targetPath: operation.targetPath,
        branch: input.branch,
        baseRef: input.base_ref,
        createBranch: input.create_branch,
        detach: input.detach,
        switchAfterCreate: input.switch_after_create,
        inventoryVersion: input.inventory_version,
        continuationPrompt: input.continuation_checkpoint
      });
      const result = {
        ...created,
        sourceContext: context(scope),
        request: { operationId: operation.operationId, idempotencyKey, idempotentReplay: false }
      };
      await this.store.recordSessionWorkspaceCreationResult(operation.operationId,result);
      this.#audit("workspace_creation_succeeded", {
        operationId: operation.operationId,
        ...context(scope), sourceRoleId: scope.session.agentId ?? null,
        targetPath: operation.targetPath,
        worktreeId: created.worktree?.worktreeId ?? created.worktree?.id ?? null,
        transitionStatus: created.transition?.status ?? (created.transition === null ? "not_requested" : "completed")
      });
      return result;
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      error.code ??= "WORKSPACE_CREATION_FAILED";
      error.stage ??= "workspace_creation";
      error.statusCode ??= 422;
      await this.store.recordSessionWorkspaceCreationFailure(operation.operationId,{stage:error.stage,code:error.code,message:error.message});
      this.#audit("workspace_creation_failed", {
        operationId: operation.operationId,
        ...context(scope), sourceRoleId: scope.session.agentId ?? null, targetPath: operation.targetPath,
        failureStage: error.stage, errorCode: error.code, errorMessage: error.message
      });
      throw error;
    }
  }

  async #claim(scope,actorId,idempotencyKey,fingerprint,targetPath,input) {
    return (await this.store.claimSessionWorkspaceCreation({sessionId:scope.session.id,projectId:scope.session.projectId,workerSessionId:scope.session.workerSessionId,providerBindingId:scope.logical.activeBinding.bindingId},actorId,idempotencyKey,fingerprint,targetPath,input,scope.logical));
  }
  async #scope(metadata,actorId,options={}) { return (await this.store.readSessionWorkspaceScope(metadata,actorId,options)); }
  #failureAudit(metadata, actorId, input, error) {
    this.#audit("workspace_creation_rejected", {
      sourceSessionId: metadata?.sessionId ?? null,
      projectId: metadata?.projectId ?? null,
      workerSessionId: metadata?.workerSessionId ?? null,
      targetPath: input?.target_path ?? null,
      failureStage: error.stage ?? "context_validation",
      errorCode: error.code ?? "WORKSPACE_REQUEST_REJECTED",
      errorMessage: error.message
    });
  }

  #audit(event, payload) {
    this.onAudit({ event, at: now(), ...payload });
  }
}

function context(scope) {
  return {
    sourceSessionId: scope.logical.logicalSessionId,
    providerSessionId: scope.session.id,
    projectId: scope.session.projectId,
    workerSessionId: scope.session.workerSessionId ?? null,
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

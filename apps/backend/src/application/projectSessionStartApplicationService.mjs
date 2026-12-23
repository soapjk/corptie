import {
  decodeProjectSessionStartCommand,
  startContractError
} from "../contracts/projectSessionStartCommand.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";

/**
 * The sole application entry point for starting a Task Project Session.
 * Callers supply identifiers only; this service resolves every resource from
 * the Store and authorizes the source Session before the coordinator allocates.
 */
export class ProjectSessionStartApplicationService {
  constructor(options = {}) {
    this.store = options.store;
    this.coordinator = options.coordinator;
    this.managedSandboxCoordinator = options.managedSandboxCoordinator ?? null;
    this.providerRegistry = options.providerRegistry;
    this.resolveProviderId = options.resolveProviderId ?? ((value) => value);
    if (!this.store || !this.coordinator || !this.providerRegistry) {
      throw new TypeError("ProjectSessionStartApplicationService requires store, coordinator, and providerRegistry.");
    }
  }

  async start(input, authorizeFork) {
    const command = decodeProjectSessionStartCommand(input);
    const authorized = await this.authorize(command);
    if (authorized.executionStrategy === "managedSandbox") {
      if (!this.managedSandboxCoordinator) {
        throw startContractError(
          "WORKSPACE_CAPABILITY_UNAVAILABLE",
          "Managed Sandbox execution is unavailable for this non-Git Workspace."
        );
      }
      return this.managedSandboxCoordinator.start(command, authorized);
    }
    return this.coordinator.start({ ...command, providerId: authorized.providerId }, authorized, authorizeFork);
  }

  notifyPublishedStartup(ready) {
    return this.coordinator.notifyPublishedStartup(ready);
  }

  async cancelForWorkerSessionDeletion(workerSessionId) {
    await this.coordinator.cancelForWorkerSessionDeletion(workerSessionId);
    await this.managedSandboxCoordinator?.cancelForWorkerSessionDeletion(workerSessionId);
  }

  async getReceipt(input) {
    if (String(input?.startupOperationId ?? "").startsWith("execution-space:")) {
      return this.managedSandboxCoordinator?.getReceipt(input);
    }
    return this.coordinator.getReceipt(input);
  }

  async workerSessionStartup({ workerSessionId, sourceSessionId }) {
    const { task, operation, cleanupFailure, canResumeReservation } = await this.#recoveryScope(workerSessionId, sourceSessionId);
    if (!operation) return { workerSessionId, projectId: task.project_id, parentWorkerSessionId: task.parent_logical_session_id ?? null,
      status: "unavailable", startupOperationId: null, sessionId: task.legacy_session_id ?? null, canRetry: false, error: null };
    const deletion = task.parent_logical_session_id && task.creation_state === "failed"
      ? await this.store.getWorkerSessionDeletionOperationByKey(task.id,operation.startup_operation_id) : null;
    const view = await this.coordinator.getReceipt({ workerSessionId, startupOperationId: operation.startup_operation_id });
    return { workerSessionId, projectId: task.project_id, parentWorkerSessionId: task.parent_logical_session_id ?? null,
      status: view.status, phase: operation.state, startupOperationId: operation.startup_operation_id,
      sessionId: operation.state === "ready" ? operation.legacy_session_id : null,
      ...(deletion && {cleanup: {operationId:deletion.operationId,state:deletion.state,
        errorCode:deletion.errorCode,retryable:deletion.retryable}}),
      canRetry: !deletion && operation.state === "failed_compensated" && operation.compensation_state === "completed"
        && Boolean(operation.error_retryable) && !task.archived && task.lifecycle_state !== "done"
        && task.role_id === operation.assignee_agent_id
        && !task.deletion_status && canResumeReservation,
      // Do not expose host paths, Provider errors or configuration to paired clients.
      ...(cleanupFailure ? { cleanupFailure } : {}),
      error: view.error ? { code: view.error.code, retryable: view.error.retryable } : null };
  }

  async retryWorkerSessionStartup({ workerSessionId, sourceSessionId, startupOperationId }) {
    const { task, operation } = await this.#recoveryScope(workerSessionId, sourceSessionId);
    if (typeof startupOperationId !== "string" || !startupOperationId || startupOperationId.length > 200) {
      throw startContractError("START_REFERENCE_INVALID", "An exact failed startup operation is required.");
    }
    // A lost response or a concurrent click only reads the successor. It must
    // never advance a second attempt without a new authorized retry request.
    if ((startupOperationId.startsWith("task-deletion:") || startupOperationId.startsWith("session-deletion:")) && operation && task.parent_logical_session_id) {
      const deletion = await this.store.getWorkerSessionDeletionOperationByKey(task.id,operation.startup_operation_id);
      if (deletion?.operationId !== startupOperationId) throw startContractError("START_REFERENCE_INVALID","清理作业与当前记录不符。");
      if (deletion.state === "failed" && deletion.retryable) await this.coordinator.requestFailedChildCleanup(operation);
      return this.workerSessionStartup({workerSessionId,sourceSessionId});
    }
    if (operation?.startup_operation_id !== startupOperationId) return this.workerSessionStartup({ workerSessionId, sourceSessionId });
    if (!(await this.workerSessionStartup({ workerSessionId, sourceSessionId })).canRetry) {
      throw startContractError("START_RETRY_UNAVAILABLE", "Startup is not safely recoverable; inspect its current state first.");
    }
    try {
      await this.start({ workerSessionId, sourceSessionId, assigneeAgentId: operation.assignee_agent_id,
        providerId: operation.provider_id,
        idempotencyKey: `retry:${startupOperationId}`, title: task.title,
        ...(operation.requested_model != null ? { model: operation.requested_model } : {}),
        ...(operation.requested_reasoning_level != null ? { reasoningLevel: operation.requested_reasoning_level } : {}),
        ...(operation.requested_service_tier != null ? { serviceTier: operation.requested_service_tier } : {}),
        ...(operation.requested_permissions_json && { permissions: JSON.parse(operation.requested_permissions_json) }),
        // Recovery establishes a Session only; it never resends a failed prompt.
        dispatchInitialTurn: false });
    } catch (error) {
      if (error.code !== "START_ALREADY_IN_PROGRESS" && error.startup?.status !== "failed") throw error;
    }
    return this.workerSessionStartup({ workerSessionId, sourceSessionId });
  }

  async resumeWorkerSessionStartup({ workerSessionId, sourceSessionId, retryStartupOperationId }) {
    // The dispatch persists the exact failed attempt it was asked to retry.
    // Replaying that request after a restart may resume its successor, but
    // cannot silently allocate another successor if that attempt also failed.
    const current = await this.workerSessionStartup({ workerSessionId, sourceSessionId });
    if (current.startupOperationId === retryStartupOperationId && current.canRetry) {
      await this.retryWorkerSessionStartup({ workerSessionId, sourceSessionId, startupOperationId: retryStartupOperationId });
    }
    const { operation } = await this.#recoveryScope(workerSessionId, sourceSessionId);
    if (!operation) throw startContractError("START_REFERENCE_INVALID", "Startup operation was not found.");
    return this.coordinator.recover(operation.startup_operation_id);
  }

  async #recoveryScope(workerSessionId,sourceSessionId) { return this.store.readWorkerSessionStartupRecoveryScope(workerSessionId,sourceSessionId); }

  async getSessionBinding(logicalSessionId) {
    try {
      return await this.coordinator.getSessionBinding(logicalSessionId);
    } catch (error) {
      if (error?.code !== "START_REFERENCE_INVALID" || !this.managedSandboxCoordinator) throw error;
      return this.managedSandboxCoordinator.getSessionBinding(logicalSessionId);
    }
  }

  async authorize(input) {
    const command = decodeProjectSessionStartCommand(input);
    const authorized=await this.store.authorizeProjectSessionStartup(command);
    const {executionStrategy}=authorized;
    const providerId = this.resolveProviderId(command.providerId);
    if (!providerId || (authorized.forkRequestId && providerId !== command.providerId)) {
      throw startContractError("PROVIDER_CAPABILITY_UNAVAILABLE", "Agent Provider was not found.");
    }
    const requiredCapabilities = [
      ...(authorized.forkRequestId ? [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK] : []),
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND
    ];
    if (command.serviceTier) requiredCapabilities.push(AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH);
    if (executionStrategy === "gitWorktree") {
      requiredCapabilities.push(AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND);
    }
    for (const capability of requiredCapabilities) {
      if (!this.providerRegistry.supports(providerId, capability)) {
        const error = startContractError(
          "PROVIDER_CAPABILITY_UNAVAILABLE",
          `Agent Provider does not support the required Project Session capability: ${capability}.`
        );
        error.stage = "provider_validation";
        throw error;
      }
    }
    return Object.freeze({...authorized,providerId});
  }
}

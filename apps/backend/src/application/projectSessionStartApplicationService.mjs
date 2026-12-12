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

  async start(input) {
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
    return this.coordinator.start({ ...command, providerId: authorized.providerId }, authorized);
  }

  async cancelForTaskDeletion(taskId) {
    await this.coordinator.cancelForTaskDeletion(taskId);
    await this.managedSandboxCoordinator?.cancelForTaskDeletion(taskId);
  }

  async getReceipt(input) {
    if (String(input?.startupOperationId ?? "").startsWith("execution-space:")) {
      return this.managedSandboxCoordinator?.getReceipt(input);
    }
    return this.coordinator.getReceipt(input);
  }

  async taskStartup({ taskId, sourceSessionId }) {
    const { task, operation, cleanupFailure, managed } = await this.#recoveryScope(taskId, sourceSessionId);
    if (managed) return managedRecovery(task,managed);
    if (!operation) return { taskId, projectId: task.project_id, parentTaskId: task.parent_task_id ?? null,
      status: "unavailable", startupOperationId: null, sessionId: task.current_session_id ?? null, canRetry: false, error: null };
    const deletion = task.parent_task_id && task.creation_state === "failed"
      ? await this.store.getTaskDeletionOperationByKey(task.id,operation.startup_operation_id) : null;
    const view = await this.coordinator.getReceipt({ taskId, startupOperationId: operation.startup_operation_id });
    return { taskId, projectId: task.project_id, parentTaskId: task.parent_task_id ?? null,
      status: view.status, phase: operation.state, startupOperationId: operation.startup_operation_id,
      sessionId: operation.state === "ready" ? operation.legacy_session_id : null,
      ...(deletion && {cleanup: {operationId:deletion.operationId,state:deletion.state,
        errorCode:deletion.errorCode,retryable:deletion.retryable}}),
      canRetry: !deletion && operation.state === "failed_compensated" && operation.compensation_state === "completed"
        && Boolean(operation.error_retryable) && !task.archived && task.lifecycle_state !== "done"
        && task.main_agent_id === operation.assignee_agent_id
        && !task.deletion_status && !task.current_session_id,
      // Do not expose host paths, Provider errors or configuration to paired clients.
      ...(cleanupFailure ? { cleanupFailure } : {}),
      error: view.error ? { code: view.error.code, retryable: view.error.retryable } : null };
  }

  async retryTaskStartup({ taskId, sourceSessionId, startupOperationId }) {
    const { task, operation, managed } = await this.#recoveryScope(taskId, sourceSessionId);
    if (typeof startupOperationId !== "string" || !startupOperationId || startupOperationId.length > 200) {
      throw startContractError("START_REFERENCE_INVALID", "An exact failed startup operation is required.");
    }
    if (managed) {
      const view=managedRecovery(task,managed);
      if (view.startupOperationId!==startupOperationId) return view;
      if (!view.canRetry) throw startContractError('START_RETRY_UNAVAILABLE','Sandbox startup cannot be retried safely.');
      const {providerId,assigneeAgentId,model,reasoningLevel}=JSON.parse(managed.session_retry_json);
      const command={taskId,sourceSessionId,providerId,assigneeAgentId,title:task.title,
        ...(model!=null?{model}:{}),...(reasoningLevel!=null?{reasoningLevel}:{}),
        idempotencyKey:`retry:${startupOperationId}`,dispatchInitialTurn:false};
      const authorized=await this.authorize(command);
      if (authorized.executionStrategy!=='managedSandbox' || !this.managedSandboxCoordinator)
        throw startContractError('START_RETRY_UNAVAILABLE','Workspace strategy changed.');
      await this.managedSandboxCoordinator.start(command,authorized);
      return this.taskStartup({taskId,sourceSessionId});
    }
    // A lost response or a concurrent click only reads the successor. It must
    // never advance a second attempt without a new authorized retry request.
    if (startupOperationId.startsWith("task-deletion:") && operation && task.parent_task_id) {
      const deletion = await this.store.getTaskDeletionOperationByKey(task.id,operation.startup_operation_id);
      if (deletion?.operationId !== startupOperationId) throw startContractError("START_REFERENCE_INVALID","清理作业与当前记录不符。");
      if (deletion.state === "failed" && deletion.retryable) await this.coordinator.requestFailedChildCleanup(operation);
      return this.taskStartup({taskId,sourceSessionId});
    }
    if (operation?.startup_operation_id !== startupOperationId) return this.taskStartup({ taskId, sourceSessionId });
    if (!(await this.taskStartup({ taskId, sourceSessionId })).canRetry) {
      throw startContractError("START_RETRY_UNAVAILABLE", "Startup is not safely recoverable; inspect its current state first.");
    }
    try {
      await this.start({ taskId, sourceSessionId, assigneeAgentId: operation.assignee_agent_id,
        providerId: operation.provider_id,
        idempotencyKey: `retry:${startupOperationId}`, title: task.title,
        ...(operation.requested_model != null ? { model: operation.requested_model } : {}),
        ...(operation.requested_reasoning_level != null ? { reasoningLevel: operation.requested_reasoning_level } : {}),
        // Recovery establishes a Session only; it never resends a failed prompt.
        dispatchInitialTurn: false });
    } catch (error) {
      if (error.code !== "START_ALREADY_IN_PROGRESS" && error.startup?.status !== "failed") throw error;
    }
    return this.taskStartup({ taskId, sourceSessionId });
  }

  async resumeTaskStartup({ taskId, sourceSessionId, retryStartupOperationId }) {
    // The dispatch persists the exact failed attempt it was asked to retry.
    // Replaying that request after a restart may resume its successor, but
    // cannot silently allocate another successor if that attempt also failed.
    const current = await this.taskStartup({ taskId, sourceSessionId });
    if (current.startupOperationId === retryStartupOperationId && current.canRetry) {
      await this.retryTaskStartup({ taskId, sourceSessionId, startupOperationId: retryStartupOperationId });
    }
    const { operation } = await this.#recoveryScope(taskId, sourceSessionId);
    if (!operation) throw startContractError("START_REFERENCE_INVALID", "Startup operation was not found.");
    return this.coordinator.recover(operation.startup_operation_id);
  }

  async #recoveryScope(taskId,sourceSessionId) { return this.store.readTaskStartupRecoveryScope(taskId,sourceSessionId); }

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
    if (!providerId) {
      throw startContractError("PROVIDER_CAPABILITY_UNAVAILABLE", "Agent Provider was not found.");
    }
    const requiredCapabilities = [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND
    ];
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

function managedRecovery(task,row) {
  const failed=row.status==='prepareFailed';
  const ready=row.status==='ready';
  const retry=row.session_retry_json && JSON.parse(row.session_retry_json);
  const canRetry=Boolean(failed && !row.unsettled && retry?.providerId && retry.assigneeAgentId===task.main_agent_id
    && !task.archived && task.lifecycle_state==='todo' && !task.deletion_status && !task.current_session_id);
  return {taskId:task.id,projectId:task.project_id,parentTaskId:task.parent_task_id ?? null,
    logicalSessionId:task.owner_logical_session_id,startupOperationId:row.execution_space_id,phase:row.status,
    status:ready?'ready':failed?'failed':'pending',sessionId:ready?row.session_id:null,canRetry,
    error:row.error_code?{code:row.error_code,retryable:canRetry}:null};
}

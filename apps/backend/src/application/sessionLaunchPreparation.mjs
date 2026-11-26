
export function prepareCodexProviderSessionInput(input = {}, {
  defaults, normalizeSandbox, normalizeApprovalPolicy
}) {
  return {
    ...input,
    sandbox: normalizeSandbox(input.sandbox ?? defaults.sandbox),
    approvalPolicy: normalizeApprovalPolicy(input.approvalPolicy ?? defaults.approvalPolicy)
  };
}

export function prepareClaudeProviderSessionInput(input = {}, {
  defaults, normalizeSandbox, normalizeApprovalPolicy
}) {
  return {
    ...input,
    sandbox: normalizeSandbox(input.sandbox ?? defaults.sandbox),
    approvalPolicy: normalizeApprovalPolicy(input.approvalPolicy ?? defaults.approvalPolicy),
    model: typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : defaults.claudeModel,
    reasoningLevel: typeof input.reasoningLevel === "string" && input.reasoningLevel.trim()
      ? input.reasoningLevel.trim().toLowerCase()
      : null,
    prompt: typeof input.prompt === "string" ? input.prompt.trim() : ""
  };
}

// The startup coordinator supplies an already verified ExecutionSpace.
// This port checks inventory ownership; it does not create or switch a Workspace.
export async function startPreparedProjectSession({
  taskId, assigneeAgentId, providerId, title, workspace, idempotencyKey, sourceSessionId,
  dispatchInitialTurn = true, initialPrompt
}, { store, projectService, projectSessionStartApplicationService }) {
  const command = await store.command("claimPreparedProjectSessionLaunch", [{
    taskId, assigneeAgentId, providerId, title, workspace, idempotencyKey, sourceSessionId,
    dispatchInitialTurn, initialPrompt
  }]);
  const started = await projectSessionStartApplicationService.start(command);
  return started.session;
}

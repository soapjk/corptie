import { startupReceiptWorkerId, verifyStartupReceipt } from "../contracts/projectSessionStartupReceipt.mjs";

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
  workerSessionId, assigneeAgentId, providerId, title, workspace, idempotencyKey, sourceSessionId,
  dispatchInitialTurn = true, initialPrompt
}, { store, projectSessionStartApplicationService }) {
  const command = await store.command("claimPreparedProjectSessionLaunch", [{
    workerSessionId, assigneeAgentId, providerId, title, workspace, idempotencyKey, sourceSessionId,
    dispatchInitialTurn, initialPrompt
  }]);
  const started = await projectSessionStartApplicationService.start(command);
  const { receipt, session } = started ?? {};
  if (started?.status !== "ready" || !verifyStartupReceipt(receipt)
      || startupReceiptWorkerId(receipt) !== workerSessionId || receipt.logicalSessionId !== workerSessionId
      || !receipt.providerBindingId || receipt.worktreeId !== workspace.worktreeId
      || !session?.id || session.workerSessionId !== workerSessionId || session.logicalSessionId !== workerSessionId
      || session.agentId !== assigneeAgentId || session.awaitingStartupBinding) {
    throw Object.assign(new Error(started?.error?.message ?? "Prepared Session has no matching startup receipt and binding."), {
      code: started?.error?.code ?? "START_NOT_READY", statusCode: 409, retryable: started?.status === "pending"
    });
  }
  return session;
}

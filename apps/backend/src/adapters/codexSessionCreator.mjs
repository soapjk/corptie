import { measureCurrentStartup } from "../utils/startupTiming.mjs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { SerializedOperationQueue } from "../application/serializedOperationQueue.mjs";
import { mapCodexThreadToSession } from "./codexThreadProjection.mjs";
import {
  normalizeCodexSandbox, normalizeCodexApprovalPolicy, withCodexSessionPermissions
} from "../utils/codexPermissions.mjs";

function isModelSelectionError(error) {
  const code = String(error.data?.code ?? error.code ?? "").toLowerCase();
  if (["model_not_found", "unsupported_model", "invalid_model", "unsupported_reasoning_effort"].includes(code)) return true;
  return /(?:unknown|unsupported|invalid) (?:model(?: name)?|reasoning effort)\b|\b(?:model|reasoning effort) [^\n]{0,100}(?:is not supported|not found|does not exist)/i.test(error.message ?? "");
}

export function createCodexSessionCreator({
  collaborationCore, codexRuntime, resolvedNewCodexRuntimeConfig, loadCodexModels,
  collaborationThreadOptionsWithAgentContext,
  codexAppServerSessionCapabilities
}) {
  const queue = new SerializedOperationQueue();
  let activeCodexThreadCreation = null;

async function createCodexProviderSessionNow(input = {}, forkSource = null, runtimeWarmup) {
  const creationId = randomUUID();
  activeCodexThreadCreation = { creationId, title: input.title, startedAt: Date.now() };
  try {
    // Session 必须绑定已有 Agent（用户手动创建）；不静默创建、不注册/覆盖 agent。
    const collaborationAgentId = input.toolHost?.actorId;
    if (!collaborationAgentId) {
      const error = new Error("A session must be bound to an existing Agent; toolHost.actorId is required.");
      error.code = "AGENT_REQUIRED";
      throw error;
    }
    if (!collaborationCore.getAgent(collaborationAgentId)) {
      const error = new Error(`Agent not found: ${collaborationAgentId}`);
      error.code = "AGENT_NOT_FOUND";
      throw error;
    }
    const model = typeof input.model === "string" ? input.model.trim() : "";
    const effort = typeof input.reasoningLevel === "string" ? input.reasoningLevel.trim() : "";
    const explicitConfig = Boolean(model && effort);
    const runtime = explicitConfig ? { model, reasoningLevel: effort } : await measureCurrentStartup("codex.runtime-config", () => resolvedNewCodexRuntimeConfig(input));
    const permissions = {
      sandbox: normalizeCodexSandbox(input.sandbox),
      approvalPolicy: normalizeCodexApprovalPolicy(input.approvalPolicy)
    };
    const providerThreadOptions = input.toolHost?.providerAttachment ?? await collaborationThreadOptionsWithAgentContext(
      collaborationAgentId,
      input.toolHost?.metadata
    );
    const threadOptions = {
      cwd: input.cwd,
      ...(runtimeWarmup ? { runtimeWarmup } : {}),
      ...permissions,
      runtimeWorkspaceRoots: input.runtimeWorkspaceRoots,
      modelProvider: input.modelProvider,
      recoveryAttemptId: input.recoveryContext ? input.metadata?.recoveryAttemptId : undefined,
      ...providerThreadOptions,
      model: runtime.model,
      ...(input.serviceTier != null && { serviceTier: input.serviceTier }),
      ...(runtime.reasoningLevel ? { config: { ...providerThreadOptions.config, model_reasoning_effort: runtime.reasoningLevel } } : {}),
      developerInstructions: [providerThreadOptions.developerInstructions, input.recoveryContext]
        .filter(Boolean).join("\n\n") || undefined
    };
    let started;
    try {
      started = forkSource
        ? await codexRuntime.forkThread(forkSource.reference.providerSessionId, {
            ...threadOptions,
            forkMessageId: forkSource.point.providerMessageId ?? forkSource.point.itemId, lastTurnId: forkSource.point.turnId, deferGoalContinuation: true,
            excludeTurns: true
          })
        : await measureCurrentStartup("codex.thread-start", () => codexRuntime.startThread(threadOptions));
    } catch (error) {
      if (isModelSelectionError(error)) {
        // Preserve the original creation error and never replay a possibly accepted request.
        void measureCurrentStartup("codex.refresh-models-after-create-error", async () =>
          loadCodexModels({ refresh: true })).catch(() => {});
      }
      if (forkSource && error.code === "PROVIDER_RPC_TIMEOUT" && error.remoteDisposition === "unknown") {
        const seconds = Number.isFinite(error.timeoutMs) ? `（${Math.ceil(error.timeoutMs / 1000)} 秒）` : "";
        error.message = `复制会话历史等待超时${seconds}，Codex 可能仍在创建分支，远端结果尚未确认；未自动重试。`;
      }
      throw error;
    }
    if (forkSource) {
      try {
        const actualCwd = started.cwd ?? started.thread?.cwd;
        if (!actualCwd || resolve(actualCwd) !== resolve(input.cwd)) {
          throw Object.assign(new Error("Codex 分支未绑定到新工作区。"), { code: "FORK_CWD_MISMATCH" });
        }
        if (!started.thread?.id) {
          throw Object.assign(new Error("Codex 分支返回的会话标识无效。"), { code: "FORK_IDENTITY_UNVERIFIED" });
        }
        await codexRuntime.clearThreadGoal(started.thread.id);
      }
      catch (error) {
        if (started.thread?.id) await codexRuntime.archiveThread(started.thread.id).catch(() => {});
        throw error;
      }
    }
    const session = withCodexSessionPermissions({
      ...mapCodexThreadToSession({
        ...started.thread,
        preview: input.title,
        name: input.title,
        cwd: input.cwd,
        updatedAt: Date.now() / 1000,
        status: "complete",
        source: "corptie",
        currentModel: runtime.model ?? started.model ?? null,
        currentReasoningLevel: runtime.reasoningLevel ?? started.reasoningEffort ?? null,
        activeTurnId: null
      }),
      title: input.title,
      status: "complete",
      progress: 1,
      summary: "Codex is ready.",
      activityStatus: null,
      capabilities: {
        ...codexAppServerSessionCapabilities(),
        canInterrupt: false
      }
    }, permissions);
    return session;
  } finally {
    if (activeCodexThreadCreation?.creationId === creationId) activeCodexThreadCreation = null;
  }
}

  return {
    create: (input = {}, forkSource = null, runtimeWarmup) => queue.run(() =>
      measureCurrentStartup("codex.create-after-queue", () => createCodexProviderSessionNow(input, forkSource, runtimeWarmup)))
  };
}

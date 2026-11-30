import { tmpdir } from "node:os";
import { acpPromptContent, openAcpConversation } from "./acpConversation.mjs";
import { normalizeClaudeProviderError, claudeSecretValues } from "../agent-provider/providers/claudeProviderConfiguration.mjs";

export async function runClaudeBackgroundPrompt(input = {}, { environment, executable, connectionOptions, connect }) {
  const policy = input.executionPolicy ?? "legacy";
  if (!["legacy", "no-tools"].includes(policy) || (policy === "no-tools" && (input.permissionProfile ?? "read-only") !== "read-only")) {
    throw Object.assign(new Error("Unsupported background execution policy."), { code: "CAPABILITY_UNSUPPORTED" });
  }
  const timeoutMs = input.timeoutMs ?? 120_000;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(Object.assign(new Error("Background model call timed out."), {
    code: "BACKGROUND_TIMEOUT", phase: "wait_completion", timeoutMs
  })), timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const cwd = input.cwd ?? tmpdir();
  const env = environment();
  let session;
  let text = "";
  try {
    signal.throwIfAborted();
    const options = { ...connectionOptions?.(), persistSession: false, maxTurns: input.maxTurns ?? 1,
      ...(input.maxBudgetUsd ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      ...(policy === "no-tools" ? { tools: [], strictMcpConfig: true, settingSources: [], plugins: [], agents: {}, hooks: {} } : {}) };
    session = await openAcpConversation({ providerId: "claude-sdk", executable: executable?.(), cwd, env, signal,
      onPermission: () => ({ outcome: { outcome: "cancelled" } }),
      onUpdate(update) {
        if (!signal.aborted && update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          text += update.content.text;
          input.onText?.(text);
        }
      }
    }, { cwd, metadata: { claudeCode: { options } }, systemPrompt: input.developerInstructions
      ? { mode: "override", content: [{ type: "text", text: input.developerInstructions }] } : undefined }, connect);
    signal.throwIfAborted();
    await session.setMode("plan");
    if (input.model) await session.configure("model", input.model);
    const result = await session.prompt(await acpPromptContent(input.prompt, input.images));
    signal.throwIfAborted();
    if (result.stopReason !== "end_turn") throw new Error("Claude background request stopped: " + result.stopReason);
    return { text };
  } catch (error) {
    signal.throwIfAborted();
    throw normalizeClaudeProviderError(error, { secretValues: claudeSecretValues(env) });
  } finally {
    clearTimeout(deadline);
    session?.close();
  }
}

import { acpContentText } from "../../adapters/acpTimeline.mjs";
import { randomUUID } from "node:crypto";
import { logError } from "../../utils/errorDiagnostics.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAcpConversation } from "../../adapters/acpConversation.mjs";
import { CallbackAgentProvider } from "../callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../contracts.mjs";

export function createNativeAcpProvider({ id, displayName, executable, args, env = process.env, ingest }) {
  const sessions = new Map();
  const launch = { providerId: id, executable, launchArgs: args, env,
    onPermission: () => ({ outcome: { outcome: "cancelled" } }) };
  return new CallbackAgentProvider({
    id, displayName, transport: "acp",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONNECTION_TEST, AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
      AGENT_PROVIDER_CAPABILITIES.SESSION_WORKTREE_PROCESSES, AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT]
  }, {
    async createSession(input) {
      const state = { turn: null };
      const session = await openAcpConversation({ ...launch, cwd: input.cwd,
        onDisconnect: () => sessions.delete(state.session?.id),
        onUpdate(update) {
          if (state.turn && update.sessionUpdate === "agent_message_chunk" && acpContentText(update.content)) {
            state.turn.text += acpContentText(update.content);
          }
        }
      }, { cwd: input.cwd });
      state.session = session;
      sessions.set(session.id, state);
      return { id: id + ":" + session.id, title: input.title || displayName, status: "idle",
        sessionKind: input.sessionKind, updatedAt: new Date().toISOString(),
        external: { provider: id, source: id, sessionId: session.id, threadId: session.id, cwd: input.cwd } };
    },
    async send(reference, message, context = {}) {
      const state = sessions.get(reference.providerSessionId);
      if (!state) throw new Error(displayName + " Session disconnected");
      if (state.turn) throw new Error(displayName + " Session busy");
      const turn = { id: context.idempotencyKey || randomUUID(), text: "" };
      state.turn = turn;
      const prompt = [context.sessionContext?.prompt, message].filter(Boolean).join("\n\n");
      const finish = async () => {
        let terminal = "turn.completed";
        let error;
        try {
          const result = await state.session.prompt([{ type: "text", text: prompt }]);
          if (result.stopReason === "cancelled") terminal = "turn.cancelled";
          else if (result.stopReason !== "end_turn") {
            terminal = "turn.failed";
            error = "ACP: " + result.stopReason;
          }
          if (turn.text) {
            const item = { id: turn.id + ":answer", turnId: turn.id, type: "agentMessage", text: turn.text, status: "completed" };
            await ingest(reference, { turnId: turn.id, type: "assistant.message.completed", itemId: item.id, payload: { item } });
          }
        } catch (cause) { terminal = "turn.failed"; error = cause.message; }
        try { await ingest(reference, { turnId: turn.id, type: terminal, payload: { error } }); }
        finally { state.turn = null; }
      };
      void finish().catch(error => logError("provider.acp.turn", error, { providerId: id }));
      return { queued: true, delivery: "accepted", turnId: turn.id, turn: { id: turn.id } };
    },
    async interrupt(reference, context) {
      const state = sessions.get(reference.providerSessionId);
      if (state?.turn && (!context?.expectedExecution?.turnId || context.expectedExecution.turnId === state.turn.id)) {
        await state.session.cancel();
      }
    },
    async worktreeProcesses(reference, { path, release }) {
      const id = reference.providerSessionId;
      const state = sessions.get(id);
      const pids = await state?.session.managedProcesses?.(path) ?? [];
      if (!state || sessions.get(id) !== state || state.turn) return [];
      if (release && pids.length) {
        sessions.delete(id);
        await state.session.close();
      }
      return pids;
    },
    async disconnectSession(reference) {
      const state = sessions.get(reference.providerSessionId);
      sessions.delete(reference.providerSessionId);
      await state?.session.close();
    },
    async testConnection() {
      const cwd = await mkdtemp(join(tmpdir(), "corptie-agy-"));
      let session;
      let reply = "";
      try {
        session = await openAcpConversation({
          ...launch, cwd,
          signal: AbortSignal.timeout(30_000),
          onPermission: () => ({ outcome: { outcome: "cancelled" } }),
          onUpdate(update) {
            if (update.sessionUpdate === "agent_message_chunk" && acpContentText(update.content)) {
              reply += acpContentText(update.content);
            }
          }
        }, { cwd });
        const result = await session.prompt([{ type: "text", text: "Reply with OK. Do not use tools." }]);
        if (result.stopReason !== "end_turn" || !reply.trim()) throw new Error(displayName + " 未返回完整回复。");
        return { ok: true, provider: id };
      } catch (error) {
        if (error.code === "ENOENT" && error.path === executable) {
          throw Object.assign(new Error("找不到 " + displayName + " CLI，请检查 " + executable + " 和 PATH。", { cause: error }), {
            code: id.toUpperCase() + "_CLI_NOT_FOUND"
          });
        }
        throw error;
      } finally {
        try { await session?.close(); }
        finally { await rm(cwd, { recursive: true, force: true }); }
      }
    }
  });
}

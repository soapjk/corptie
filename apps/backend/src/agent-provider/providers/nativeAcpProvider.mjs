import { acpContentText } from "../../adapters/acpTimeline.mjs";
import { acpTurnUsage } from "../../adapters/turnTokenUsage.mjs";
import { randomUUID } from "node:crypto";
import { logError } from "../../utils/errorDiagnostics.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultWorkspacePath } from "../../utils/workspacePaths.mjs";
import { acpMcpServers, openAcpConversation } from "../../adapters/acpConversation.mjs";
import { CallbackAgentProvider } from "../callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../contracts.mjs";

export function createNativeAcpProvider({ id, displayName, executable, args, env = process.env, listModels, attachTools, readProviderWorkspaceProof, ingest, publishLive }) {
  const sessions = new Map();
  const toolSchemaCapabilities = { generatedMcpRefresh: true, restrictedGateway: true,
    bindingReplacement: false, definitionMetadataRefresh: "runtime", capabilityRevision: id + ":generated-mcp:1" };
  const launch = async override => ({ providerId: id, executable: override ?? (typeof executable === "function" ? executable() : executable),
    launchArgs: args, env: typeof env === "function" ? await env() : env,
    onPermission: () => ({ outcome: { outcome: "cancelled" } }) });
  async function attach(input, sessionId) {
    const cwd = input.cwd || defaultWorkspacePath();
    const attachment = input.toolHost?.providerAttachment;
    const mcpServers = acpMcpServers(attachment?.mcpServers);
    const state = { turn: null, attachment, mcpServers };
    const session = await openAcpConversation({ ...await launch(), cwd,
      onDisconnect: () => { if (sessions.get(state.session?.id) === state) sessions.delete(state.session.id); },
      onUpdate(update) {
        if (state.turn && update.sessionUpdate === "agent_message_chunk" && acpContentText(update.content)) {
          const turn = state.turn;
          turn.text += acpContentText(update.content);
          const itemId = turn.id + ":answer";
          publishLive?.(turn.reference, { turnId: turn.id, type: "assistant.message.delta", itemId,
            payload: {item: {id: itemId, turnId: turn.id, type: "agentMessage", text: turn.text, status: "streaming"}} });
        }
      }
    }, { cwd, sessionId, mcpServers });
    try { if (input.model) await session.configure("model", input.model); }
    catch (error) { await session.close(); throw error; }
    state.session = session;
    sessions.set(session.id, state);
    const currentModel = input.model ?? session.setup.configOptions?.find(option => option.category === "model")?.currentValue ?? session.setup.models?.currentModelId;
    state.record = { id: id + ":" + session.id, title: input.title || displayName, status: "idle",
      sessionKind: input.sessionKind, updatedAt: new Date().toISOString(),
      external: { currentModel, provider: id, source: id, sessionId: session.id, threadId: session.id, cwd } };
    return state.record;
  }
  return new CallbackAgentProvider({
    id, displayName, transport: "acp",
    ...(attachTools && { metadata: { toolSchemaCapabilities } }),
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      ...(attachTools ? [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH] : []),
      ...(readProviderWorkspaceProof ? [AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND] : []),
      ...(listModels ? [AGENT_PROVIDER_CAPABILITIES.MODEL_LIST, AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH] : []),
      AGENT_PROVIDER_CAPABILITIES.CONNECTION_TEST, AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
      AGENT_PROVIDER_CAPABILITIES.SESSION_WORKTREE_PROCESSES, AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT]
  }, {
    createSession: input => attach(input),
    ...(attachTools && { attachTools, probeToolSchemaCapabilities: () => toolSchemaCapabilities }),
    async resumeSession(reference, context = {}) {
      const existing = sessions.get(reference.providerSessionId);
      if (existing) {
        const attachment = context.toolHost?.providerAttachment;
        if (!context.retryToolRefresh && (!attachment || JSON.stringify(existing.mcpServers) === JSON.stringify(acpMcpServers(attachment.mcpServers)))) {
          if (attachment) existing.attachment = attachment;
          return existing.record;
        }
        if (existing.turn) throw new Error(displayName + " Session busy");
        sessions.delete(reference.providerSessionId);
        await existing.session.close();
      }
      const stored = reference.metadata?.session;
      return attach({ toolHost: context.toolHost, cwd: stored?.external?.cwd ?? stored?.cwd, title: stored?.title,
        model: stored?.external?.currentModel }, reference.providerSessionId);
    },
    ...(listModels && { listModels, async switchModel(reference, model) {
      const state = sessions.get(reference.providerSessionId);
      if (!state) throw new Error(displayName + " Session disconnected");
      await state.session.configure("model", model);
      state.record.external.currentModel = model;
      return state.record;
    } }),
    ...(readProviderWorkspaceProof && { bindWorkspace: readProviderWorkspaceProof, inspectWorkspaceBinding: readProviderWorkspaceProof }),
    async send(reference, message, context = {}) {
      const state = sessions.get(reference.providerSessionId);
      if (!state) throw new Error(displayName + " Session disconnected");
      if (state.turn) throw new Error(displayName + " Session busy");
      const turn = { id: context.idempotencyKey || randomUUID(), text: "", reference };
      state.turn = turn;
      const prompt = [state.attachment?.instructions, context.sessionContext?.prompt, message].filter(Boolean).join("\n\n");
      const finish = async () => {
        let terminal = "turn.completed";
        let error;
        let turnUsage = {};
        try {
          const result = await state.session.prompt([{ type: "text", text: prompt }]);
          turnUsage = acpTurnUsage(result.usage);
          if (result.stopReason === "cancelled") terminal = "turn.cancelled";
          else if (result.stopReason !== "end_turn") {
            terminal = "turn.failed";
            error = "ACP: " + result.stopReason;
          }
        } catch (cause) { terminal = "turn.failed"; error = cause.message; }
        const event = { turnId: turn.id, type: terminal, turnUsage, payload: { error } };
        state.turn = null;
        const item = { id: turn.id + ":answer", turnId: turn.id, type: "agentMessage", text: turn.text,
          status: "completed", ...(terminal === "turn.completed" && { presentationRole: "final_answer" }) };
        const answer = turn.text && { turnId: turn.id, type: "assistant.message.completed", itemId: item.id, payload: { item } };
        const pendingAnswer = answer && publishLive?.(reference, answer);
        const pendingEnd = publishLive?.(reference, event);
        // Keep transcript writes ordered even when the next prompt starts immediately.
        const persist = async () => {
          try { if (answer) await ingest(reference, answer, pendingAnswer); }
          finally { await ingest(reference, event, pendingEnd); }
        };
        state.persistence = (state.persistence ?? Promise.resolve()).catch(() => {}).then(persist);
        await state.persistence;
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
    testConnection: () => probeConnection(),
    probeSetupConnection: probeConnection
  });

  async function probeConnection(options = {}) {
    const connection = await launch(options.executable);
    const cwd = await mkdtemp(join(tmpdir(), "corptie-agy-"));
    let session;
    let reply = "";
    try {
      session = await openAcpConversation({
        ...connection, cwd,
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]),
        onPermission: () => ({ outcome: { outcome: "cancelled" } }),
        onUpdate(update) {
          if (update.sessionUpdate === "agent_message_chunk" && acpContentText(update.content)) {
            reply += acpContentText(update.content);
          }
        }
      }, { cwd });
      if (options.model) await session.configure("model", options.model);
      const result = await session.prompt([{ type: "text", text: "Reply with OK. Do not use tools." }]);
      if (result.stopReason !== "end_turn" || !reply.trim()) throw new Error(displayName + " 未返回完整回复。");
      return { ok: true, provider: id };
    } catch (error) {
      if (error.code === "ENOENT" && error.path === connection.executable) {
        throw Object.assign(new Error("找不到 " + displayName + " CLI，请检查 " + connection.executable + " 和 PATH。", { cause: error }), {
          code: id.toUpperCase() + "_CLI_NOT_FOUND"
        });
      }
      throw error;
    } finally {
      try { await session?.close(); }
      finally { await rm(cwd, { recursive: true, force: true }); }
    }
  }
}

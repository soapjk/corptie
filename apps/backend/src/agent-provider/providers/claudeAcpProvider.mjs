import { CallbackAgentProvider } from "../callbackAgentProvider.mjs";
import {
  AGENT_PROVIDER_CAPABILITIES,
  AGENT_PROVIDER_HEARTBEAT_RELIABILITY
} from "../contracts.mjs";
import { validateClaudeProviderConfiguration } from "./claudeProviderConfiguration.mjs";
import { createReadinessRuntimeEpoch } from "../readinessRuntimeEpoch.mjs";

export const CLAUDE_ACP_PROVIDER_ID = "claude-sdk";
export const CLAUDE_TOOL_SCHEMA_CAPABILITIES = Object.freeze({
  bootstrapAttach: false,
  appendInPlace: false,
  replaceAtTurnBoundary: false,
  generatedMcpRefresh: true,
  restrictedGateway: true,
  bindingReplacement: false,
  definitionMetadataRefresh: "runtime",
  capabilityRevision: "claude-acp:generated-mcp:1"
});
const CORPTIE_OWNED_CLAUDE_WORKSPACE_TOOLS = Object.freeze([
  "EnterWorktree",
  "ExitWorktree"
]);

export function createClaudeAcpProvider(manager, options = {}) {
  if (!manager) throw new TypeError("Claude ACP Provider requires a manager.");
  if (typeof manager.structuredPlanEvents === "boolean"
    && manager.structuredPlanEvents !== (options.structuredPlanEvents !== false)) {
    throw new TypeError("Claude plan-event declaration must match its Adapter configuration.");
  }
  const readinessEpoch = createReadinessRuntimeEpoch(reference => {
    const session = typeof manager.get === "function" ? manager.get(reference.providerSessionId) : null;
    return { object: session?.query, state: session?.query ? "ready" : "absent" };
  });
  return new CallbackAgentProvider({
    id: CLAUDE_ACP_PROVIDER_ID,
    displayName: "Claude Code",
    transport: "acp",
    aliases: ["claude", "claude-code", "claude_code"],
    runtime: { lifecycle: "managed" },
    configuration: {
      fields: [
        {
          id: "apiKey",
          type: "secret",
          label: "Anthropic API Key",
          required: false,
          environmentVariable: "ANTHROPIC_API_KEY",
          persisted: false
        },
        { id: "model", type: "string", label: "Model", required: false, environmentVariable: "ANTHROPIC_MODEL" },
        { id: "timeoutMs", type: "integer", label: "Connection timeout (ms)", required: false, defaultValue: "15000" },
        { id: "maxTurns", type: "integer", label: "Maximum turns", required: false, defaultValue: "1" },
        { id: "maxBudgetUsd", type: "number", label: "Maximum budget (USD)", required: false }
      ]
    },
    metadata: {
      computerUse: { supported: true, experimental: true, reason: "", transport: "session-mcp", nativeImages: true },
      sessionContextDelivery: { mode: "append", maxDeltaTurns: 32 },
      bindingReadiness: { version: 1, reconciliation: "unsupported", runtimeEpoch: true },
      backgroundPermissionProfiles: ["read-only"],
      backgroundExecutionPolicies: ["no-tools"],
      backgroundImages: true, backgroundTextUpdates: true,
      turnLiveness: {
        heartbeat: AGENT_PROVIDER_HEARTBEAT_RELIABILITY.BEST_EFFORT,
        supportsStatusProbe: false,
        // The ACP agent owns upstream model retries.
        managesConnectionRetries: true
      },
      toolSchemaCapabilities: CLAUDE_TOOL_SCHEMA_CAPABILITIES,
      sessionRecovery: {
        revision: "claude-acp:session-recovery:1",
        capabilities: [
          "explicit_replay", "system_context_injection", "tool_result_history", "max_context_estimation"
        ],
        maxContextTokens: 200_000
      }
    },
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      ...(typeof manager.readTurnsForReconciliation === "function" ? [AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE] : []),
      ...(typeof manager.fork === "function" ? [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK] : []),
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_WORKTREE_PROCESSES, AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RENAME,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_IMAGE,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_CLEAR,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_APPROVE,
      ...(typeof manager.respondToUserInput === "function" ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_USER_INPUT] : []),
      ...(options.structuredPlanEvents !== false
        ? [AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS] : []),
      AGENT_PROVIDER_CAPABILITIES.CONFIGURATION_VALIDATE,
      AGENT_PROVIDER_CAPABILITIES.CONNECTION_TEST,
      ...(typeof options.listModels === "function" ? [AGENT_PROVIDER_CAPABILITIES.MODEL_LIST] : []),
      AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH,
      AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH,
      AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE,
      ...(typeof options.prepareWorkspaceTransition === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.WORKSPACE_TRANSITION]
        : []),
      ...(typeof options.bindWorkspace === "function" && typeof options.inspectWorkspaceBinding === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND]
        : []),
      ...(typeof options.attachTools === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH]
        : []),
      AGENT_PROVIDER_CAPABILITIES.SKILL_LAZY_LOAD,
      AGENT_PROVIDER_CAPABILITIES.SKILL_MCP_DEPENDENCIES,
      AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_READ,
      AGENT_PROVIDER_CAPABILITIES.SESSION_USAGE_READ,
      AGENT_PROVIDER_CAPABILITIES.BACKGROUND_PROMPT
    ]
  }, {
    ...(typeof options.prepareSessionInput === "function"
      ? { prepareSessionInput: options.prepareSessionInput }
      : {}),
    ...(typeof manager.readTurnsForReconciliation === "function" ? {
      readTurnsForReconciliation: reference => manager.readTurnsForReconciliation(reference)
    } : {}),
    createSession: (input) => manager.start(input),
    ...(typeof manager.fork === "function" ? {
      forkSession: (input, context) => manager.fork(input, context),
      validateForkPoint: ({ point }) => {
        if (!point.providerMessageId) throw Object.assign(
          new Error("这条 Claude 历史回复未记录原生消息位置，暂不能精确分叉；更新后的新回复支持此功能。"),
          { code: "FORK_POINT_UNAVAILABLE", statusCode: 409 });
      }
    } : {}),
    resumeSession: (reference, context = {}) => manager.reconnect(reference.providerSessionId, {
      ...(context.resumeBindingId ? { storedSession: reference.metadata.session, bindingId: context.resumeBindingId } : {}),
      runtimeOptions: context.toolHost?.providerAttachment
    }),
    readinessEpoch,
    probeBinding: async (reference, context = {}) => {
      if (context.reconcileOnly === true) return { ready: false, reasonCode: "PROVIDER_RECONCILIATION_UNSUPPORTED" };
      const result = await manager.probeBinding(reference.providerSessionId);
      return { ...result, runtimeEpoch: readinessEpoch(reference) };
    },
    deleteSession: (reference) => manager.delete(reference.providerSessionId, reference),
    worktreeProcesses: (reference, options) => manager.worktreeProcesses(reference.providerSessionId, options),
    disconnectSession: (reference) => manager.disconnect(reference.providerSessionId),
    renameSession: (reference, title) => manager.rename(reference.providerSessionId, title),
    send: (reference, message, context = {}) => manager.send(reference.providerSessionId, message, {
      ...(context.source && typeof context.source === "object" ? context.source : {}),
      ...(context.assertDispatchCurrent && { assertDispatchCurrent: context.assertDispatchCurrent }),
      publishedToolOptions: context.publishedToolOptions,
      delegatedWorktrees: context.sessionContext?.delegatedWorktrees,
      contextPrompt: context.sessionContext?.prompt ?? null,
      localVisibility: "status_only"
    }),
    clearConversation: (reference) => manager.clear(reference.providerSessionId),
    interrupt: (reference, context) => manager.interrupt(reference.providerSessionId, context?.expectedExecution?.turnId),
    interruptApprovalTurns: () => manager.interruptApprovalTurns(),
    respondToApproval: (reference, approval) => manager.respondToChoice(reference.providerSessionId, approval),
    ...(typeof manager.respondToUserInput === "function" ? {
      respondToUserInput: (reference, input) => manager.respondToUserInput(reference.providerSessionId, input)
    } : {}),
    validateConfiguration: (configuration) => validateClaudeProviderConfiguration(configuration, {
      environment: options.environment?.() ?? process.env
    }),
    testConnection: (configuration) => manager.testConnection(configuration),
    ...(typeof options.listModels === "function" ? { listModels: options.listModels } : {}),
    switchModel: (reference, modelId) => manager.switchModel(reference.providerSessionId, modelId),
    switchReasoning: (reference, reasoningLevel) => manager.switchReasoning(reference.providerSessionId, reasoningLevel),
    updatePermissions: (reference, permissions, context) =>
      manager.updatePermissions(reference.providerSessionId, permissions, context.commitPermissions),
    ...(typeof options.prepareWorkspaceTransition === "function"
      ? { prepareWorkspaceTransition: options.prepareWorkspaceTransition }
      : {}),
    ...(typeof options.bindWorkspace === "function" ? { bindWorkspace: options.bindWorkspace } : {}),
    ...(typeof options.inspectWorkspaceBinding === "function"
      ? { inspectWorkspaceBinding: options.inspectWorkspaceBinding }
      : {}),
    ...(typeof options.attachTools === "function"
      ? { attachTools: options.attachTools }
      : {}),
    readAccountUsage: (reference) => manager.readAccountUsage(reference.providerSessionId),
    readSessionUsage: (reference) => manager.readSessionUsage(reference.providerSessionId),
    runBackgroundPrompt: (input) => manager.runBackgroundPrompt(input),
    probeToolSchemaCapabilities: options.probeToolSchemaCapabilities
      ?? (() => CLAUDE_TOOL_SCHEMA_CAPABILITIES),
    ...(typeof options.applyToolPlanAtTurnBoundary === "function"
      ? { applyToolPlanAtTurnBoundary: options.applyToolPlanAtTurnBoundary }
      : {})
  });
}

export function claudeToolHostAttachment(attachment, providerOptions = {}) {
  if (!attachment?.actorId || !Array.isArray(attachment?.tools)) {
    throw new TypeError("Claude Tool Host attachment requires an actor id and tool catalog.");
  }
  const skillMcpServers = Object.fromEntries(Object.entries(attachment.mcpServers ?? {}).map(([name, server]) => [
    name,
    { type: server.type ?? (server.url ? "http" : "stdio"), ...server }
  ]));
  const configuredMcpServers = providerOptions.mcpServers ?? {};
  const conflict = Object.keys(skillMcpServers)
    .find((name) => Object.prototype.hasOwnProperty.call(configuredMcpServers, name));
  if (conflict) {
    const error = new Error(`MCP server name conflicts with an existing Provider server: ${conflict}`);
    error.code = "MCP_SERVER_NAME_CONFLICT";
    throw error;
  }
  return {
    actorId: attachment.actorId,
    mcpServers: { ...configuredMcpServers, ...skillMcpServers },
    // Provider-native plugins are intentionally absent: Skills reach every
    // Provider through the Corptie gateway, so there is nothing to attach here.
    skills: providerOptions.skills ?? "all",
    settingSources: providerOptions.settingSources ?? ["user", "project", "local"],
    systemPrompt: providerOptions.systemPrompt ?? undefined,
    disallowedTools: [
      ...new Set([
        ...CORPTIE_OWNED_CLAUDE_WORKSPACE_TOOLS,
        ...(Array.isArray(providerOptions.disallowedTools) ? providerOptions.disallowedTools : [])
      ])
    ]
  };
}

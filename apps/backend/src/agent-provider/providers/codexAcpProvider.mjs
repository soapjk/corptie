import { CallbackAgentProvider } from "../callbackAgentProvider.mjs";
import {
  AGENT_PROVIDER_CAPABILITIES,
  AGENT_PROVIDER_HEARTBEAT_RELIABILITY
} from "../contracts.mjs";

export const CODEX_ACP_PROVIDER_ID = "codex-app-server";
export const CODEX_TOOL_SCHEMA_CAPABILITIES = Object.freeze({
  bootstrapAttach: false,
  appendInPlace: false,
  replaceAtTurnBoundary: false,
  generatedMcpRefresh: true,
  restrictedGateway: true,
  bindingReplacement: false,
  definitionMetadataRefresh: "runtime",
  capabilityRevision: "codex-acp:generated-mcp:1"
});

export function createCodexAcpProvider(operations, options = {}) {
  return new CallbackAgentProvider({
    id: CODEX_ACP_PROVIDER_ID,
    displayName: "Codex",
    transport: "acp",
    aliases: ["codex"],
    runtime: { lifecycle: "managed" },
    metadata: {
      computerUse: { supported: true, experimental: true, reason: "", transport: "session-mcp", nativeImages: true },
      ...(options.metadata ?? {}),
      sessionContextDelivery: { mode: "append", maxDeltaTurns: 32 },
      bindingReadiness: { version: 1, reconciliation: typeof operations.readinessEpoch === "function"
        ? "local-proof" : "unsupported", runtimeEpoch: typeof operations.readinessEpoch === "function" },
      conversationCommands: ["goal", "compact", "review"],
      backgroundExecutionPolicies: ["no-tools"],
      backgroundImages: true, backgroundTextUpdates: true,
      turnLiveness: {
        heartbeat: AGENT_PROVIDER_HEARTBEAT_RELIABILITY.UNAVAILABLE,
        supportsStatusProbe: typeof operations.probeTurnExecution === "function",
        // The ACP agent owns upstream model retries.
        managesConnectionRetries: true
      },
      toolSchemaCapabilities: CODEX_TOOL_SCHEMA_CAPABILITIES,
      sessionRecovery: {
        revision: "codex-acp:session-recovery:1",
        capabilities: [
          "explicit_replay", "system_context_injection", "tool_result_history", "max_context_estimation"
        ],
        maxContextTokens: 128_000
      }
    },
    capabilities: options.capabilities ?? [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      ...(typeof operations.warmSessionRuntime === "function" ? [AGENT_PROVIDER_CAPABILITIES.SESSION_RUNTIME_WARMUP] : []),
      ...(typeof operations.forkSession === "function" ? [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK] : []),
      ...(typeof operations.forkSession === "function" ? [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY] : []),
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART,
      ...(typeof operations.worktreeProcesses === "function" ? [AGENT_PROVIDER_CAPABILITIES.SESSION_WORKTREE_PROCESSES] : []),
      ...(typeof operations.disconnectSession === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT]
        : []),
      AGENT_PROVIDER_CAPABILITIES.SESSION_RENAME,
      AGENT_PROVIDER_CAPABILITIES.SESSION_EXECUTION_PREPARE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE,
      ...(typeof operations.readTurnsForReconciliation === "function" ? [AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE] : []),
      ...(typeof operations.probeTurnExecution === "function" ? [AGENT_PROVIDER_CAPABILITIES.TURN_EXECUTION_PROBE] : []),
      AGENT_PROVIDER_CAPABILITIES.SESSION_RECOVERY_STABILIZE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_FAILED_BINDING_RECOVERY,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
      ...(typeof operations.executeCommand === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_COMMAND] : []),
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_IMAGE,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_AUDIO,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_CLEAR,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_APPROVE,
      AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS,
      ...(typeof operations.respondToUserInput === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_USER_INPUT] : []),
      AGENT_PROVIDER_CAPABILITIES.MODEL_LIST,
      AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH,
      AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH,
      ...(typeof operations.switchServiceTier === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH] : []),
      AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE,
      AGENT_PROVIDER_CAPABILITIES.WORKSPACE_TRANSITION,
      ...(typeof operations.bindWorkspace === "function" && typeof operations.inspectWorkspaceBinding === "function"
        ? [AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND]
        : []),
      AGENT_PROVIDER_CAPABILITIES.BACKGROUND_PROMPT,
      ...(typeof operations.accountUsageScope === "function" ? [AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_SCOPE] : []),
      ...(typeof operations.readAccountQuotaOverview === "function" ? [AGENT_PROVIDER_CAPABILITIES.ACCOUNT_QUOTA_OVERVIEW_READ] : []),
      AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_READ,
      AGENT_PROVIDER_CAPABILITIES.SESSION_USAGE_READ,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH,
      AGENT_PROVIDER_CAPABILITIES.SKILL_LAZY_LOAD,
      AGENT_PROVIDER_CAPABILITIES.SKILL_MCP_DEPENDENCIES,
      AGENT_PROVIDER_CAPABILITIES.TURN_CHANGES_MANAGE
    ]
  }, {
    ...operations,
    probeToolSchemaCapabilities: operations.probeToolSchemaCapabilities
      ?? (() => CODEX_TOOL_SCHEMA_CAPABILITIES)
  });
}

export function codexToolHostAttachment(attachment, providerOptions = {}) {
  if (!attachment?.actorId || !Array.isArray(attachment?.tools)) {
    throw new TypeError("Codex Tool Host attachment requires an actor id and tool catalog.");
  }
  const skillMcpServers = Object.fromEntries(Object.entries(attachment.mcpServers ?? {}).map(([name, server]) => [
    name,
    codexMcpServer(server)
  ]));
  const configuredMcpServers = providerOptions.config?.mcp_servers ?? {};
  assertNoMcpServerConflicts(configuredMcpServers, skillMcpServers);
  return {
    ...providerOptions,
    config: {
      ...(providerOptions.config ?? {}),
      mcp_servers: { ...configuredMcpServers, ...skillMcpServers }
    },
    dynamicToolAgentId: attachment.actorId,
    dynamicToolMetadata: attachment.metadata ?? null
  };
}

function codexMcpServer(server = {}) {
  const result = { ...server };
  result.type ??= server.url ? "http" : "stdio";
  return result;
}

function assertNoMcpServerConflicts(existing, incoming) {
  const conflict = Object.keys(incoming).find((name) => Object.prototype.hasOwnProperty.call(existing, name));
  if (!conflict) return;
  const error = new Error(`MCP server name conflicts with an existing Provider server: ${conflict}`);
  error.code = "MCP_SERVER_NAME_CONFLICT";
  throw error;
}

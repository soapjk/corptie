import { codexCollaborationFeatures } from "../../adapters/collaborationProviderOptions.mjs";
import { createNativeAcpProvider } from "../providers/nativeAcpProvider.mjs";
import { nativeAcpAgents } from "../providers/antigravityProvider.mjs";
import { createAgentProviderRuntimeRegistry } from "./agentProviderBootstrap.mjs";
import { mapCodexThreadToLegacyTimelineItems } from "../../adapters/codexThreadProjection.mjs";
import { createOpenClackyProvider } from "../providers/openClackyProvider.mjs";

export function createProviderRuntimeRegistryComposition({
  antigravityCommand, antigravityEnvironment, loadAntigravityModels, ingestNativeAcpEvent, publishNativeAcpEvent, readProviderWorkspaceProof,
  store, claudeProviderRuntime, codexRuntime, openClackyManager,
  openClackyToolHostAttachment, applyOpenClackyToolPlanAtTurnBoundary,
  switchOpenClackyProviderWorkspace, prepareCodexProviderSessionInput,
  createCodexProviderSession, resolvedNewCodexRuntimeConfig, forkCodexSession, resumeCodexProviderSession,
  probeCodexProviderBinding, prepareCodexProviderExecution,
  stabilizeCodexRecoverySession, deleteCodexProviderSession,
  restartCodexProviderSession, renameCodexProviderSession, loadCodexModels,
  sendCodexProviderMessage, clearCodexAppServerSession,
  interruptCodexProviderSession, respondCodexProviderApproval,
  respondCodexProviderUserInput, manageCodexTurnChanges,
  updateCodexProviderConfiguration, updateCodexProviderPermissions,
  readCodexProviderAccountUsage, readCodexProviderSessionUsage, readCodexQuotaOverview,
  switchCodexProviderWorkspace, codexToolHostAttachment,
  withProjectChatCodexContext, collaborationProviderRuntimeOptionsWithAgentContext
}) {
  const openClackyProvider = createOpenClackyProvider(openClackyManager, {
    attachTools: async (attachment) => openClackyToolHostAttachment(attachment),
    applyToolPlanAtTurnBoundary: applyOpenClackyToolPlanAtTurnBoundary,
    prepareWorkspaceTransition: (reference, input = {}) => switchOpenClackyProviderWorkspace(reference, input),
    readSessionUsage: async (reference) => (await store.getSessionContextUsage(reference.sessionId))?.context ?? null,
    bindWorkspace: (input) => readProviderWorkspaceProof(input),
    inspectWorkspaceBinding: (input) => readProviderWorkspaceProof(input)
  });
  async function selectCodexTurnConfiguration(reference, settings, selection) {
    await codexRuntime.configureNextTurn(reference.providerSessionId, settings,
      reference.metadata?.session?.status, () => prepareCodexProviderExecution(reference));
    return updateCodexProviderConfiguration(reference, selection);
  }
  return createAgentProviderRuntimeRegistry({
    claudeProvider: claudeProviderRuntime,
    codexOperations: {
      ...(typeof codexRuntime.readThreadForLegacyHistoryRepair === "function" ? {
        async readTurnsForReconciliation(reference) {
          const { thread } = await codexRuntime.readThreadForLegacyHistoryRepair(reference.providerSessionId);
          return { items: mapCodexThreadToLegacyTimelineItems(thread) };
        }
      } : {}),
      prepareSessionInput: prepareCodexProviderSessionInput,
      async warmSessionRuntime(input) {
        const { cwd, signal } = input;
        const effort = input.reasoningLevel || (await resolvedNewCodexRuntimeConfig(input)).reasoningLevel;
        return codexRuntime.warmSessionRuntime({ cwd, signal, config: {
          features: codexCollaborationFeatures, ...(effort ? { model_reasoning_effort: effort } : {})
        } });
      },
      createSession: createCodexProviderSession,
      forkSession: forkCodexSession,
      resumeSession: resumeCodexProviderSession,
      probeBinding: probeCodexProviderBinding,
      accountSwitchReadiness: threadId => codexRuntime.accountSwitchReadiness?.(threadId),
      readinessEpoch: reference => codexRuntime.readinessRuntimeEpoch(reference.providerSessionId),
      ...(typeof codexRuntime.probeTurnExecution === "function" ? {
        probeTurnExecution: (reference, turnId, missing) => codexRuntime.probeTurnExecution(
          reference.providerSessionId, turnId, missing, reference.metadata?.nativeTurnId)
      } : {}),
      prepareExecution: prepareCodexProviderExecution,
      stabilizeRecoverySession: stabilizeCodexRecoverySession,
      deleteSession: deleteCodexProviderSession,
      worktreeProcesses: (reference, options) => codexRuntime.worktreeProcesses(reference.providerSessionId, options),
      disconnectSession: (reference) => codexRuntime.archiveThread(reference.providerSessionId),
      restartSession: restartCodexProviderSession,
      renameSession: renameCodexProviderSession,
      listModels: loadCodexModels,
      send: sendCodexProviderMessage,
      executeCommand: (reference, command) => codexRuntime.executeCommand(reference.providerSessionId, command),
      clearConversation: (reference, context = {}) => clearCodexAppServerSession(
        reference.sessionId, reference.metadata.session, context.source
      ),
      interrupt: interruptCodexProviderSession,
      interruptApprovalTurns: () => codexRuntime.interruptApprovalTurns(),
      respondToApproval: respondCodexProviderApproval,
      respondToUserInput: respondCodexProviderUserInput,
      manageTurnChanges: manageCodexTurnChanges,
      switchModel: (reference, model) =>
        selectCodexTurnConfiguration(reference, { model }, { currentModel: model }),
      switchReasoning: (reference, reasoningLevel) =>
        selectCodexTurnConfiguration(reference, { reasoningEffort: reasoningLevel }, { currentReasoningLevel: reasoningLevel }),
      switchServiceTier: async (reference, serviceTier, context) => {
        const session = reference.metadata?.session;
        const selection = { currentServiceTier: serviceTier };
        if (context?.modelSelectionReset || ["running", "blocked"].includes(session?.status)) {
          return selectCodexTurnConfiguration(reference, { serviceTier }, selection);
        }
        const prepared = await prepareCodexProviderExecution(reference);
        // A turn may have started since the initial read. Only validate against idle ACP threads.
        if (!prepared?.alreadyActive) {
          await codexRuntime.updateThreadSettings(reference.providerSessionId, {
            model: session?.external?.currentModel, serviceTier
          });
        }
        return updateCodexProviderConfiguration(reference, selection);
      },
      updatePermissions: updateCodexProviderPermissions,
      ...(typeof codexRuntime.accountUsageScope === "function" ? {
        accountUsageScope: reference => codexRuntime.accountUsageScope(reference.providerSessionId)
      } : {}),
      readAccountUsage: readCodexProviderAccountUsage,
      ...(readCodexQuotaOverview ? { readAccountQuotaOverview: readCodexQuotaOverview } : {}),
      readSessionUsage: readCodexProviderSessionUsage,
      prepareWorkspaceTransition: switchCodexProviderWorkspace,
      bindWorkspace: (input) => readProviderWorkspaceProof(input),
      inspectWorkspaceBinding: (input) => readProviderWorkspaceProof(input),
      attachTools: async (attachment) => codexToolHostAttachment(
        attachment,
        await withProjectChatCodexContext(
          await collaborationProviderRuntimeOptionsWithAgentContext(
            attachment.actorId, attachment.metadata
          ),
          attachment.metadata
        )
      ),
      runBackgroundPrompt: (input) => codexRuntime.runEphemeralPrompt({
        cwd: input.cwd,
        runtimeWorkspaceRoots: input.allowedRoots,
        prompt: input.prompt,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        executionPolicy: input.executionPolicy,
        outputSchema: input.outputSchema,
        images: input.images, audio: input.audio, onText: input.onText,
        permissionProfile: input.permissionProfile,
        developerInstructions: input.developerInstructions,
        threadSource: input.purpose
      })
    },
    codexMetadata: { backgroundPermissionProfiles: ["read-only", "workspace-write"] },
    additionalProviders: [openClackyProvider, ...nativeAcpAgents.map(agent => createNativeAcpProvider({ ...agent, executable: antigravityCommand, env: antigravityEnvironment,
      listModels: loadAntigravityModels,
      attachTools: async attachment => {
        const options = await withProjectChatCodexContext(
          await collaborationProviderRuntimeOptionsWithAgentContext(attachment.actorId, attachment.metadata), attachment.metadata);
        return { mcpServers: options.config.mcp_servers, instructions: options.developerInstructions };
      },
      readProviderWorkspaceProof, ingest: ingestNativeAcpEvent, publishLive: publishNativeAcpEvent }))]
  });
}

import { readVoiceClip } from "./voiceClip.mjs";
import { join } from "node:path";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { startConfiguredDeviceGateway } from "./clientDeviceGateway.mjs";
import { createDeviceSetup } from "./clientDeviceSetup.mjs";
import { ClientReadAPI } from "./clientReadAPI.mjs";
import { ClientInspectorAPI } from "./clientInspectorAPI.mjs";
import { inspectorFileImporter } from "./clientInspectorFiles.mjs";
import { ClientManagementSettings } from "./clientManagementSettings.mjs";
import { ClientControlReadAPI } from "./clientControlReadAPI.mjs";
import { ClientWorktreeManagementAPI } from "./clientWorktreeManagementAPI.mjs";
import { ClientSessionAPI } from "./clientSessionAPI.mjs";
import { withResolvedSessionActions } from "../agent-provider/sessionActions.mjs";
import { pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { TaskCreationSettingsService } from "./taskCreationSettingsService.mjs";
import { creationSelection, creationPermissions, resolveTaskCreationDefaults } from "../utils/newSessionDefaults.mjs";

export function startClientDeviceGateway({
  engineSettings, settingsReady, foundationSettings, getSshWorkspaceServices, modelCatalogScope, reserveSessionTitle,
  feishuGateway, mcpRegistryService, skillRegistryService, backgroundAgentService, assistantService, proxyChanged,
  store, storeSettings = store, messageStore, verificationBudgetService, executionChecklistService, sessionForkService, environmentName, developmentPreview, worktreeIntegrationJobService, repositoryApplicationService, emitEvent,
  readSessionTimelineWindow, getTimelineReadPool, requireAsyncSessionReference, sessionContextReferenceService,
  artifactService, scheduledSessionTaskService, turnObservability, agentProviderRegistry,
  switchSessionProvider, projectService, projectInitializationService, inspectWorkerSessionWorktree, reclaimWorkerSessionWorktree, readSessionWorktree, setWorktreeAutoFollow,
  sendUnifiedSessionMessage, admitReliableMessage, captureActiveMessageBinding, interruptUnifiedSession, holdLiveInterrupt, cancelQueuedUserMessage, setMessageQueuePaused, deleteUserMessage, withdrawUserMessage, respondUnifiedSessionApproval,
  respondUnifiedSessionUserInput, resolveSessionChannelRequest,
  publishStateChangesIfNeeded, projectDiscussionService,
  sessionApplicationService, projectSessionStartApplicationService, chatResourceService, launchAgentSession,
  decorateSessionForClient, readSessionUsage, getGatewayUsage, setWorkerSessionArchivedForEntityRoutes,
  restartWorkerSessionForEntityRoutes, taskDeletionService, clearProjectAvatarFile,
  createAndStartWorkerSession, getClientDeviceGateway, onReady, onError,
  warmMessageSession = null, liveToolItems = null, sessionPreparations = null, detailActionService = null, detailWritesAllowed = false, sessionAbilityPreferences = null
}) {
  const startDeviceAccess = process.env.CORPTIE_REMOTE_ACCESS === "1" ? startConfiguredDeviceGateway : createDeviceSetup;
  const projectProviders = (project = true) => {
    const caps = AGENT_PROVIDER_CAPABILITIES;
    const required = [caps.SESSION_CREATE, caps.SESSION_RESUME, caps.CONVERSATION_SEND];
    if (project) required.push(caps.WORKSPACE_BIND);
    return agentProviderRegistry.descriptors().map(descriptor => {
      const supports = capability => agentProviderRegistry.supports(descriptor.id, capability);
      return {
        id: descriptor.id, name: descriptor.displayName, available: required.every(supports),
        supportsModels: supports(caps.MODEL_LIST), supportsReasoning: supports(caps.REASONING_SWITCH),
        supportsServiceTier: supports(caps.SERVICE_TIER_SWITCH),
        supportsAccountUsage: supports(caps.ACCOUNT_QUOTA_OVERVIEW_READ),
        supportsPermissions: !developmentPreview && supports(caps.PERMISSIONS_UPDATE),
        // Only public composer capabilities. No runtime configuration, paths or account details.
        capabilities: [caps.SESSION_CREATE, caps.MODEL_LIST, caps.MODEL_SWITCH, caps.REASONING_SWITCH,
          caps.SERVICE_TIER_SWITCH, caps.ACCOUNT_USAGE_READ, caps.SESSION_USAGE_READ,
          ...(!developmentPreview ? [caps.PERMISSIONS_UPDATE] : [])].filter(supports)
      };
    });
  };
  void startDeviceAccess({ getSshWorkspaceServices, directory: join(store.dataRoot, "client-devices"), preview: developmentPreview,
    verificationBudgetService, executionChecklistService,userDecisionNotices: () => projectService.childTaskDiscardService?.pendingNotices() ?? [],
    resourceWritesAllowed: !developmentPreview,
    automationNotifications: (_identity, cursor) => messageStore.pollAutomationNotifications(environmentName, cursor),
    detailActionService, detailWritesAllowed: detailWritesAllowed === true && !developmentPreview,
    readAPI: new ClientReadAPI(messageStore, { environmentName }),
    controlAPI: new ClientControlReadAPI({ resourceRevision: () => messageStore.readClientArtifactRevision(), lists: {
      automations: logicalSessionId => messageStore.listScheduledSessionTasks({ environment: environmentName,
        ...(logicalSessionId && { logicalSessionId, status: "active", asOf: new Date().toISOString() }) }),
      agents: () => messageStore.listAgents(), skills: () => messageStore.listRegistrySkills(),
      repositories: () => worktreeIntegrationJobService.repositories()
    }, repository: id => worktreeIntegrationJobService.repository(id),
    resolveSession: async id => (await messageStore.getLogicalSession(id))?.legacySessionId ?? null }),
    worktreeAPI: new ClientWorktreeManagementAPI({
      worktrees: worktreeIntegrationJobService,
      repositoryApplicationService,
      emit: emitEvent
    }),
    sessionAPIFactory: () => new ClientSessionAPI({ store: messageStore, messageStore, warmMessageSession, liveToolItems,
      fork: developmentPreview ? null : sessionForkService,
      preparations: sessionPreparations,
      engineSettings, settingsReady, foundationSettings,
      managementSettings: new ClientManagementSettings({ store: messageStore, settings: storeSettings,
        gateway: feishuGateway, mcp: mcpRegistryService, skills:skillRegistryService, backgroundAgentService, assistantService, proxyChanged, emit: emitEvent }),
      providerSettings: new TaskCreationSettingsService({ store: storeSettings, registry: agentProviderRegistry,
        sessions: sessionApplicationService, readOnly: developmentPreview }),
      searchPage: query => getTimelineReadPool().readUnifiedSearch({ query: query.toString() }), readWindow: readSessionTimelineWindow,
      cancelQueuedMessage: developmentPreview ? null : cancelQueuedUserMessage,
      setMessageQueuePaused: developmentPreview ? null : setMessageQueuePaused,
      deleteUserMessage: developmentPreview ? null : deleteUserMessage,
      withdrawUserMessage: developmentPreview ? null : withdrawUserMessage,
      supportsTurnChanges: provider => !developmentPreview && !!provider && !!agentProviderRegistry.resolveId(provider) &&
        agentProviderRegistry.supports(provider, AGENT_PROVIDER_CAPABILITIES.TURN_CHANGES_MANAGE),
      manageTurnChanges: (id, turn, action, context) => sessionApplicationService.manageTurnChanges(id, turn, action, context),
//       userMessageNavigation: input => getTimelineReadPool().readUserMessageNavigation(input),
      quickMessages: sessionId => getTimelineReadPool().readQuickMessages({ sessionId }),
      inspector: new ClientInspectorAPI({ store, databaseStore: messageStore, recoverCoordinationShadow: (...args) => projectService.recoverCoordinationShadow?.(...args), controlCoordinationRequest: (...args) => projectService.controlCoordinationRequest?.(...args), resolveSession: requireAsyncSessionReference,
        abilities: sessionAbilityPreferences,
        onAbilitiesChanged: (scope, receipt) => emitEvent("SessionAbilitiesChanged", { sessionId: scope.sessionId, receipt }, { sessionId: scope.sessionId }),
        references: sessionContextReferenceService, artifacts: artifactService,
        schedules: scheduledSessionTaskService, observability: turnObservability,
        providers: () => agentProviderRegistry.descriptors().map(descriptor => ({ id: descriptor.id, name: descriptor.displayName,
          available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
            AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND].every(capability => agentProviderRegistry.supports(descriptor.id, capability)) })),
        switchProvider: switchSessionProvider, updateWorkerSession: (id, fields, task) => projectService.updateWorkerSession(id, fields, task),
        inspectWorkerSessionWorktree, reclaimWorkerSessionWorktree, readSessionWorktree, setWorktreeAutoFollow,
        importFile: inspectorFileImporter({ store, references: sessionContextReferenceService, artifacts: artifactService }) }),
      send: sendUnifiedSessionMessage, admitReliableMessage, captureActiveMessageBinding, stop: interruptUnifiedSession, holdLiveInterrupt,
      respondToApproval: respondUnifiedSessionApproval,
      respondToUserInput: respondUnifiedSessionUserInput,
      respondToSessionChannelRequest: resolveSessionChannelRequest,
      onReceiptChanged: (deviceId, receipt) => getClientDeviceGateway()?.events.publishReceipt(deviceId, receipt),
      markRead: async (sessionId, throughSequence) => {
        const { changed, ...receipt } = await messageStore.markSessionMessagesRead(sessionId, throughSequence, true);
        if (!changed) return receipt;
        setImmediate(publishStateChangesIfNeeded);
        getClientDeviceGateway()?.events.invalidate({ inventory: true });
        return receipt;
      },
      chatManagement: developmentPreview ? null : {
        async rename(id, title) {
          const release = await reserveSessionTitle(title, id);
          try {
            const session = await sessionApplicationService.renameSession(id, title, { source: "device" });
            emitEvent("SessionRenamed", { session });
          } finally { release(); }
        },
        delete: id => sessionApplicationService.deleteSession(id, { source: "device" })
      },
      chatCreation: {
        options: () => ({ defaultProviderId: creationSelection(storeSettings.settings().newSessionDefaults, "chat").providerId ?? agentProviderRegistry.defaultProviderId,
          permissionDefaults: creationPermissions(storeSettings.settings().newSessionDefaults, "chat"),
          providers: projectProviders(false).map(({ capabilities, ...provider }) => provider) }),
        create: input => launchAgentSession(input)
      },
      projectDiscussion: {
        options: () => ({ defaultProviderId: creationSelection(storeSettings.settings().newSessionDefaults, "projectChat").providerId ?? agentProviderRegistry.defaultProviderId,
          providers: agentProviderRegistry.descriptors().map(descriptor => ({ id: descriptor.id, name: descriptor.displayName,
            available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
              .every(capability => agentProviderRegistry.supports(descriptor.id, capability)) })) }),
        open: input => projectDiscussionService.open(input)
      },
      taskCreation: {
        startup: async (sourceSessionId, workerSessionId, startupOperationId = null) => {
          const input = { sourceSessionId: (await requireAsyncSessionReference(sourceSessionId)).logicalSessionId, workerSessionId, startupOperationId };
          return startupOperationId == null ? projectSessionStartApplicationService.workerSessionStartup(input)
            : projectSessionStartApplicationService.retryWorkerSessionStartup(input);
        },
        options: async (_id, selectedProviderId) => {
          const providers = projectProviders();
          const defaults = storeSettings.settings().newSessionDefaults ?? {};
          const defaultProviderId = defaults.taskCreation?.providerId ?? agentProviderRegistry.defaultProviderId;
          const taskDefaults = resolveTaskCreationDefaults({}, defaults, agentProviderRegistry.defaultProviderId);
          const childTaskDefaults = resolveTaskCreationDefaults({}, defaults, agentProviderRegistry.defaultProviderId, "childTask");
          const permissions = { permissionDefaults: taskDefaults.permissions,
            childPermissionDefaults: childTaskDefaults.permissions };
          if (!selectedProviderId) return { providers, ...permissions, models: [], defaultProviderId, taskDefaults, childTaskDefaults,
            currentModel: defaults.taskCreation?.model ?? null,
            configuredDefaultProviderId: defaults.taskCreation?.providerId ?? null };
          const selected = providers.find(provider => provider.id === selectedProviderId);
          if (!selected?.available) {
            throw Object.assign(new Error("Provider does not support Project Sessions"), { code: "PROVIDER_CAPABILITY_UNAVAILABLE", status: 409 });
          }
          const catalog = selected.supportsModels ? await sessionApplicationService.listModels(selected.id) : {};
          const saved = defaults.taskCreation?.providerId === selected.id ? defaults.taskCreation : {};
          return { providers, ...permissions, defaultProviderId, taskDefaults, childTaskDefaults, configuredDefaultProviderId: defaults.taskCreation?.providerId ?? null,
            models: catalog.models ?? [], currentModel: saved.model ?? catalog.currentModel ?? null,
            currentReasoningLevel: saved.reasoningLevel ?? catalog.currentReasoningLevel ?? null };
        },
        validate: async (id, input) => {
          if (!input.actor) {
            const reference = await requireAsyncSessionReference(id);
            const logical = await messageStore.getLogicalSession(reference.logicalSessionId);
            if (!logical || logical.archived || logical.activeBinding?.state !== "active") {
              throw Object.assign(new Error("Source Session is not active"), { code: "SOURCE_SESSION_NOT_FOUND", status: 409 });
            }
          }
          const providerId = agentProviderRegistry.resolveId(input.providerId);
          if (!providerId || [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND,
            AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
            .some(capability => !agentProviderRegistry.supports(providerId, capability))) {
            throw Object.assign(new Error("Provider does not support Project Sessions"), { code: "PROVIDER_CAPABILITY_UNAVAILABLE", status: 409 });
          }
        },
        create: async (id, { taskInput, providerId, model, reasoningLevel, serviceTier, permissions, operationID, actor, revalidate }) => {
          const sourceSessionId = actor?.id ?? (await requireAsyncSessionReference(id)).logicalSessionId;
          const result = await createAndStartWorkerSession({ projectService, revalidate, settings: () => storeSettings.settings(),
            startProjectSession: input => projectSessionStartApplicationService.start(input),
            taskInput, sourceSessionId, providerId, model, reasoningLevel, serviceTier, permissions, idempotencyKey: operationID,
            creationOrigin: actor ? { originType: "direct_user", operationId: operationID }
              : { originType: "session", creatorSessionId: sourceSessionId, operationId: operationID } });
          if (!actor) return result;
          const { logicalSessionId } = await requireAsyncSessionReference(result.session.id);
          return { ...result, logicalSessionId };
        }
      },
      conversationCommands: {
        list: id => sessionApplicationService.listConversationCommands(id),
        validate: (id, command) => sessionApplicationService.validateConversationCommand(id, command),
        execute: async (id, command, source) => {
          const result = await sendUnifiedSessionMessage(id,
            { text: `/${command.name}${command.arguments ? ` ${command.arguments}` : ""}` }, source);
          return { text: result.warning ?? (result.cleared ? "会话上下文已清空。" : "命令已执行。"),
            messageId: result.commandMessageId, conversationCleared: result.cleared === true };
        }
      },
      schedule: async (id, text, schedule, identity) => scheduledSessionTaskService.create({
        logicalSessionId: (await requireAsyncSessionReference(id)).logicalSessionId,
        name: schedule.name?.trim() || text.slice(0, 80), message: { text },
        timezone: schedule.timezone, missedPolicy: schedule.missedPolicy,
        scheduleType: schedule.intervalSeconds ? "interval" : "at",
        runAt: schedule.runAt, expiresAt: schedule.expiresAt,
        ...(schedule.intervalSeconds ? { intervalSeconds: schedule.intervalSeconds } : {})
      }, pairedDeviceActor(identity)),
      files: developmentPreview ? null : {
        import: async (id, bytes, upload, reference) => chatResourceService.importFile(
          reference ?? await requireAsyncSessionReference(id), bytes, upload)
      },
      audio: {
        read: async (id, clip) => readVoiceClip(await chatResourceService.resolveAudio(
          await requireAsyncSessionReference(id), clip)),
        available: session => withResolvedSessionActions(session, agentProviderRegistry).capabilities?.canSendAudio === true,
        import: async (id, bytes, upload, reference) => chatResourceService.importAudio(
          reference ?? await requireAsyncSessionReference(id), bytes, upload)
      },
      images: {
        available: session => withResolvedSessionActions(session, agentProviderRegistry).capabilities?.canSendImages === true,
        reference: async (id, pin) => chatResourceService.imageReference(await requireAsyncSessionReference(id), pin),
        import: async (id, image, reference, pin) => chatResourceService.importImageData(reference ?? await requireAsyncSessionReference(id),
          Buffer.from(image.dataBase64, "base64"), image.fileName, pin),
        read: async (id, managedPath, expectedPin) => chatResourceService.readImage(await requireAsyncSessionReference(id), managedPath, { expectedPin }),
        readResource: async (id, itemId, path) => chatResourceService.readMessageResource(await requireAsyncSessionReference(id), itemId, path)
      },
      composer: {
        providers: projectProviders,
        supportsPermissions: provider => agentProviderRegistry.supports(provider, AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE),
        writable: !developmentPreview,
        models: provider => sessionApplicationService.listModels(provider),
        switchProvider: developmentPreview ? null : switchSessionProvider,
        updatePermissions: developmentPreview ? null : async (id, permissions, context) => {
          const session = await sessionApplicationService.updatePermissions(id, permissions, { source: { type: "device" }, ...context });
          emitEvent("SessionPermissionsChanged", {
            sessionId: id, logicalSessionId: context.expectedLogicalSessionId, ...permissions
          }, { sessionId: id });
          return session;
        },
        scope: provider => modelCatalogScope?.(agentProviderRegistry.resolveId(provider)) ?? null,
        read: id => sessionApplicationService.listModelsForSession(id),
        update: async (id, key, value, context) => {
          const reference = await requireAsyncSessionReference(id);
          let event;
          switch (key) {
            case "model":
              await sessionApplicationService.switchModel(id, value, context);
              event = "SessionModelChanged";
              break;
            case "reasoningLevel":
              await sessionApplicationService.switchReasoning(id, value, context);
              event = "SessionReasoningChanged";
              break;
            case "serviceTier":
              await sessionApplicationService.switchServiceTier(id, value, context);
              event = "SessionServiceTierChanged";
              break;
            default: throw new TypeError("Unsupported composer setting");
          }
          emitEvent(event, {
            sessionId: reference.sessionId, logicalSessionId: reference.logicalSessionId, [key]: value
          }, { sessionId: reference.sessionId });
        }
      },
      actions: async session => (await decorateSessionForClient(session)).actions ?? {},
      readiness: async session => {
        const presented = await decorateSessionForClient(session);
        return { actions: presented.actions ?? {}, readiness: presented.readiness ?? null, notReadyReason: presented.notReadyReason ?? null,
          executionWait: presented.executionWait ?? null };
      },
      cachedAccountUsage: getGatewayUsage,
      accountScope: developmentPreview ? null : (id, provider) => sessionApplicationService.accountUsageScope(id, provider),
      usage: (sessionId, { requireFreshAccount = false } = {}, session) =>
        readSessionUsage(sessionId, session, { requireFreshAccount }),
      // Same services the desktop entity routes call; the device layer adds permission, DTO and receipt boundaries.
      entityCommands: {
        childDelivery: { service:()=>projectService.childTaskDeliveryService, completion:()=>projectService.childDeliveryApprovalService },
        projectGit: (...args) => projectInitializationService.git.handle(...args),
        createProject: (input, options) => projectInitializationService.createForClient(input, options),
        inspectProjectLocalState: projectId => projectInitializationService.localState(projectId),
        repairProjectLocalState: projectId => projectInitializationService.localState(projectId, { repair: true }),
        updateWorkerSession: (workerSessionId, patch, task) => projectService.updateWorkerSession(workerSessionId, patch, task),
        patchOwnedSessionMode: (owner, patch) => projectService.patchOwnedSessionMode(owner, patch),
        setWorkerSessionArchived: async (workerSessionId, archived, expected) => {
          const task = await setWorkerSessionArchivedForEntityRoutes(workerSessionId, archived, expected);
          projectService.emit("WorkerSessionChanged", task, archived ? "archived" : "unarchived");
          return task;
        },
        restartWorkerSession: (workerSessionId, context) => restartWorkerSessionForEntityRoutes(workerSessionId, context),
        sessionCleanup: taskDeletionService?.quick,
        inspectWorkerSessionDeletion: (workerSessionId, actor) => taskDeletionService.review(workerSessionId, actor),
        deleteWorkerSession: (workerSessionId, input, actor) => taskDeletionService.request(workerSessionId, input, actor),
        updateProject: (projectId, patch, automation) => projectService.updateProject(projectId, patch, automation),
        deleteProject: async (projectId, expectedImpact) => {
          const result = await projectService.deleteProject(projectId, expectedImpact);
          await clearProjectAvatarFile(projectId, { environmentName }).catch(() => {
            console.warn("[projects] unable to remove the retired project avatar");
          });
          return result;
        }
      },
      readSession: (id, options) => options ? messageStore.getSessionReferenceData(id, options)
        : messageStore.getSessionReferenceData(id) }) })
    .then(gateway => onReady(gateway))
    .catch(onError ?? (() => console.error("[client-devices] remote gateway unavailable; check explicit TLS configuration")));
}

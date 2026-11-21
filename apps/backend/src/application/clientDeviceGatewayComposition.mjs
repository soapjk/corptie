import { join } from "node:path";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { startConfiguredDeviceGateway } from "./clientDeviceGateway.mjs";
import { createDeviceSetup } from "./clientDeviceSetup.mjs";
import { ClientReadAPI } from "./clientReadAPI.mjs";
import { ClientInspectorAPI } from "./clientInspectorAPI.mjs";
import { inspectorFileImporter } from "./clientInspectorFiles.mjs";
import { ClientControlReadAPI } from "./clientControlReadAPI.mjs";
import { ClientWorktreeManagementAPI } from "./clientWorktreeManagementAPI.mjs";
import { ClientSessionAPI } from "./clientSessionAPI.mjs";
import { withResolvedSessionActions } from "../agent-provider/sessionActions.mjs";
import { pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { TaskCreationSettingsService } from "./taskCreationSettingsService.mjs";
import { readAutomationNotifications } from "../store/automationNotificationFeed.mjs";

export function startClientDeviceGateway({
  store, messageStore, verificationBudgetService, executionChecklistService, environmentName, developmentPreview, worktreeIntegrationJobService, projectApplicationService, emitEvent,
  readSessionTimelineWindow, getTimelineReadPool, requireSessionReference, requireAsyncSessionReference, sessionContextReferenceService,
  artifactService, scheduledSessionTaskService, turnObservability, agentProviderRegistry,
  switchSessionProvider, workService, workInitializationService, inspectTaskWorktree, reclaimTaskWorktree, readSessionWorktree, setWorktreeAutoFollow,
  sendUnifiedSessionMessage, admitReliableMessage, interruptUnifiedSession, cancelQueuedUserMessage, deleteUserMessage, respondUnifiedSessionApproval,
  respondUnifiedSessionUserInput, resolveCollaborationConfirmation, resolveSessionChannelRequest,
  publishStateChangesIfNeeded, workDiscussionService,
  sessionApplicationService, workSessionStartApplicationService, chatResourceService, launchAgentSession,
  decorateSessionForClient, readSessionUsage, setTaskArchivedForEntityRoutes,
  restartTaskForEntityRoutes, taskDeletionService, clearWorkAvatarFile,
  createTaskAndSession, getClientDeviceGateway, onReady,
  sessionPreparations = null, detailActionService = null, detailWritesAllowed = false, sessionAbilityPreferences = null
}) {
  const startDeviceAccess = process.env.CORPTIE_REMOTE_ACCESS === "1" ? startConfiguredDeviceGateway : createDeviceSetup;
  void startDeviceAccess({ directory: join(store.dataRoot, "client-devices"), preview: developmentPreview,
    verificationBudgetService, executionChecklistService,userDecisionNotices: () => workService.childTaskDiscardService?.pendingNotices() ?? [],
    resourceWritesAllowed: !developmentPreview,
    automationNotifications: (_identity, cursor) => readAutomationNotifications(store, environmentName, cursor),
    detailActionService, detailWritesAllowed: detailWritesAllowed === true && !developmentPreview,
    readAPI: new ClientReadAPI(messageStore, { environmentName }),
    controlAPI: new ClientControlReadAPI({ resourceRevision: () => messageStore.readClientArtifactRevision(), lists: {
      automations: () => messageStore.listScheduledSessionTasks({ environment: environmentName }),
      agents: () => messageStore.listAgents(), skills: () => messageStore.listRegistrySkills(),
      repositories: () => worktreeIntegrationJobService.repositories()
    }, repository: id => worktreeIntegrationJobService.repository(id),
    resolveSession: async id => (await messageStore.getLogicalSession(id))?.legacySessionId ?? null }),
    worktreeAPI: new ClientWorktreeManagementAPI({
      worktrees: worktreeIntegrationJobService,
      projects: projectApplicationService,
      emit: emitEvent
    }),
    sessionAPIFactory: () => new ClientSessionAPI({ store: messageStore, messageStore,
      preparations: sessionPreparations,
      providerSettings: new TaskCreationSettingsService({ store, registry: agentProviderRegistry,
        sessions: sessionApplicationService, readOnly: developmentPreview }),
      searchPage: query => getTimelineReadPool().readUnifiedSearch({ query: query.toString() }), readWindow: readSessionTimelineWindow,
      cancelQueuedMessage: cancelQueuedUserMessage,
      deleteUserMessage,
      userMessageNavigation: input => getTimelineReadPool().readUserMessageNavigation(input),
      quickMessages: sessionId => getTimelineReadPool().readQuickMessages({ sessionId }),
      inspector: new ClientInspectorAPI({ store, databaseStore: messageStore, recoverCoordinationShadow: (...args) => workService.recoverCoordinationShadow?.(...args), controlCoordinationRequest: (...args) => workService.controlCoordinationRequest?.(...args), resolveSession: requireSessionReference,
        abilities: sessionAbilityPreferences,
        onAbilitiesChanged: (scope, receipt) => emitEvent("SessionAbilitiesChanged", { sessionId: scope.sessionId, receipt }, { sessionId: scope.sessionId }),
        references: sessionContextReferenceService, artifacts: artifactService,
        schedules: scheduledSessionTaskService, observability: turnObservability,
        providers: () => agentProviderRegistry.descriptors().map(descriptor => ({ id: descriptor.id, name: descriptor.displayName,
          available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
            AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND].every(capability => agentProviderRegistry.supports(descriptor.id, capability)) })),
        switchProvider: switchSessionProvider, updateTask: (id, fields) => workService.updateTask(id, fields),
        inspectTaskWorktree, reclaimTaskWorktree, readSessionWorktree, setWorktreeAutoFollow,
        importFile: inspectorFileImporter({ store, references: sessionContextReferenceService, artifacts: artifactService }) }),
      send: sendUnifiedSessionMessage, admitReliableMessage, stop: interruptUnifiedSession,
      respondToApproval: respondUnifiedSessionApproval,
      respondToUserInput: respondUnifiedSessionUserInput,
      respondToCollaborationConfirmation: resolveCollaborationConfirmation,
      respondToSessionChannelRequest: resolveSessionChannelRequest,
      onReceiptChanged: (deviceId, receipt) => getClientDeviceGateway()?.events.publishReceipt(deviceId, receipt),
      markRead: async (sessionId, throughSequence) => {
        const receipt = await messageStore.markSessionMessagesRead(sessionId, throughSequence);
        setImmediate(publishStateChangesIfNeeded);
        getClientDeviceGateway()?.events.invalidate({ inventory: true });
        return receipt;
      },
      chatCreation: {
        options: () => ({ defaultProviderId: store.settings().newSessionDefaults?.taskCreation?.providerId ?? agentProviderRegistry.defaultProviderId,
          providers: agentProviderRegistry.descriptors().map(descriptor => ({ id: descriptor.id, name: descriptor.displayName,
            available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
              AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
              .every(capability => agentProviderRegistry.supports(descriptor.id, capability)) })) }),
        create: input => launchAgentSession(input)
      },
      workDiscussion: {
        options: () => ({ defaultProviderId: store.settings().newSessionDefaults?.taskCreation?.providerId ?? agentProviderRegistry.defaultProviderId,
          providers: agentProviderRegistry.descriptors().map(descriptor => ({ id: descriptor.id, name: descriptor.displayName,
            available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
              .every(capability => agentProviderRegistry.supports(descriptor.id, capability)) })) }),
        open: input => workDiscussionService.open(input)
      },
      taskCreation: {
        startup: async (sourceSessionId, taskId, startupOperationId = null) => {
          const input = { sourceSessionId: (await requireAsyncSessionReference(sourceSessionId)).logicalSessionId, taskId, startupOperationId };
          return startupOperationId == null ? workSessionStartApplicationService.taskStartup(input)
            : workSessionStartApplicationService.retryTaskStartup(input);
        },
        options: async (_id, selectedProviderId) => {
          const required = [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND,
            AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND];
          const providers = agentProviderRegistry.descriptors().map(descriptor => ({
            id: descriptor.id, name: descriptor.displayName,
            available: required.every(capability => agentProviderRegistry.supports(descriptor.id, capability)),
            supportsModels: agentProviderRegistry.supports(descriptor.id, AGENT_PROVIDER_CAPABILITIES.MODEL_LIST)
          }));
          const defaults = store.settings().newSessionDefaults ?? {};
          const defaultProviderId = defaults.taskCreation?.providerId ?? agentProviderRegistry.defaultProviderId;
          if (!selectedProviderId) return { providers, models: [], defaultProviderId,
            configuredDefaultProviderId: defaults.taskCreation?.providerId ?? null };
          const selected = providers.find(provider => provider.id === selectedProviderId);
          if (!selected?.available) {
            throw Object.assign(new Error("Provider does not support Work Sessions"), { code: "PROVIDER_CAPABILITY_UNAVAILABLE", status: 409 });
          }
          const catalog = selected.supportsModels ? await sessionApplicationService.listModels(selected.id) : {};
          const saved = defaults.taskCreation?.providerId === selected.id ? defaults.taskCreation : {};
          return { providers, defaultProviderId, configuredDefaultProviderId: defaults.taskCreation?.providerId ?? null,
            models: catalog.models ?? [], currentModel: saved.model ?? catalog.currentModel ?? null,
            currentReasoningLevel: saved.reasoningLevel ?? catalog.currentReasoningLevel ?? null };
        },
        validate: async (id, input) => {
          const reference = await requireAsyncSessionReference(id);
          const logical = await messageStore.getLogicalSession(reference.logicalSessionId);
          if (!logical || logical.archived || logical.activeBinding?.state !== "active") {
            throw Object.assign(new Error("Source Session is not active"), { code: "SOURCE_SESSION_NOT_FOUND", status: 409 });
          }
          const providerId = agentProviderRegistry.resolveId(input.providerId);
          if (!providerId || [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND,
            AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
            .some(capability => !agentProviderRegistry.supports(providerId, capability))) {
            throw Object.assign(new Error("Provider does not support Work Sessions"), { code: "PROVIDER_CAPABILITY_UNAVAILABLE", status: 409 });
          }
        },
        create: async (id, { taskInput, providerId, model, reasoningLevel, operationID }) => {
          const sourceSessionId = (await requireAsyncSessionReference(id)).logicalSessionId;
          return createTaskAndSession({ workService, settings: () => store.settings(),
            startWorkSession: input => workSessionStartApplicationService.start(input),
            taskInput, sourceSessionId, providerId, model, reasoningLevel, idempotencyKey: operationID,
            creationOrigin: { originType: "session", creatorSessionId: sourceSessionId, operationId: operationID } });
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
        name: text.slice(0, 80), message: { text },
        scheduleType: schedule.intervalSeconds ? "interval" : "at",
        runAt: schedule.runAt, expiresAt: schedule.expiresAt,
        ...(schedule.intervalSeconds ? { intervalSeconds: schedule.intervalSeconds } : {})
      }, pairedDeviceActor(identity)),
      images: {
        available: session => withResolvedSessionActions(session, agentProviderRegistry).capabilities?.canSendImages === true,
        import: async (id, image) => chatResourceService.importImageData(await requireAsyncSessionReference(id),
          Buffer.from(image.dataBase64, "base64"), image.fileName),
        read: async (id, managedPath) => chatResourceService.readImage(await requireAsyncSessionReference(id), managedPath),
        readResource: async (id, itemId, path) => chatResourceService.readMessageResource(await requireAsyncSessionReference(id), itemId, path)
      },
      composer: {
        read: id => sessionApplicationService.listModelsForSession(id),
        update: async (id, key, value) => {
          const reference = await requireAsyncSessionReference(id);
          if (key === "model") await sessionApplicationService.switchModel(id, value);
          else await sessionApplicationService.switchReasoning(id, value);
          emitEvent(key === "model" ? "SessionModelChanged" : "SessionReasoningChanged", {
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
      usage: (sessionId, { requireFreshAccount = false } = {}) =>
        readSessionUsage(sessionId, undefined, { requireFreshAccount }),
      // Same services the desktop entity routes call; the device layer adds permission, DTO and receipt boundaries.
      entityCommands: {
        childDelivery: { service:()=>workService.childTaskDeliveryService, completion:()=>workService.taskCompletionService },
        createWork: input => workInitializationService.createForClient(input),
        inspectWorkLocalState: workId => workInitializationService.localState(workId),
        repairWorkLocalState: workId => workInitializationService.localState(workId, { repair: true }),
        updateTask: (taskId, patch) => workService.updateTask(taskId, patch),
        setTaskArchived: async (taskId, archived) => {
          const task = await setTaskArchivedForEntityRoutes(taskId, archived);
          workService.emit("TaskChanged", task, archived ? "archived" : "unarchived");
          return task;
        },
        restartTask: (taskId, context) => restartTaskForEntityRoutes(taskId, context),
        inspectTaskDeletion: (taskId, actor) => taskDeletionService.inspect(taskId, actor),
        deleteTask: (taskId, input, actor) => taskDeletionService.request(taskId, input, actor),
        updateWork: (workId, patch) => workService.updateWork(workId, patch),
        deleteWork: async workId => {
          await clearWorkAvatarFile(workId, { environmentName });
          return workService.deleteWork(workId);
        }
      },
      readSession: id => messageStore.getSessionReferenceData(id) }) })
    .then(gateway => { onReady(gateway); })
    .catch(() => console.error("[client-devices] remote gateway unavailable; check explicit TLS configuration"));
}

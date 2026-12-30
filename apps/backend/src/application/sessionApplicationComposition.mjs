import { preferencePrompt } from "./preferenceSelection.mjs";
import { memoryMessageProfile } from "./memoryMessageProfile.mjs";
import { sessionMemoryScope } from "./memorySourceSession.mjs";
import { isDirectUserMessageSource } from "./directUserTaskCreationAuthorization.mjs";
import { createHash, randomUUID } from "node:crypto";
import { logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { createSessionErasure } from "./sessionErasureService.mjs";
import { renderProviderSwitchHistory } from "./sessionRecovery.mjs";
import { DEVELOPMENT_WORKFLOW_INSTRUCTIONS, VERIFICATION_WORKFLOW_INSTRUCTIONS } from "./executionChecklistInstructions.mjs";
import { SessionApplicationService } from "../agent-provider/sessionApplicationService.mjs";
import { mergeWorkerSessionContexts } from "./projectSessionContext.mjs";
import { INTERACTION_PRESENTATION_INSTRUCTIONS } from "./interactionDynamicTools.mjs";
import { CHART_PRESENTATION_INSTRUCTIONS } from "./chartPresentationInstructions.mjs";
import { sessionResponsibilityInstructions } from "./sessionResponsibilityInstructions.mjs";
import { conversationMessageText, normalizeConversationMessage } from "./conversationMessage.mjs";
import { skillMcpTurnContext } from "./skillMcpTurnContext.mjs";
import { desiredToolDomainIds, appliedToolDomainIds } from "./sessionToolBindingProjection.mjs";
import { resolveTaskCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { firstRunGuideInstructions } from "./firstRunProductGuide.mjs";

const MEMORY_LOOKUP_GUIDANCE = "Use relevant saved facts as background and prefer the user's current corrections. "
  + "If a personalized answer needs missing context, discover corptie_memory_search through corptie_tool_catalog_search "
  + "and search with focused terms before asking the user to repeat details. Keep unrelated information private.";

// Product policy wired into the common Session service. Later-created services
// enter through narrow deferred operations to preserve startup dependency order.
export function createSessionApplicationComposition({
  publishedContexts, resolvePublishedMentions, store, chatResourceService, turnObservability, erasureDirectory, readSettings = () => ({}), agentProviderRegistry, sessionBindingRepository, toolHostService, toolMaterializationPort,
  requiredToolDomainsForSession,
  recoverSession, requireSessionReference, projectChatContextService, resolveContextReferences,
  artifactService, memoryRecallService, memoryTopicService, mcpAssignmentRevisionForAgent,
  resolveAssignedCapabilities = () => [], readVerificationContext = () => null,
  ensureCollaborationAgentForSession, ensureLogicalRouteForProviderSession,
  sessionWithLogicalWorkspace, collaborationCore, emitEvent
}) {
  const erasure = createSessionErasure({store, registry:agentProviderRegistry, resources:chatResourceService, observations:turnObservability, directory:erasureDirectory});
  const sessionApplicationService = new SessionApplicationService({
    publishedContexts, registry: agentProviderRegistry,
    eraseSession: erasure.erase,
    resolveExecutionPolicy: ({ reference, context }) => store.readSessionExecutionPolicy(reference
      ? { reference: referenceIdentity(reference) } : { context: creationScope(context) }),
    prepareProviderHistory: async (reference, range) => {
      const sample = await store.listSessionRecoveryEventSample(reference.sessionId, range.through, {
        afterSequence: range.after, conversationOnly: true
      });
      return renderProviderSwitchHistory(sample, range);
    },
    updateHistoryDelivery: (...args) => store.updateProviderHistoryDelivery(...args),
    resolveCreationDefaults: (providerId, input, context = {}) => {
      // Shadow requests already contain the runtime captured at admission.
      if (context.shadowOwnerSessionId) return { providerId, input };
      const scene = context.creationScene ?? (input.sessionKind === "projectChat" ? "projectChat"
        : input.sessionKind === "assistantChat" || (!input.sessionKind && context.source === "http") ? "chat" : "task");
      const runtime = resolveTaskCreationDefaults({ ...input, providerId },
        readSettings().newSessionDefaults ?? {}, agentProviderRegistry.defaultProviderId, scene);
      if (runtime.permissions && !input.sandbox && !input.approvalPolicy
          && agentProviderRegistry.supports(runtime.providerId, AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE)) {
        input = { ...input, ...runtime.permissions };
      }
      return { providerId: runtime.providerId, input: { ...input, model: runtime.model, reasoningLevel: runtime.reasoningLevel,
        ...(runtime.serviceTier && { serviceTier: runtime.serviceTier }) } };
    },
    observeLifecycle: ({ type, sessionId, ...payload }) => {
      console.info(`[session-lifecycle] ${JSON.stringify({ type, sessionId, ...payload })}`);
      if (type === "SessionToolPreparationWarning") {
        const id = `tool-preparation-warning:${payload.bindingId}:${payload.turnId}`;
        emitEvent(type, { ...payload, item: {
          id, turnId: id, type: "system", title: "工具配置提示",
          text: "工具配置暂未就绪，本次对话已继续；部分工具可能暂不可用。",
          status: "completed", turnStatus: "completed", createdAt: new Date().toISOString()
        } }, { sessionId, eventId: id });
        return;
      }
      emitEvent(type, payload, { sessionId });
    },
    toolHostService,
    toolMaterializationPort,
    resolveRequiredToolDomains: requiredToolDomainsForSession,
    resolveSessionReference: (sessionId) => sessionBindingRepository.resolve(sessionId),
    resolveSessionBinding: (sessionId, bindingId) => sessionBindingRepository.resolveBinding(sessionId, bindingId),
    assertMessageDispatchAllowed: (reference, context, policy) => {
      const operation = context?.options?.agentTask ?? { kind: "user", source: context?.source };
      return store.assertSessionMessageDispatchAllowed(referenceIdentity(reference),
        { kind: operation.kind, source: operation.source ?? null }, policy ?? null);
    },
    recoverUnavailableSession: async ({ sessionId, reference, error, context }) => {
      if (!reference.logicalSessionId || !context.idempotencyKey) {
        const recoveryError = new Error("Automatic recovery requires a logical Session and stable message idempotency key.");
        recoveryError.code = "SESSION_RECOVERY_IDEMPOTENCY_REQUIRED";
        throw recoveryError;
      }
      const recoveryKind = context.recoveryKind === "restart" ? "restart" : "message";
      const attempt = await recoverSession({
        logicalSessionId: reference.logicalSessionId,
        providerId: reference.providerId,
        idempotencyKey: `${recoveryKind}-recovery:${context.idempotencyKey}`,
        triggerDeliveryId: recoveryKind === "message" ? context.idempotencyKey : null,
        reason: error?.replacementReason ?? error?.code ?? "provider-session-unavailable"
      });
      const recoveredReference = await requireSessionReference(sessionId);
      const recoveredSession = await store.getSession(sessionId);
      await sessionApplicationService.resumeSession(sessionId, {
        purpose: "session-create-finalization",
        actorId: recoveredSession?.agentId ?? null,
        sessionId,
        logicalSessionId: recoveredReference.logicalSessionId,
        providerBindingId: recoveredReference.bindingId,
        sessionKind: recoveredSession?.sessionKind ?? "legacy",
        projectId: recoveredSession?.projectId ?? null,
        workerSessionId: recoveredSession?.workerSessionId ?? null,
        desiredToolDomains: desiredToolDomainIds(attempt.toolCatalog)
      });
      if (recoveryKind === "message") {
        await store.rerouteUnsentMessageDelivery(context.idempotencyKey, referenceIdentity(recoveredReference));
      }
      return { reference: recoveredReference, attempt };
    },
    resolveMessageContext: async (reference, messageContext = {}) => {
      const recallService = messageContext.dispatchAuditRecords && memoryRecallService?.forDispatch
        ? memoryRecallService.forDispatch(messageContext.dispatchAuditRecords) : memoryRecallService;
      const trace = messageContext.latencyTrace;
      const durationsMs = {};
      const parallelFinishes = [];
      const measure = (name, read, parallel = false) => {
        if (!trace?.traceId) return read();
        const start = performance.now();
        return Promise.resolve(read()).finally(() => {
          const end = performance.now();
          durationsMs[name] = Math.round(end - start);
          if (parallel) parallelFinishes.push({ name, end });
        });
      };
      function reportTiming() {
        if (!trace?.traceId) return;
        const last = parallelFinishes.at(-1);
        const previous = parallelFinishes.at(-2);
        logSessionMessageLatency(trace, "context_assembly_breakdown", {
          durationsMs, lastParallelRead: last?.name ?? null,
          parallelTailMs: previous ? Math.round(last.end - previous.end) : null
        });
      }
      const snapshot = await measure("dispatchSnapshot", () => store.readSessionDispatchContext({ reference: referenceIdentity(reference),
        gatewayDomains: toolHostService?.usesFixedGateway?.(reference.providerId)
          ? requiredToolDomainsForSession({ sessionKind: reference.metadata?.session?.sessionKind }) : null,
        includeTopicProfile: Boolean(memoryTopicService && !memoryTopicService.cachedProfile?.(reference.sessionId)),
        messageContext: { message: messageContext.preparingOrdinary ? null : normalizeConversationMessage(messageContext.message), source: messageContext.source ?? null,
          hasReservedEvidence: Object.hasOwn(messageContext, "directUserIntentContext") } }));
      const { session, mentionContext, discussion } = snapshot;
      const firstRunGuide = snapshot.firstRunAssistant === true
        ? { prompt: firstRunGuideInstructions(agentProviderRegistry.supports(
          reference.providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)) }
        : null;
      const directUserIntentContext = reference.providerId === "codex-app-server" && toolHostService?.readCurrentEvidence
        ? null : messageContext.directUserIntentContext ?? snapshot.directUserIntentContext;
      const recallScope = session ? sessionMemoryScope(session) : null;
      const topicSessionId = snapshot.topicSessionId ?? reference.sessionId;
      const needsReferences = (snapshot.hasEnabledReferences !== false || messageContext.preparingOrdinary && publishedContexts) && (session?.sessionKind === "worker"
        || session?.sessionKind === "assistantChat" || (session?.sessionKind === "projectChat" && session.projectId));
      const initialProfile = memoryTopicService?.cachedProfile?.(topicSessionId)
        ?? memoryTopicService?.rememberProfile?.(topicSessionId, snapshot.topicProfile)
        ?? { topics: [], contexts: [], keywords: [] };
      const toolContext = {
        actorId: session?.agentId,
        metadata: { purpose: "session", sessionKind: session?.sessionKind ?? "legacy",
          sessionId: session?.id, projectId: session?.projectId ?? null, workerSessionId: session?.workerSessionId ?? null,
          logicalSessionId: reference.logicalSessionId, providerId: reference.providerId,
          providerBindingId: reference.bindingId }
      };
      const canVerify = toolHostService?.catalog?.canExecute("corptie_verification", toolContext) === true;
      const [referenceContext, toolDiscovery, assignedCapabilities, assignmentRevision, verificationContext] = await Promise.all([
        measure("references", () => needsReferences ? resolveContextReferences(reference.sessionId, messageContext.preparingOrdinary && publishedContexts
          ? { fileChanged: id => publishedContexts.sourceChanged(id) } : undefined) : null, true),
        measure("toolDiscovery", () => toolHostService?.discoveryContext(toolContext, { compact: true }), true),
        measure("assignedCapabilities", () => session?.agentId ? resolveAssignedCapabilities(session.agentId, reference.logicalSessionId ?? reference.sessionId) : [], true),
        measure("assignmentRevision", () => mcpAssignmentRevisionForAgent(session?.agentId), true),
        measure("verification", () => canVerify ? readVerificationContext(reference.logicalSessionId ?? reference.sessionId) : null, true),
      ]);
      let baseContext = snapshot.baseContext;
      if (session?.sessionKind === "projectChat" && session.projectId) {
        if (referenceContext?.prompt) {
          baseContext = { ...baseContext, prompt: `${baseContext.prompt}\n\n${referenceContext.prompt}`,
            contextSections: [...(baseContext.contextSections ?? [
              { id: "project-context", prompt: baseContext.prompt, reusable: true }
            ]), { id: "context-references", prompt: referenceContext.prompt, reusable: true }] };
        }
      } else if (session?.sessionKind === "assistantChat") {
        baseContext = referenceContext;
        baseContext = {
          ...baseContext,
          prompt: [sessionResponsibilityInstructions("assistantChat"), baseContext?.prompt].filter(Boolean).join("\n\n")
        };

      }
      const handoff = session?.sessionKind === "worker"
        ? await measure("handoff", () => sessionApplicationService.coordinationTurns?.handoffContext(reference)) : null;
      if (messageContext.preparingOrdinary) {
        const recallForMessage = recallScope && await memoryRecallService?.prepareOrdinaryRecall?.(recallScope);
        return async context => {
          const mentions = context.message?.mentions ?? [];
          const evidence = Boolean(context.source?.messageId && !Object.hasOwn(context, "directUserIntentContext")
            && !(reference.providerId === "codex-app-server" && toolHostService?.readCurrentEvidence));
          const legacyDiscussion = session?.external?.lastSettledTurnId?.startsWith("projectchat-readonly:");
          const inputs = mentions.length && !resolvePublishedMentions || evidence || legacyDiscussion
            ? await store.readMessageContextInputs({ reference: referenceIdentity(reference), mentions: resolvePublishedMentions ? [] : mentions,
              source: context.source, evidence, legacyDiscussion }) : {};
          return assemble(context, recallForMessage?.(context.dispatchAuditRecords ?? []),
            resolvePublishedMentions ? resolvePublishedMentions(session.id, mentions) : inputs.mentionContext,
            reference.providerId === "codex-app-server" && toolHostService?.readCurrentEvidence
              ? null : context.directUserIntentContext ?? inputs.directUserIntentContext, inputs.discussion);
        };
      }
      return assemble(messageContext, recallService, mentionContext, directUserIntentContext, discussion);

      async function assemble(messageContext, recallService, mentionContext, directUserIntentContext, discussion) {
        const currentMessage = conversationMessageText(messageContext.message);
        const source = messageContext.source;
        const personalChat = session?.sessionKind === "assistantChat" && isDirectUserMessageSource(source?.type)
          && !source.workerSessionId && !source.automationId && !source.operationId && !source.mailboxMessageId;
        // Published contexts can serve many sends between rebuilds. Read the
        // latest completed profile and resolve the current intent at send time.
        const topicProfile = memoryMessageProfile(currentMessage,
          memoryTopicService?.cachedProfile?.(topicSessionId) ?? initialProfile,
          { projectProfile: snapshot.projectProfile, personalChat });
        const discoveryContext = personalChat && session.agentId && toolDiscovery?.prompt
          && agentProviderRegistry.supports?.(reference.providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)
          && toolHostService.catalog?.canExecute("corptie_memory_search", toolContext)
          ? { ...toolDiscovery, prompt: toolDiscovery.prompt + "\n" + MEMORY_LOOKUP_GUIDANCE } : toolDiscovery;
        // Only the original conversation supplies messages for topic classification.
        if (topicSessionId === reference.sessionId) memoryTopicService?.noteMessage?.(session, currentMessage);
        let memoryContext = null, recallDecision = null, globalPreferenceContext = null;
        const globalPreferences = recallScope
          ? await measure("preferences", () => recallService?.applicablePreferences?.(recallScope,
            { ...topicProfile, taskTitle: snapshot.taskTitle ?? session.title }, currentMessage)) : null;
        if (globalPreferences?.memories.length) {
          const sections = globalPreferences.memories.map(memory => ({
            id: memorySectionId("preference", memory), reusable: true,
            prompt: preferencePrompt(memory, memorySectionId("preference", memory))
          }));
          globalPreferenceContext = { contextSections: sections, prompt: sections.map(s => s.prompt).join("\n\n"),
            globalPreferenceRecall: globalPreferences };
        }
        if (session?.agentId && recallService) {
          const recallOptions = {
            excludeIds: new Set(globalPreferences?.memories.map(memory => memory.id) ?? []),
            preferencesHandled: true, profile: topicProfile, deepRecall: messageContext.deepRecall === true,
            personalChat
          };
          const recall = await measure("recallState", () => recallService.hasStartupRecall?.(session.id)) === false
            ? await measure("startupRecall", () => recallService.startup(recallScope, { ...recallOptions, intent: currentMessage }))
            : await measure("turnRecall", () => recallService.turn(currentMessage, recallScope, recallOptions));
          recallDecision = recall;
          if (recall.memories.length > 0) {
            const sections = recall.memories.map(memory => ({
              id: memorySectionId("recall", memory), reusable: !messageContext.deepRecall,
              prompt: `<corptie_memory_recall mode="${recall.mode}" revision="${memory.snapshot_revision ?? 0}">\n- [${memory.kind}] ${memory.content}\n</corptie_memory_recall>`
            }));
            memoryContext = { contextSections: sections, prompt: sections.map(s => s.prompt).join("\n\n"), memoryRecall: recall };
          }
        }
        // Provider-native thread context remains Provider-owned. Ordinary sends
        // contain only this turn's Corptie product context and never replay chat
        // history from either Provider or session_items.
        const skillRoutingContext = { ...skillMcpTurnContext(assignmentRevision, assignedCapabilities),
          contextKey: "skill-routing", contextReusable: true };
        // Refresh presentation capabilities at Turn boundaries, including already
        // running/resumed Sessions whose Provider thread predates this contract.
        const presentationContext = { contextKey: "presentation", contextReusable: true,
          prompt: `<corptie_message_presentation>\n${CHART_PRESENTATION_INSTRUCTIONS}\n${INTERACTION_PRESENTATION_INSTRUCTIONS}\n</corptie_message_presentation>\n\nRole is reusable user configuration; Provider is the execution engine; Session is the only executor and authorization/collaboration actor. Historical Agent resource labels mean Role. Selecting a Role never grants permissions.` };
        const workflowContext = { prompt: canVerify
          ? DEVELOPMENT_WORKFLOW_INSTRUCTIONS + "\n" + VERIFICATION_WORKFLOW_INSTRUCTIONS
          : DEVELOPMENT_WORKFLOW_INSTRUCTIONS };
        const contexts = [workflowContext, verificationContext, directUserIntentContext, globalPreferenceContext, baseContext, firstRunGuide, discoveryContext, skillRoutingContext,
          presentationContext, mentionContext, memoryContext, discussion]
          .filter((item) => item?.prompt);
        const recordInjection = async (globalIncluded, recallIncluded) => {
          if (globalPreferences && globalIncluded) await recallService.markInjection?.(globalPreferences, "context_included");
          if (!recallDecision) return;
          const status = recallDecision.memories.length === 0 ? "not_selected"
            : recallIncluded ? "context_included" : "not_selected";
          await recallService.markInjection?.(recallDecision, status);
        };
        if (contexts.length === 0) {
          await measure("recordInjection", () => recordInjection(false, false));
          reportTiming();
          return null;
        }
        if (session?.sessionKind === "worker") {
          const result = mergeWorkerSessionContexts({
            baseContext,
            directUserIntentContext,
            memoryContext,
            mentionContext,
            referenceContext,
            workflowPrompt: workflowContext.prompt,
            requiredContexts: [verificationContext, globalPreferenceContext, discoveryContext, skillRoutingContext, presentationContext, discussion,
              handoff].filter(Boolean)
          });
          await measure("recordInjection", () => recordInjection(Boolean(result), Boolean(result.memoryRecall)));
          reportTiming();
          return { ...result, globalPreferenceRecall: globalPreferences };
        }
        await measure("recordInjection", () => recordInjection(true, Boolean(memoryContext)));
        reportTiming();
        if (contexts.length === 1) return { ...contexts[0], globalPreferenceRecall: globalPreferences };
        return {
          ...baseContext,
          prompt: contexts.map((item) => item.prompt).join("\n\n"),
          contextSections: [
            { id: "execution-workflow", prompt: workflowContext.prompt, reusable: true },
            { id: "verification-state", prompt: verificationContext?.prompt ?? "", reusable: true },
            { id: "direct-user-evidence", prompt: directUserIntentContext?.prompt ?? "", reusable: false },
            ...(globalPreferenceContext?.contextSections ?? []),
            ...(baseContext?.contextSections ?? [{ id: "base-context", prompt: baseContext?.prompt ?? "", reusable: true }]),
            ...(firstRunGuide ? [{ id: "first-run-product-guide", prompt: firstRunGuide.prompt, reusable: true }] : []),
            { id: "tool-discovery", prompt: discoveryContext?.prompt ?? "", reusable: true },
            { id: "skill-routing", prompt: skillRoutingContext.prompt, reusable: true },
            { id: "presentation", prompt: presentationContext.prompt, reusable: true },
            { id: "mentions", prompt: mentionContext?.prompt ?? "", reusable: false },
            ...(memoryContext?.contextSections ?? []),
            ...(discussion ? [{ id: discussion.contextKey, prompt: discussion.prompt, reusable: false }] : [])
          ],
          memoryRecall: memoryContext?.memoryRecall ?? null,
          globalPreferenceRecall: globalPreferences
        };
      }
    },
    standaloneMemoryAudit: memoryRecallService?.forDispatch ? {
      stage: (sessionId, records) => store.stageStandaloneMemoryAudit(sessionId, records),
      settle: (sessionId, ids, status) => store.settleStandaloneMemoryAudit(sessionId, ids, status)
    } : null,
    observeMemoryDispatch: async (recall, status) => await memoryRecallService.markInjection?.(recall, status),
    bindCreatedSession: async ({ providerId, session, input, context }) => {
      const shadow = ["coordination-request", "coordination-shadow"].includes(context.source);
      if (shadow && (input.sessionKind !== "worker" || (input.toolHost?.actorId && input.toolHost.actorId !== context.actorId))) {
        throw Object.assign(new Error("Coordination actor does not match the reservation."), { code: "COORDINATION_RESERVATION_INVALID" });
      }
      const productId = shadow ? `session:${randomUUID()}` : context.reservedSessionId;
      const productSession = productId ? {
        ...session, id: productId,
        external: { ...session.external, sessionId: session.external?.sessionId ?? session.external?.threadId ?? session.id }
      } : session;
      const created = shadow ? { projectId: context.projectId, sessionKind: "worker", workerSessionId: null }
        : await store.persistCreatedProviderSession({ providerId, session: productSession,
        input: { actorId: input.toolHost?.actorId ?? context.actorId ?? null, sessionKind: input.sessionKind },
        context: creationScope(context) });
      const logical = await ensureLogicalRouteForProviderSession({ ...productSession,
        projectId: created.projectId, sessionKind: created.sessionKind, workerSessionId: created.workerSessionId }, providerId, {
        ...(shadow && { shadowCreation: creationScope(context) }),
        ...(context.reservedBindingId ? { bindingId: context.reservedBindingId,
          providerMetadata: { toolDelivery: "restricted_gateway" } } : {}),
        parentLogicalSessionId: context.shadowOwnerSessionId ? null : context.parentLogicalSessionId ?? null,
        instructionSources: input.instructionSources,
        runtimeWorkspaceRoots: input.runtimeWorkspaceRoots,
        approvalPolicy: input.approvalPolicy,
        sandbox: input.sandbox
      });
      if (context.reservedSessionId && !context.shadowOwnerSessionId && input.sessionKind === "worker"
          && (logical?.logicalSessionId !== context.workerSessionId || logical?.legacySessionId !== context.reservedSessionId
            || logical.activeBinding?.state !== "active" || !logical.activeBinding.bindingId || logical.activeBinding.providerId !== providerId
            || !logical.activeBinding.providerSessionId)) {
        throw Object.assign(new Error("The Provider did not bind the reserved Worker Session."), {
          code: "SESSION_BINDING_CHANGED", statusCode: 409
        });
      }
      if (!logical) return null;
      const reference = { sessionId: logical.legacySessionId, logicalSessionId: logical.logicalSessionId,
        bindingId: logical.activeBinding?.bindingId ?? null, routingVersion: logical.routingVersion,
        providerId, providerSessionId: logical.activeBinding?.providerSessionId ?? null };
      const bound = shadow ? logical.shadowSession : await store.commitCreatedSessionReservation(reference, creationScope(context));
      if (shadow && (!bound || bound.id !== productId || bound.workerSessionId !== context.workerSessionId
          || logical.logicalSessionId !== productId || bound.sessionPurpose !== "coordinationShadow")) {
        throw Object.assign(new Error("Invalid coordination Session binding."), { code: "COORDINATION_RESERVATION_INVALID" });
      }
      return { ...reference, session: bound ?? created };
    },
    resolveRenameReference: id => requireSessionReference(id, { storedRead: true }),
    persistRenamedSession: ({ reference, title }) => store.renameSession(reference.sessionId, title),
    persistModelSelection: input => store.persistSessionModelConfiguration({ ...input, reference: referenceIdentity(input.reference) }),
    persistPermissions: (reference, permissions, expectedPermissionRevision) =>
      store.persistSessionPermissions({ reference: referenceIdentity(reference), permissions, expectedPermissionRevision }),
    removeSessionBinding: async ({ reference, context, providerResult, providerError }) => {
      const identity = referenceIdentity(reference);
      if (context?.reservedSessionId === reference.sessionId) {
        return store.resetStartupSessionBinding(identity, context.reason ?? "Session 启动失败。");
      }
      const job = await store.removeSessionApplicationBinding(identity, { providerDeleted: !providerError && providerResult !== false });
      return erasure.drain(job, context);
    }
  });
  sessionApplicationService.replaySessionErasures = erasure.replay;
  return sessionApplicationService;
}

function referenceIdentity(reference) {
  return Object.fromEntries(["sessionId", "logicalSessionId", "bindingId", "routingVersion", "providerId", "providerSessionId"].map(key => [key, reference[key] ?? null]));
}
function creationScope(context = {}) {
  return Object.fromEntries(["source", "actorId", "projectId", "workerSessionId", "shadowOwnerSessionId", "requestId", "previousShadowId", "expectedOwnerBindingId", "expectedRequirementRevision"].map(key => [key, context[key] ?? null]));
}

function memorySectionId(prefix, memory) {
  const id = memory.id ?? JSON.stringify([memory.owner_type, memory.kind, memory.content]);
  return prefix + "-" + createHash("sha256").update(id).digest("hex");
}

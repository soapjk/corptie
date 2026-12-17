import { codexNotificationType, mapCodexProviderNotification, recoveredFinalItemEvent } from "../application/providerEventEnvelope.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { OrderedProviderIngress } from "../application/orderedProviderIngress.mjs";
import { isConversationEvent, readProviderIngressContext } from "../application/persistProviderFact.mjs";
import { isCompletedCodexAnswer, recoverCodexAnswers } from "./codexLiveThreadCache.mjs";

// Codex transport notifications enter the shared Provider event pipeline.
// Product terminal lifecycle handling remains an injected provider-neutral port.
export function createCodexNotificationReceiver({
  publishLiveProviderEvent, store, codexRuntime, sessionStateDiagnostics, requireSessionReference,
  chatResourceService, agentProviderRegistry, providerEventIngestion, now,
  scheduleCodexChoiceParseForText, handleCommittedProviderTerminalLifecycle
}) {
  const ingress = new OrderedProviderIngress();
  function handleCodexAppServerNotificationSafely(message) {
    const key = message?.params?.threadId;
    const type = codexNotificationType(message);
    if (!key || !type) return Promise.resolve();
    const { method, params } = message;
    const critical = isConversationEvent(type);
    // Native runtime caches may advance to the next Turn while the database
    // is awaited. Capture the event's items before the first async boundary.
    let liveItems;
    try {
      liveItems = [];
      if (method === "turn/completed") {
        liveItems = codexRuntime.liveItemsForThread(key).filter(item => item.turnId === params.turn?.id
          && ((item.type === "imageView" && item.text?.trim() && !item.images?.length)
            || (type === "turn.completed" && isCompletedCodexAnswer(item, params.turn?.id))));
      } else if (method === "corptie/codexApprovalRequested" && !params.item) {
        liveItems = codexRuntime.liveItemsForThread(key).filter(item => item.id === `${key}:app-server-approval:${params.requestId}`);
      } else if (params.item?.id && (method === "item/completed" || method === "item/started" || method === "corptie/acpItemUpdated")) {
        const item = codexRuntime.liveItemForThread(key, params.item.id);
        if (item) liveItems = [item];
        if (method === "item/completed" && item?.type === "agentMessage" && params.item.text?.trim()) {
          liveItems = [{ ...item, text: params.item.text, status: "completed" }];
        }
      }
    }
    catch (error) { return reportFailure(message, error); }
    const receivedAt = now();
    const pending = publishLiveProviderEvent?.("codex-app-server", key, binding => mapCodexProviderNotification({
      message, binding, liveItems, receivedAt,
      structuredPlanEvents: agentProviderRegistry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS)
    }));
    if (pending?.method === "ingestProviderEvent" && type === "turn.completed" && liveItems.length) pending.finalItems = liveItems;
    return ingress.run(key, { message, liveItems, receivedAt, type }, input => handleNotification(input, pending), critical,
      pending?.method === "ingestProviderEvent" && (() => providerEventIngestion.ingest(pending.args[0], pending)))
      .catch(error => reportFailure(message, error));
  }

  async function handleNotification({ message, liveItems, receivedAt, type }, pending) {
    const method = message?.method ?? "unknown";
    const threadId = message?.params?.threadId ?? null;
    if (!threadId) return;
    if (method === "item/started" || method === "item/completed") {
      const tool = providerEventIngestion.tools?.accept("codex-app-server", threadId,
        binding => mapCodexProviderNotification({ message, binding, liveItems, receivedAt }));
      if (tool) return tool;
    }
    const context = await readProviderIngressContext(store, "codex-app-server", threadId, isConversationEvent(type),
      type === "turn.completed" ? message.params.turn?.id : null);
    const logical = context.logicalRoute;
    const sessionId = logical?.legacySessionId ?? (threadId ? `codex:${threadId}` : null);
    if (method === "turn/completed" && threadId && sessionId) {
      const pendingImages = liveItems.filter((item) =>
        item?.type === "imageView"
        && typeof item.text === "string"
        && item.text.trim()
        && (!Array.isArray(item.images) || item.images.length === 0)
      );
      if (pendingImages.length > 0) {
        await materializeCodexTurnImages({ threadId, sessionId, items: pendingImages });
      }
    }
    if (sessionId) {
      sessionStateDiagnostics.record(sessionId, "providerReceived", {
        providerId: "codex-app-server",
        threadId,
        turnId: message?.params?.turn?.id ?? message?.params?.turnId ?? null,
        eventName: method
      });
    }
    try {
      const result = await handleCodexAppServerNotification(message, context, liveItems, receivedAt, pending);
      if (sessionId && ["turn/completed", "error"].includes(method)) {
        const persisted = result?.session;
        sessionStateDiagnostics.record(sessionId, "persisted", {
          status: persisted?.status ?? null,
          eventName: method
        });
      }
    } catch (error) {
      await reportFailure(message, error, context);
    }
  }

  async function reportFailure(message, error, context = null) {
    const threadId = message?.params?.threadId ?? null, method = message?.method ?? "unknown";
    const sessionId = context?.logicalRoute?.legacySessionId ?? (threadId ? `codex:${threadId}` : null);
    try {
      console.error(`[provider-notification] isolated failure provider=codex-app-server session=${sessionId ?? "unknown"} thread=${threadId ?? "unknown"} event=${method} code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
      if (sessionId) {
        sessionStateDiagnostics.record(sessionId, "providerError", {
          eventName: method,
          code: error?.code ?? null,
          error: error?.message ?? String(error)
        });
        const binding = context?.binding ?? (threadId
          ? (await store.readProviderIngressContext("codex-app-server", threadId)).binding : null);
        if (binding) await store.markProviderIngressDegraded(binding.bindingId, now());
      }
    } catch { /* Reporting an unavailable database cannot reject an SDK callback. */ }
  }

  async function materializeCodexTurnImages({ threadId, sessionId, items }) {
    const reference = await requireSessionReference(sessionId);
    for (const item of items) {
      try {
        const imported = await chatResourceService.importImage(reference, {
          sourcePath: item.text,
          preserveOriginal: false
        });
        item.images = [{ managedPath: imported.managedPath, originalPath: null }];
        attachCurrentImage(threadId, item);
      } catch (error) {
        console.warn(`[chat-image] could not materialize Provider image session=${sessionId} path=${item.text} code=${error?.code ?? "unknown"}`);
        // Mark the attempt so the terminal notification proceeds and the UI can
        // render a missing-image placeholder instead of retrying forever.
        item.images = [{ managedPath: chatResourceService.missingImagePath(reference, item.id), originalPath: null }];
        attachCurrentImage(threadId, item);
      }
    }
  }

  function attachCurrentImage(threadId, item) {
    const current = codexRuntime.liveItemsForThread(threadId).find(value => value.id === item.id);
    if (current && current.turnId === item.turnId) codexRuntime.attachManagedImagesToLiveItem(threadId, item.id, item.images);
  }

  async function handleCodexAppServerNotification(message, context, liveItems, receivedAt, pending) {
    const method = message?.method;
    const params = message?.params ?? {};
    const threadId = params.threadId;
    if (!threadId) {
      return;
    }
    const logicalRoute = context.logicalRoute;
    const sessionId = logicalRoute?.legacySessionId ?? `codex:${threadId}`;
    const managedSession = context.session;
    if (method === "thread/name/updated") {
      // The Provider's native Thread title is execution metadata, not Corptie
      // product state. User/API rename commands persist the Corptie title and may
      // mirror it outward; a reverse Provider callback must never overwrite it.
      return;
    }
    // Provider-switch route commits deliberately invalidate the old Provider's
    // cached projection. The durable stable projection remains a valid base for
    // the first notification from the new active thread and must not cause that
    // notification (especially turn/completed) to be dropped.
    const session = managedSession;
    if (!session) {
      if (pending?.method === "ingestProviderEvent") await store.conversationPersistence?.forget(pending);
      return;
    }

    const providerBinding = context.binding;
    // Supported Provider notifications always enter the same Inbox, including
    // notifications whose Binding cannot be resolved. The synthetic identity is
    // intentionally unresolvable so Ingestion durably quarantines the event
    // instead of falling back to a second Timeline/Session projection.
    const envelopeBinding = providerBinding ?? {
      bindingId: `unresolved:codex-app-server:${threadId}`,
      providerId: "codex-app-server",
      providerSessionId: threadId,
      logicalSessionId: logicalRoute?.logicalSessionId ?? null,
      routingVersion: Number(logicalRoute?.routingVersion ?? 1)
    };
    const providerEnvelope = mapCodexProviderNotification({
      message,
      binding: envelopeBinding,
      liveItems,
      structuredPlanEvents: agentProviderRegistry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS),
      receivedAt
    });
    if (providerEnvelope) {
      if (providerEnvelope.type === "turn.completed" && providerBinding) {
        const items = recoverCodexAnswers(providerEnvelope.turnId, liveItems, context.missingFinalItems, context.completedFinalItemIds);
        for (const item of items) {
          const result = await providerEventIngestion.ingest(recoveredFinalItemEvent(envelopeBinding, item, receivedAt));
          if (!["applied", "duplicate"].includes(result.status)) {
            if (pending?.method === "ingestProviderEvent") await store.conversationPersistence?.forget(pending);
            return result;
          }
        }
        // The normal ingress read has accounted for the cached answers.
        // Only crash replay or an overflowing ingress needs the fallback.
        if (pending?.finalItems) pending.finalItems = undefined;
      }
      const ingestion = await providerEventIngestion.ingest(providerEnvelope, pending);
      if (ingestion.status === "applied") {
        await handleCommittedCodexProviderEvent({
          event: ingestion.event,
          projection: ingestion.projection,
          logicalRoute: ingestion.logicalRoute,
          threadId
        });
      } else if (ingestion.status === "quarantined") {
        sessionStateDiagnostics.record(sessionId, "providerEventQuarantined", {
          eventName: method,
          code: ingestion.code,
          bindingId: providerEnvelope.bindingId
        });
      }
      return ingestion;
    }
  }

  async function handleCommittedCodexProviderEvent({ event, projection, logicalRoute, threadId }) {
    const nextSession = projection?.session;
    if (!nextSession) return;

    const terminal = ["turn.completed", "turn.failed", "turn.cancelled"].includes(event.type);
    if (!terminal) return;
    const failed = event.type === "turn.failed";
    const cancelled = event.type === "turn.cancelled";
    if (!failed && !cancelled && event.turnId) {
      // Terminal envelopes never carry items. The final answer is already
      // persisted by its own incremental event, so read it from the store —
      // the same source the projector's terminal outcome uses.
      try {
        const turnItems = (await store.getItemsForTurn?.(nextSession.id, event.turnId,
          nextSession.external?.provider)) ?? [];
        const latestAgentMessage = [...turnItems].reverse().find((item) =>
          item?.type === "agentMessage"
          && item?.presentationRole === "final_answer"
          && typeof item.text === "string"
          && item.text.trim()
        );
        if (latestAgentMessage?.text) {
          await scheduleCodexChoiceParseForText(threadId, latestAgentMessage.text, nextSession.id);
        }
      } catch (error) {
        // Choice suggestions are optional. A committed turn must still settle.
        console.warn(`[codex-choice] final answer processing failed session=${nextSession.id} turn=${event.turnId} error=${error?.message ?? error}`);
      }
    }

    await handleCommittedProviderTerminalLifecycle({ event, projection, logicalRoute });
  }
  return { handleCodexAppServerNotificationSafely, close: () => ingress.close() };
}

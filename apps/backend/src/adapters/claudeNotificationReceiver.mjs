import { mapClaudeProviderEvent, mapClaudeTurnSettled } from "../application/providerEventEnvelope.mjs";
import { OrderedProviderIngress } from "../application/orderedProviderIngress.mjs";
import { isConversationEvent, readProviderIngressContext } from "../application/persistProviderFact.mjs";

// Native envelopes and settled callbacks share one physical-Session queue and
// the same provider-neutral committed terminal lifecycle as other adapters.
export function createClaudeNotificationReceiver({
  publishLiveProviderEvent, store, emitEvent, sessionWithLogicalWorkspace, providerEventIngestion,
  sessionStateDiagnostics, now, handleCommittedProviderTerminalLifecycle
}) {
  if (typeof handleCommittedProviderTerminalLifecycle !== "function") {
    throw new TypeError("Claude ingress requires the shared terminal lifecycle.");
  }
  const ingress = new OrderedProviderIngress();

  async function commitManagedClaudeWorkspaceRoute(event) {
    const { logicalRoute, session } = await store.readProviderWorkspaceContext(event.logicalSessionId);
    if (!session) return;
    await emitEvent("SessionWorkspaceSwitched", {
      session: await sessionWithLogicalWorkspace(session, logicalRoute), ...event
    }, { sessionId: logicalRoute.legacySessionId });
  }

  function submit(event, settled) {
    const receivedAt = now();
    const pending = publishLiveProviderEvent?.("claude-sdk", event?.providerSessionId, binding =>
      (settled ? mapClaudeTurnSettled : mapClaudeProviderEvent)({ event, binding, receivedAt }));
    return ingress.run(event?.providerSessionId ?? "unbound", { event, settled, receivedAt }, input => process(input, pending),
      settled || isConversationEvent(event?.type),
      pending?.method === "ingestProviderEvent" && (() => providerEventIngestion.ingest(pending.args[0], pending)))
      .catch(error => reportFailure(event, error));
  }

  async function process({ event, settled, receivedAt }, pending) {
    let context;
    try {
      if (!settled && event?.type?.startsWith("tool.")) {
        const tool = providerEventIngestion.tools?.accept("claude-sdk", event.providerSessionId,
          binding => mapClaudeProviderEvent({ event, binding, receivedAt }));
        if (tool) return tool;
      }
      context = await readProviderIngressContext(store, "claude-sdk", event.providerSessionId, settled || isConversationEvent(event.type));
      const logical = context.logicalRoute, sessionId = logical?.legacySessionId;
      if (sessionId) sessionStateDiagnostics.record(sessionId, "providerReceived", {
        providerId: "claude-sdk", turnId: event.turnId ?? null,
        eventName: settled ? `turn/${event.status ?? "settled"}` : event.type
      });
      const binding = context.binding ?? {
        bindingId: `unresolved:claude-sdk:${event.providerSessionId}`,
        providerId: "claude-sdk", providerSessionId: event.providerSessionId,
        logicalSessionId: logical?.logicalSessionId ?? null, routingVersion: Number(logical?.routingVersion ?? 1)
      };
      const envelope = (settled ? mapClaudeTurnSettled : mapClaudeProviderEvent)({ event, binding, receivedAt });
      if (!envelope) return;
      const receipt = await providerEventIngestion.ingest(envelope, pending);
      if (receipt.status === "applied") {
        await handleCommittedProviderTerminalLifecycle({ event: receipt.event, projection: receipt.projection,
          logicalRoute: receipt.logicalRoute });
        if (sessionId) sessionStateDiagnostics.record(sessionId, "persisted", {
          status: receipt.session?.status ?? null, eventName: envelope.type
        });
      } else if (receipt.status === "quarantined" && sessionId) {
        sessionStateDiagnostics.record(sessionId, "providerEventQuarantined", {
          eventName: envelope.type, code: receipt.code, bindingId: binding.bindingId
        });
      }
      return receipt;
    } catch (error) { await reportFailure(event, error, context); }
  }

  async function reportFailure(event, error, context = null) {
    try {
      console.error(`[provider-notification] isolated failure provider=claude-sdk event=${event?.type ?? event?.status ?? "unknown"} code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
      context ??= await store.readProviderIngressContext("claude-sdk", event?.providerSessionId);
      if (context.session) sessionStateDiagnostics.record(context.session.id, "providerError", {
        eventName: event?.type ?? event?.status ?? "unknown", code: error?.code ?? null, error: error?.message ?? String(error)
      });
      if (context.binding) await store.markProviderIngressDegraded(context.binding.bindingId, now());
    } catch { /* Diagnostics cannot create an unhandled SDK callback rejection. */ }
  }

  return { commitManagedClaudeWorkspaceRoute,
    handleClaudeProviderEventSafely: event => submit(event, false),
    handleClaudeTurnSettledSafely: event => submit(event, true), close: () => ingress.close() };
}

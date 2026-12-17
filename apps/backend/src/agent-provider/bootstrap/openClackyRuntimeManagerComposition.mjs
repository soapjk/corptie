import { OpenClackyManager, mergeOpenClackyRuntimeInstructions } from "../../adapters/openClackyManager.mjs";
import { collaborationRuntimeInstructions } from "../../application/collaborationRuntimeInstructions.mjs";
import { mapOpenClackyProviderChange, openClackyEventType } from "../../application/providerEventEnvelope.mjs";
import { OrderedProviderIngress } from "../../application/orderedProviderIngress.mjs";
import { isConversationEvent, readProviderIngressContext } from "../../application/persistProviderFact.mjs";

export function createOpenClackyRuntimeManager({
  publishLiveProviderEvent, configuredOpenClackyBaseURL, managedOpenClackyRuntime,
  corptieOpenClackyRuntimePaths, store, eventStore, executeToolCall,
  collaborationAgentContextInstructions, sessionStateDiagnostics,
  providerEventIngestion, handleCommittedProviderTerminalLifecycle, now
}) {
  if (typeof eventStore?.readProviderIngressContext !== "function") {
    throw new TypeError("OpenClacky ingress requires the asynchronous domain Store.");
  }
  const ingress = new OrderedProviderIngress();
  const manager = new OpenClackyManager({
    baseURL: configuredOpenClackyBaseURL ?? managedOpenClackyRuntime.baseURL,
    accessKey: process.env.OPENCLACKY_ACCESS_KEY,
    ensureRuntime: managedOpenClackyRuntime ? () => managedOpenClackyRuntime.ensureRunning() : null,
    stopRuntime: managedOpenClackyRuntime ? () => managedOpenClackyRuntime.stop() : null,
    runtimeDirectory: corptieOpenClackyRuntimePaths.runtimeRoot,
    resolveOwnedSessionIds: () => eventStore.listActiveProviderSessionIds("openclacky"),
    featureFlags: {
      toolHostBridge: store.settings().openclackyBridge?.toolHostBridge !== false,
      workspaceTransition: store.settings().openclackyBridge?.workspaceTransition !== false
    },
    onToolCall: executeToolCall,
    resolveSessionBootstrap: async (input) => {
      const actorId = input.toolHost?.actorId ?? input.actorId ?? null;
      const metadata = input.toolHost?.metadata ?? input.metadata ?? null;
      const agentContext = actorId ? await collaborationAgentContextInstructions(actorId, metadata) : "";
      // Preserve the recovery ReplayManifest beside ordinary Session instructions.
      const runtimeInstructions = mergeOpenClackyRuntimeInstructions(
        actorId ? collaborationRuntimeInstructions(actorId, metadata) : null,
        input.runtimeInstructions
      );
      const systemPrompt = [agentContext].filter(Boolean).join("\n\n") || null;
      return {
        body: {
          runtime_directory: corptieOpenClackyRuntimePaths.runtimeRoot,
          ...(systemPrompt ? { system_prompt_append: systemPrompt } : {}),
          ...(runtimeInstructions ? { runtime_instructions: runtimeInstructions } : {}),
          ...(metadata ? { corptie_metadata: metadata } : {})
        },
        summary: {
          hasSystemPrompt: Boolean(systemPrompt),
          hasRuntimeInstructions: Boolean(runtimeInstructions),
          runtimeDirectory: corptieOpenClackyRuntimePaths.runtimeRoot,
          scope: metadata ?? null
        }
      };
    },
    onSessionChanged: change => {
      const receivedAt = now();
      const critical = isConversationEvent(openClackyEventType(change.event?.type));
      let pending;
      if (change.event) {
        const physicalId = String(change.event.session_id ?? change.sessionId ?? change.session?.id ?? "").replace(/^openclacky:/, "");
        pending = publishLiveProviderEvent?.("openclacky", physicalId, binding => mapOpenClackyProviderChange({
          change, binding, receivedAt
        }));
      }
      return ingress.run(change.event?.session_id ?? change.sessionId ?? change.session?.id ?? "unbound", change, async change => {
      const sessionId = change.session?.id
        ?? (change.sessionId ? `openclacky:${String(change.sessionId).replace(/^openclacky:/, "")}` : null);
      const providerEvent = change.event ?? null;
      if (!providerEvent) return;
      const providerEventType = String(providerEvent?.type ?? "");
      if (sessionId) {
        sessionStateDiagnostics.record(sessionId, "providerReceived", {
          providerId: "openclacky",
          turnId: providerEvent?.turn_id ?? null,
          eventName: providerEventType || change.type || "session-changed"
        });
      }
      try {
        const physicalSessionId = String(providerEvent?.session_id ?? change.sessionId ?? sessionId ?? "")
          .replace(/^openclacky:/, "");
        if (providerEventType.startsWith("tool_")) {
          const tool = providerEventIngestion.tools?.accept("openclacky", physicalSessionId,
            binding => mapOpenClackyProviderChange({ change, binding, receivedAt }));
          if (tool) return tool;
        }
        const context = physicalSessionId
          ? await readProviderIngressContext(eventStore, "openclacky", physicalSessionId, critical) : {};
        const logical = context.logicalRoute, providerBinding = context.binding;
        if (providerEvent) {
          const envelopeBinding = providerBinding ?? {
            bindingId: `unresolved:openclacky:${physicalSessionId || "unknown"}`,
            providerId: "openclacky",
            providerSessionId: physicalSessionId || "unknown",
            logicalSessionId: logical?.logicalSessionId ?? null,
            routingVersion: Number(logical?.routingVersion ?? 1)
          };
          const envelope = mapOpenClackyProviderChange({
            change, binding: envelopeBinding, receivedAt
          });
          if (envelope) {
            const ingestion = await providerEventIngestion.ingest(envelope, pending);
            if (ingestion.status === "applied") {
              await handleCommittedProviderTerminalLifecycle({
                event: ingestion.event,
                projection: ingestion.projection,
                logicalRoute: ingestion.logicalRoute
              });
            }
            if (sessionId && providerEventType === "task_finished") {
              sessionStateDiagnostics.record(sessionId, "persisted", {
                status: ingestion.session?.status ?? null,
                eventName: providerEventType
              });
            }
            if (ingestion.status === "quarantined" && sessionId) {
              sessionStateDiagnostics.record(sessionId, "providerEventQuarantined", {
                eventName: providerEventType,
                code: ingestion.code,
                bindingId: envelope.bindingId
              });
            }
            return;
          }
        }
        // Command-result callbacks are not product-state events. Only real-time
        // Provider events may project execution or Timeline state here.
        if (!providerEvent) return;
      } catch (error) {
        console.error(`[provider-notification] isolated failure provider=openclacky session=${sessionId ?? "unknown"} event=${providerEventType || change.type || "unknown"} code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
        if (sessionId) {
          sessionStateDiagnostics.record(sessionId, "providerError", {
            eventName: providerEventType || change.type || "unknown",
            code: error?.code ?? null,
            error: error?.message ?? String(error)
          });
          const physicalSessionId = String(providerEvent?.session_id ?? change.sessionId ?? sessionId)
            .replace(/^openclacky:/, "");
          const binding = (await eventStore.readProviderIngressContext("openclacky", physicalSessionId)).binding;
          if (binding) await eventStore.markProviderIngressDegraded(binding.bindingId, now());
        }
      }
    }, critical, pending?.method === "ingestProviderEvent" && (() => providerEventIngestion.ingest(pending.args[0], pending))).catch(async error => {
      try {
        console.warn(`[provider-notification] openclacky ingress unavailable code=${error?.code ?? "unknown"}`);
        const physical = String(change.event?.session_id ?? change.sessionId ?? change.session?.id ?? "").replace(/^openclacky:/, "");
        if (physical) {
          const { binding } = await eventStore.readProviderIngressContext("openclacky", physical);
          if (binding) await eventStore.markProviderIngressDegraded(binding.bindingId, now());
        }
      } catch { /* Reporting cannot reject an SDK callback. */ }
    });
    }
  });
  manager.closeIngress = () => ingress.close();
  return manager;
}

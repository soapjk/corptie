import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { recoveredFinalItemEvent } from "./providerEventEnvelope.mjs";
import { TurnExecutionProbeScheduler } from "./turnExecutionProbeScheduler.mjs";
import { providerExecutionIdentity } from "../store/providerEventDomainContract.mjs";

export function createTurnExecutionProbe({ store, registry, ingestion, onTerminal, onRunning = () => {}, onUncertain = () => {}, now, enabled = true }) {
  const isCurrent = async entry => (await store.readProviderTurnContext(providerExecutionIdentity(entry))).isCurrent;
  return new TurnExecutionProbeScheduler({
    supports: providerId => enabled && registry.get(providerId).descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.TURN_EXECUTION_PROBE),
    isCurrent,
    probe: async entry => {
      const context = await store.readProviderTurnContext(providerExecutionIdentity(entry), true);
      if (!context.isCurrent) throw Object.assign(new Error("Execution changed before Provider probe."), { code: "STALE_EXECUTION_OBSERVATION" });
      return registry.invoke(entry.providerId, AGENT_PROVIDER_CAPABILITIES.TURN_EXECUTION_PROBE, {
        sessionId: entry.sessionId, logicalSessionId: context.logicalRoute.logicalSessionId,
        bindingId: entry.bindingId, routingVersion: entry.routingVersion,
        providerId: entry.providerId, providerSessionId: entry.providerSessionId,
        metadata: { session: context.session, legacySessionId: entry.sessionId, nativeTurnId: context.turn?.native_turn_id,
          providerMetadata: context.logicalRoute.activeBinding?.providerMetadata ?? {} }
      }, entry.turnId, context.missingFinalItems ?? []);
    },
    onResult: async (entry, result) => {
      if (!await isCurrent(entry)) return;
      console.info(`[turn-probe] session=${entry.sessionId} binding=${entry.bindingId} turn=${entry.turnId} state=${result.state} code=${result.reasonCode} confirmed=${result.confirmed}`);
      if (result.state === "running") {
        await onRunning(entry);
        const retry = result.capacityRetry;
        if (retry && retry.retryAt !== entry.lastCapacityRetryAt) {
          const timestamp = now();
          const receipt = await ingestion.ingestObservation(entry, { schemaVersion: 1,
            providerId: entry.providerId, providerSessionId: entry.providerSessionId, bindingId: entry.bindingId,
            logicalSessionId: entry.logicalSessionId, routingVersion: entry.routingVersion, turnId: entry.turnId,
            providerEventId: `capacity:${entry.bindingId}:${entry.turnId}:${retry.retryAt}`, providerSequence: null,
            type: "provider.error", occurredAt: timestamp, receivedAt: timestamp,
            payload: { error: { code: retry.code ?? "MODEL_AT_CAPACITY", message: retry.code === "MODEL_RATE_LIMITED" ? "模型限流" : "模型容量已满" },
              capacityRetry: retry, willRetry: true, failureScope: "turn" }, rawPayload: { source: "turn_execution_probe" } });
          if (["applied", "duplicate"].includes(receipt.status)) entry.lastCapacityRetryAt = retry.retryAt;
        }
      }
      const observationKey = `${result.state}:${result.reasonCode}`;
      if (result.state === "unknown" && entry.lastProbeObservation !== observationKey) {
        await onUncertain({ ...entry, probeReasonCode: result.reasonCode });
      }
      entry.lastProbeObservation = observationKey;
      const terminal = result.state === "terminal" && ["completed", "failed", "cancelled"].includes(result.terminalStatus);
      const absent = result.state === "absent" && result.confirmed;
      if (!terminal && !absent) return;
      // Unknown outcome is never promoted to success or replayed automatically.
      const status = terminal ? result.terminalStatus : "failed";
      const timestamp = now();
      const event = { schemaVersion: 1, providerId: entry.providerId,
        providerSessionId: entry.providerSessionId, bindingId: entry.bindingId,
        logicalSessionId: entry.logicalSessionId, routingVersion: entry.routingVersion,
        providerEventId: `corptie:turn-probe:${entry.bindingId}:${entry.turnId}:${status}`,
        providerSequence: null, turnId: entry.turnId, type: `turn.${status}`,
        occurredAt: timestamp, receivedAt: timestamp,
        payload: { nativeType: "corptie.turn_execution_probe", status,
          executionProbe: { schemaVersion: 1, state: result.state, source: result.source,
            observedAt: result.observedAt ?? timestamp, reasonCode: result.reasonCode },
          suppressAutomaticContinuation: true,
          ...(status === "failed" ? { error: { code: absent ? "PROVIDER_EXECUTION_OUTCOME_UNKNOWN" : "PROVIDER_TURN_FAILED",
            message: absent ? "Provider 已确认无活动轮次；本轮原始结束结果未恢复。请先核对操作结果，不要直接重复执行。" : "Provider 查询确认本轮执行失败。" } } : {}) },
        rawPayload: { source: "turn_execution_probe" } };
      for (const item of result.recoveredItems ?? []) {
        if (item.turnId !== entry.turnId) throw new Error("Recovered item has a different turn ID.");
        const repaired = await ingestion.ingestObservation(entry, recoveredFinalItemEvent(entry, item, timestamp));
        if (!["applied", "duplicate"].includes(repaired.status)) return;
      }
      const receipt = await ingestion.ingestObservation(entry, event);
      if (receipt.status === "applied") await onTerminal({ event: receipt.event, projection: receipt.projection,
        logicalRoute: receipt.logicalRoute });
    }
  });
}

import { logError } from "../utils/errorDiagnostics.mjs";
import { providerExecutionIdentity } from "../store/providerEventDomainContract.mjs";
import { timelineNotice } from "../domain/timelineItemContract.mjs";
// Watchdog policy bridges timers to the same durable Provider event path used
// by normal execution. Terminal projection precedes best-effort interruption.
export function createProviderResponseHandlers({
  store, providerEventIngestion, sessionApplicationService,
  handleCommittedProviderTerminalLifecycle, now
}) {
  function providerResponseWatchdogEnvelope(entry, { type, error, items = undefined, willRetry = undefined }) {
    const timestamp = now();
    return {
      schemaVersion: 1,
      providerId: entry.providerId,
      providerSessionId: entry.providerSessionId,
      bindingId: entry.bindingId,
      logicalSessionId: entry.logicalSessionId,
      routingVersion: entry.routingVersion,
      // A Turn can warn before its first output and again after each idle
      // interval. These are separate observations, with different content.
      providerEventId: `corptie:provider-response-watchdog:${type}:${entry.turnId}${type === "provider.error"
        ? `:${entry.warningKind ?? "first_activity"}:${entry.probeReasonCode ?? "none"}:${timestamp}` : ""}`,
      providerSequence: null,
      turnId: entry.turnId,
      type,
      occurredAt: timestamp,
      receivedAt: timestamp,
      payload: {
        nativeType: `corptie.provider_response_watchdog.${type}`,
        error,
        failureScope: "turn",
        ...(type === "turn.failed" ? { suppressAutomaticContinuation: true } : {}),
        ...(willRetry == null ? {} : { willRetry }),
        ...(items ? { items } : {})
      },
      rawPayload: { source: "provider_response_watchdog" }
    };
  }

  async function handleProviderResponseDelayed(entry) {
    if (entry.lastProviderError?.code === "MODEL_AT_CAPACITY") return;
    if (!(await store.readProviderTurnContext(providerExecutionIdentity(entry))).isCurrent) return;
    await providerEventIngestion.ingestObservation(entry, providerResponseWatchdogEnvelope(entry, {
      type: "provider.error",
      error: {
        code: "PROVIDER_RESPONSE_DELAYED",
        message: entry.warningKind === "connection_retry"
          ? "模型连接尚未恢复，正在等待 Provider 的重连结果。您可以手动停止。"
          : entry.probeReasonCode === "PROBE_UNSUPPORTED"
          ? "当前 Provider 不支持查询执行状态，尚未收到模型输出；仍在等待，您可以手动停止。"
          : entry.warningKind === "execution_unknown"
            ? `暂时无法确认模型执行状态，正在继续核验；您可以手动停止，本次消息不会自动重发。${entry.probeReasonCode ? `（${entry.probeReasonCode}）` : ""}`
            : entry.warningKind === "stream_idle"
              ? "长时间没有收到新的 Provider 数据，当前无法确认模型是否仍在执行；仍在等待，您可以手动停止。"
              : "正在等待模型返回，尚未收到执行信息；您可以手动停止。",
        retryable: true
      },
      willRetry: true
    }));
  }

  async function handleProviderResponseTimeout(entry) {
    if (!(await store.readProviderTurnContext(providerExecutionIdentity(entry))).isCurrent) return;
    const timestamp = now();
    const retryTimedOut = entry.timeoutKind === "provider_retry";
    const hadActivity = Boolean(entry.lastActivityAt);
    if (!retryTimedOut && !hadActivity) {
      await handleProviderResponseDelayed({ ...entry, warningKind: "execution_unknown" });
      return;
    }
    const code = retryTimedOut ? "PROVIDER_RETRY_TIMEOUT"
      : "PROVIDER_STREAM_IDLE_TIMEOUT";
    const message = retryTimedOut
      ? `模型服务连接持续失败，执行结果暂时无法确认；请检查模型网络和操作结果后再决定是否重试。${entry.lastProviderError?.message ? `（${entry.lastProviderError.message}）` : ""}`
      : "模型流式连接长时间没有新数据，执行结果暂时无法确认；请检查操作结果后再决定是否重试或切换模型。";
    const ingestion = await providerEventIngestion.ingestObservation(entry, providerResponseWatchdogEnvelope(entry, {
      type: "turn.failed",
      error: { code, message, retryable: true },
      items: [{
        id: `provider-response-timeout:${entry.bindingId}:${entry.turnId}`,
        turnId: entry.turnId,
        turnStatus: "failed",
        // One notice vocabulary: the watchdog only supplies the diagnosis, the
        // shared contract decides how a failure is titled and typed.
        ...timelineNotice({
          kind: retryTimedOut ? "connectionFailed" : "streamStalled",
          text: message
        }),
        createdAt: timestamp
      }]
    }));
    if (ingestion.status !== "applied") return;

    await handleCommittedProviderTerminalLifecycle({
      event: ingestion.event,
      projection: ingestion.projection,
      logicalRoute: ingestion.logicalRoute
    });

    try {
      await sessionApplicationService.interrupt(entry.sessionId, {
        summary: {
          ...ingestion.session,
          external: {
            ...(ingestion.session?.external ?? {}),
            activeTurnId: entry.turnId
          }
        },
        expectedExecution: providerExecutionIdentity(entry),
        source: { type: "system", reason: "provider_response_timeout" }
      });
    } catch (error) {
      logError("provider-response-watchdog.interrupt", error, { sessionId: entry.sessionId, turnId: entry.turnId });
      console.warn(`[provider-response-watchdog] Provider interrupt failed session=${entry.sessionId} turn=${entry.turnId} code=${error?.code ?? "UNKNOWN"}`);
    }
  }

  return { handleProviderResponseDelayed, handleProviderResponseTimeout };
}

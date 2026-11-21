import { isMainThread } from "node:worker_threads";
import { ProviderEventIngestionService } from "../application/providerEventIngestionService.mjs";
import { ProviderEventProjector } from "../application/providerEventProjector.mjs";
import { ProjectCodeStartupReceiptRepository } from "../project-code/projectCodeStartupReceiptRepository.mjs";

const topics = new Set(["timeline", "state", "provider-commands", "provider-events"]);

export function createProviderEventDomain(store, { terminal }) {
  if (isMainThread) throw new Error("Provider event persistence requires a database Worker.");
  const startup = new ProjectCodeStartupReceiptRepository({ store });
  const projector = new ProviderEventProjector({ store });

  function readProviderEventBinding(event) {
    const binding = store.getAgentSessionBinding(event.bindingId);
    if (!binding) return null;
    const logical = store.getLogicalSession(binding.logicalSessionId);
    if (!logical?.legacySessionId) return null;
    // Missing proof returns null. Corrupt proof or an unavailable database is
    // an error, never permission to proceed with weaker binding validation.
    const receipt = startup.get(binding.logicalSessionId);
    const materialization = store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.bindingId);
    const toolHostAppliedReceipt = materialization?.status === "applied" ? materialization.providerReceipt : null;
    return { ...binding, sessionId: logical.legacySessionId,
      isCurrentRoute: logical.activeBinding?.bindingId === binding.bindingId,
      providerMetadata: { ...(binding.providerMetadata ?? {}),
        ...(receipt ? { startupBindingReceipt: receipt,
          startupProviderBindingMapping: { startupProviderBindingId: receipt.providerBindingId,
            providerBindingId: binding.bindingId, startupBindingGeneration: receipt.bindingGeneration,
            providerBindingGeneration: binding.routingVersion } } : {}),
        ...(toolHostAppliedReceipt ? { toolHostAppliedReceipt } : {}) } };
  }

  function ingestProviderEvent(input) {
    let binding;
    const startedAtMs = performance.timeOrigin + performance.now();
    const ingestion = new ProviderEventIngestionService({ store,
      resolveBinding: event => (binding = readProviderEventBinding(event)),
      project: context => projector.project(context) });
    // The central writer's enclosing transaction includes binding/proof reads,
    // duplicate/sequence decisions, every projection and the durable outbox.
    const result = ingestion.ingest(input);
    if (result.status !== "applied") return result;
    const terminalEffectId = terminal.settleProviderTerminal({ event: result.event, binding, projection: result.projection });
    const logicalRoute = store.getLogicalSession(binding.logicalSessionId);
    const session = store.getSession(binding.sessionId);
    // Publication consumes this committed snapshot instead of re-querying on
    // the host or attributing an old event to a newer active binding.
    result.outbox = result.outbox.map(row => {
      if (row.topic !== "provider-events") return row;
      const envelope = { ...JSON.parse(row.payload_json), sessionId: binding.sessionId,
        usage: result.projection.usage ?? (input.type === "usage.updated" ? store.getSessionContextUsage(binding.sessionId) : null) };
      const payload = JSON.stringify(envelope);
      store.db.run("UPDATE event_outbox SET payload_json=? WHERE outbox_id=?", [payload, row.outbox_id]);
      return { ...row, payload_json: payload };
    });
    return { ...result, binding, logicalRoute, session, terminalEffectId,
      measurement: { projectionStartedAtMs: startedAtMs, projectionEndedAtMs: performance.timeOrigin + performance.now() } };
  }

  function readPendingProviderOutboxPage(input = {}) {
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(input.limit)) || 100));
    return store.selectAll(`SELECT * FROM event_outbox WHERE status = 'pending'
      AND topic IN ('timeline','state','provider-commands','provider-events') ORDER BY created_at,outbox_id LIMIT ?`, [limit])
      .map(row => {
        if (row.topic !== "provider-events") return row;
        const envelope = JSON.parse(row.payload_json);
        // Compatibility for durable events written before the snapshot DTO.
        const sessionId = row.session_id ?? readProviderEventBinding(envelope.event)?.sessionId ?? null;
        return { ...row, payload_json: JSON.stringify({ ...envelope, sessionId,
          usage: envelope.usage ?? (envelope.event?.type === "usage.updated" && sessionId ? store.getSessionContextUsage(sessionId) : null) }) };
      });
  }

  function acknowledgeProviderOutbox(id, at) {
    const row = store.selectOne("SELECT topic FROM event_outbox WHERE outbox_id=?", [id]);
    if (!row || !topics.has(row.topic)) return false;
    store.markEventOutboxPublished(id, at);
    return true;
  }

  function readProviderEventReceipt(providerId, providerSessionId, providerEventId) {
    return store.providerInboxEvent(providerId, providerSessionId, providerEventId);
  }

  function readProviderIngressContext(providerId, providerSessionId) {
    const binding = store.getAgentSessionBindingByProviderSession(providerId, providerSessionId);
    const logicalRoute = binding ? store.getLogicalSession(binding.logicalSessionId)
      : store.getLogicalSessionByProviderSessionId(providerId, providerSessionId);
    const session = logicalRoute?.legacySessionId ? store.getSession(logicalRoute.legacySessionId) : null;
    return { binding, logicalRoute, session };
  }

  function markProviderIngressDegraded(bindingId, at) {
    const binding = store.getAgentSessionBinding(bindingId);
    if (!binding) return false;
    store.markProviderBindingCursorDegraded(binding, at);
    return true;
  }

  function readProviderWorkspaceContext(logicalSessionId) {
    const logicalRoute = store.getLogicalSession(logicalSessionId);
    return { logicalRoute, session: logicalRoute?.legacySessionId ? store.getSession(logicalRoute.legacySessionId) : null };
  }

  function readProviderTurnContext(entry) {
    const binding = store.getAgentSessionBinding(entry.bindingId);
    const logicalRoute = binding ? store.getLogicalSession(binding.logicalSessionId) : null;
    const sessionId = logicalRoute?.legacySessionId;
    const turn = sessionId ? store.getSessionTurn(sessionId, entry.bindingId, entry.turnId) : null;
    const isCurrent = Boolean(sessionId === entry.sessionId && logicalRoute?.activeBinding?.bindingId === entry.bindingId
      && binding?.routingVersion === entry.routingVersion && binding?.providerId === entry.providerId
      && binding?.providerSessionId === entry.providerSessionId && ["running", "blocked"].includes(turn?.execution_status));
    return { isCurrent, turn, logicalRoute, session: sessionId ? store.getSession(sessionId) : null };
  }

  function readUnfinishedProviderTurnPage({ cursor = null, limit = 100 } = {}) {
    const count = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 100));
    const rows = store.selectAll(`SELECT binding_id,turn_id,session_id,routing_version FROM session_turns
      WHERE execution_status IN ('running','blocked')
      ${cursor ? "AND (binding_id,turn_id,session_id) > (?,?,?)" : ""}
      ORDER BY binding_id,turn_id,session_id LIMIT ?`, [...(cursor ?? []), count]);
    const entries = rows.flatMap(row => {
      const binding = store.getAgentSessionBinding(row.binding_id);
      const logical = binding ? store.getLogicalSession(binding.logicalSessionId) : null;
      if (logical?.activeBinding?.bindingId !== row.binding_id || logical.legacySessionId !== row.session_id
        || binding.routingVersion !== row.routing_version) return [];
      return [{ sessionId: row.session_id, logicalSessionId: logical.logicalSessionId,
        bindingId: row.binding_id, turnId: row.turn_id, routingVersion: row.routing_version,
        providerId: binding.providerId, providerSessionId: binding.providerSessionId }];
    });
    const last = rows.at(-1);
    return { entries, nextCursor: rows.length === count ? [last.binding_id,last.turn_id,last.session_id] : null };
  }

  function ingestProviderObservation({ entry, event }) {
    if (!readProviderTurnContext(entry).isCurrent) return { status: "stale", event };
    if (event.bindingId !== entry.bindingId || event.turnId !== entry.turnId
      || event.providerId !== entry.providerId || event.providerSessionId !== entry.providerSessionId
      || event.routingVersion !== entry.routingVersion) {
      throw Object.assign(new Error("Provider observation does not match its execution probe."), { code: "PROVIDER_OBSERVATION_SCOPE_INVALID", statusCode: 409 });
    }
    return ingestProviderEvent(event);
  }

  return Object.freeze({ ingestProviderEvent, ingestProviderObservation, readProviderEventBinding, readPendingProviderOutboxPage,
    acknowledgeProviderOutbox, readProviderEventReceipt, readProviderIngressContext, readProviderWorkspaceContext,
    readProviderTurnContext, readUnfinishedProviderTurnPage, markProviderIngressDegraded });
}

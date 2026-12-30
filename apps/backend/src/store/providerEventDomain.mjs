import { isMainThread } from "node:worker_threads";
import { ProviderEventIngestionService, probeProviderReplay } from "../application/providerEventIngestionService.mjs";
import { ProviderEventProjector } from "../application/providerEventProjector.mjs";
import { isProviderToolItem } from "../application/providerEventEnvelope.mjs";
import { ProjectCodeStartupReceiptRepository } from "../project-code/projectCodeStartupReceiptRepository.mjs";

const topics = new Set(["timeline", "state", "provider-commands", "provider-events"]);
const pendingAnswerStatuses = new Set(["inProgress", "streaming", "pending", "running"]);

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
    const materialization = binding.providerMetadata?.toolDelivery === "restricted_gateway" ? null
      : store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.bindingId);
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

  function historyDecision(input) {
    // All notifications for an answer can be lost, including item/started.
    // Recheck the exact Turn and any newer live text under the writer lock.
    if (input.rawPayload?.source === "provider_history" && input.type === "assistant.message.completed") {
      const item = input.payload?.item;
      const stale = { status: "stale", event: input };
      if (!item?.id || item.id !== input.itemId || item.turnId !== input.turnId || item.type !== "agentMessage"
        || item.presentationRole !== "final_answer" || item.status !== "completed"
        || typeof item.text !== "string" || !/\S/.test(item.text)) return stale;
      const session = store.selectOne("SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=? AND deleted_at IS NULL",
        [input.logicalSessionId]);
      if (!session) return stale;
      const row = store.getSessionItem(session.legacy_session_id, item.id);
      if (row) {
        if (row.bindingId !== input.bindingId || row.turnId !== input.turnId
          || row.presentationRole !== "final_answer" || row.type !== "agentMessage") return stale;
        const hasText = row.text && /\S/.test(row.text);
        if (row.status === "completed" && hasText) return { status: "duplicate", event: input };
        if ((!pendingAnswerStatuses.has(row.status) && row.status !== "completed")
          || (hasText && !item.text.startsWith(row.text))) return stale;
      }
      const turn = store.getSessionTurn(session.legacy_session_id, input.bindingId, input.turnId);
      if (!turn || turn.routing_version !== input.routingVersion || !["running", "blocked"].includes(turn.execution_status)) return stale;
    }
  }
  function probeProviderEvent(input) {
    return historyDecision(input) ?? probeProviderReplay(store, input, readProviderEventBinding);
  }
  function ingestProviderEvent(input) {
    const decision = historyDecision(input);
    if (decision) return decision;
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

  // The host's activity cache is only a hint. Verify ownership again in the
  // writer transaction. No inbox, cursor, Session or notification outbox is
  // needed: timeline triggers and the existing commit listener publish changes.
  function toolResults(entry, items, probe) {
    if (!Array.isArray(items) || !items.length || items.length > 32 || items.some(item =>
      !isProviderToolItem(item) || !item.id || item.turnId !== entry.turnId ||
      !["completed", "failed", "cancelled"].includes(item.status))) {
      throw Object.assign(new Error("Invalid tool result batch."), { code: "PROVIDER_TOOL_RESULT_INVALID" });
    }
    const turn = store.selectOne(`SELECT t.execution_status FROM provider_thread_bindings b
      JOIN logical_sessions l ON l.logical_session_id=b.logical_session_id AND l.active_thread_id=b.provider_thread_id
      JOIN sessions s ON s.id=l.legacy_session_id AND s.deleted_at IS NULL
      JOIN session_turns t ON t.session_id=s.id AND t.binding_id=b.binding_id AND t.routing_version=b.routing_version
      WHERE b.binding_id=? AND b.routing_version=? AND b.provider_id=? AND b.provider_session_id=? AND b.state='active'
        AND l.deleted_at IS NULL AND l.logical_session_id=? AND s.id=? AND t.turn_id=?`,
      [entry.bindingId, entry.routingVersion, entry.providerId, entry.providerSessionId,
        entry.logicalSessionId, entry.sessionId, entry.turnId]);
    if (!turn) return { status: "stale" };
    const existing = new Map(store.selectAll(`SELECT id,type,binding_id,turn_id,status FROM session_items
      WHERE session_id=? AND id IN (SELECT value FROM json_each(?))`,
      [entry.sessionId, JSON.stringify(items.map(item => item.id))]).map(row => [row.id, row]));
    let saved = 0;
    for (const item of items) {
      const row = existing.get(item.id);
      if (row && (row.binding_id !== entry.bindingId || row.turn_id !== entry.turnId || row.type !== item.type
          || ["completed", "cancelled"].includes(row.status))) continue;
      if (row?.status === "failed") {
        if (item.status !== "completed" || !item.rawMetadataJSON?.includes('"previousErrorCode"')) continue;
        const receipt = JSON.parse(item.rawMetadataJSON).toolExecution?.checklist;
        if (!receipt?.replayed || receipt.previousErrorCode !== "CHECKLIST_RESPONSE_LOST") continue;
        const original = store.selectOne(`SELECT json_extract(raw_metadata_json,'$.toolExecution.checklist') AS detail
          FROM session_items WHERE session_id=? AND id=? AND json_valid(raw_metadata_json)`, [entry.sessionId, item.id]);
        const failure = JSON.parse(original?.detail ?? "null");
        if (failure?.errorCode !== receipt.previousErrorCode || failure.action !== receipt.action) continue;
      }
      if (probe) return;
      const settled = ["completed", "failed", "cancelled"].includes(turn.execution_status);
      if (projector.persistItem(entry.sessionId, { ...item, turnStatus: settled ? turn.execution_status : "inProgress" },
        entry.bindingId, null, null, entry.logicalSessionId)) saved++;
    }
    return { status: "recorded", saved };
  }

  function readPendingProviderOutboxPage(input = {}) {
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(input.limit)) || 100));
    return store.selectAll(`SELECT * FROM host_effect_outbox WHERE status = 'pending'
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

  function finalItems(sessionId, bindingId, turnId) {
    // Stop at the first nonblank character without copying or counting the answer.
    const rows = store.selectAll(`SELECT id,created_at AS createdAt,status,
      CASE WHEN status='completed' THEN text GLOB '*[^ \t\n\r]*' END AS hasText FROM session_items
      WHERE session_id=? AND binding_id=? AND turn_id=? AND type='agentMessage'
      AND presentation_role='final_answer'`,
      [sessionId, bindingId, turnId]);
    const missingFinalItems = [], completedFinalItemIds = [];
    for (const row of rows) {
      if (pendingAnswerStatuses.has(row.status)) missingFinalItems.push({ id: row.id, createdAt: row.createdAt });
      else if (row.hasText) completedFinalItemIds.push(row.id);
    }
    return { missingFinalItems, completedFinalItemIds };
  }

  function readProviderIngressContext(providerId, providerSessionId, completedTurnId) {
    const row = store.selectOne(`SELECT b.binding_id, b.logical_session_id, b.routing_version,
      l.logical_session_id AS route_id, l.routing_version AS route_version, l.legacy_session_id, s.id AS session_id
      FROM provider_thread_bindings b LEFT JOIN logical_sessions l
      ON l.logical_session_id=b.logical_session_id AND l.deleted_at IS NULL
      LEFT JOIN sessions s ON s.id=l.legacy_session_id AND s.deleted_at IS NULL
      WHERE b.provider_id=? AND b.provider_session_id=?
      ORDER BY CASE b.state WHEN 'active' THEN 0 ELSE 1 END, b.routing_version DESC LIMIT 1`, [providerId, providerSessionId]);
    const binding = row ? { providerId, providerSessionId, bindingId: row.binding_id,
      logicalSessionId: row.logical_session_id, routingVersion: row.routing_version } : null;
    const logicalRoute = row?.route_id ? { logicalSessionId: row.route_id, legacySessionId: row.legacy_session_id,
      routingVersion: row.route_version } : null;
    const session = row?.session_id ? { id: row.session_id } : null;
    return { binding, logicalRoute, session, ...(session && completedTurnId
      ? finalItems(session.id, binding.bindingId, completedTurnId) : { missingFinalItems: [] }) };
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

  function readProviderTurnContext(entry, includeMissing = false) {
    const binding = store.getAgentSessionBinding(entry.bindingId);
    const logicalRoute = binding ? store.getLogicalSession(binding.logicalSessionId) : null;
    const sessionId = logicalRoute?.legacySessionId;
    const turn = sessionId ? store.getSessionTurn(sessionId, entry.bindingId, entry.turnId) : null;
    const isCurrent = Boolean(sessionId === entry.sessionId && logicalRoute?.activeBinding?.bindingId === entry.bindingId
      && binding?.routingVersion === entry.routingVersion && binding?.providerId === entry.providerId
      && binding?.providerSessionId === entry.providerSessionId && ["running", "blocked"].includes(turn?.execution_status));
    return { isCurrent, turn, logicalRoute, ...(isCurrent && includeMissing
      ? finalItems(sessionId, entry.bindingId, entry.turnId) : { missingFinalItems: [] }),
      session: sessionId ? store.getSession(sessionId) : null };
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

  function observation({ entry, event }, probe) {
    const current = store.selectOne(`SELECT 1 FROM provider_thread_bindings b
      JOIN logical_sessions l ON l.logical_session_id=b.logical_session_id AND l.active_thread_id=b.provider_thread_id
      JOIN session_turns t ON t.session_id=l.legacy_session_id AND t.binding_id=b.binding_id
      WHERE b.binding_id=? AND b.routing_version=? AND b.provider_id=? AND b.provider_session_id=?
        AND l.deleted_at IS NULL AND l.legacy_session_id=? AND t.turn_id=? AND t.execution_status IN ('running','blocked')
      LIMIT 1`, [entry.bindingId,entry.routingVersion,entry.providerId,entry.providerSessionId,entry.sessionId,entry.turnId]);
    if (!current) return { status: "stale", event };
    if (event.bindingId !== entry.bindingId || event.turnId !== entry.turnId
      || event.providerId !== entry.providerId || event.providerSessionId !== entry.providerSessionId
      || event.routingVersion !== entry.routingVersion) {
      throw Object.assign(new Error("Provider observation does not match its execution probe."), { code: "PROVIDER_OBSERVATION_SCOPE_INVALID", statusCode: 409 });
    }
    return probe ? probeProviderEvent(event) : ingestProviderEvent(event);
  }

  return Object.freeze({ ingestProviderEvent, probeProviderEvent,
    ingestProviderObservation: input => observation(input, false),
    probeProviderObservation: input => observation(input, true),
    saveProviderToolResults: (entry, items) => toolResults(entry, items, false),
    probeProviderToolResults: (entry, items) => toolResults(entry, items, true),
    readProviderEventBinding, readPendingProviderOutboxPage,
    acknowledgeProviderOutbox, readProviderEventReceipt, readProviderIngressContext, readProviderWorkspaceContext,
    readProviderTurnContext, readUnfinishedProviderTurnPage, markProviderIngressDegraded });
}

import { isProviderToolItem } from "./providerEventEnvelope.mjs";
import { normalizeProviderEvent, validateBinding } from "./providerEventIngestionService.mjs";
import { PendingToolWrite } from "./orderedProviderIngress.mjs";
import { persistProviderFact } from "./persistProviderFact.mjs";
import { toolExecutionForItem, withToolExecutionMetadata } from "../utils/toolExecutionProjection.mjs";

const keyOf = ({ providerId, providerSessionId }) => JSON.stringify([providerId, providerSessionId]);
const terminal = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);
const activity = new Set(["tool.started", "tool.progress", "tool.completed", "tool.failed"]);
const maxBatchBytes = 768 * 1024;
const maxTools = 256;

function execution(item) {
  try { return JSON.parse(item?.rawMetadataJSON)?.toolExecution; } catch { return null; }
}

// Carry the start time and input across sparse progress/result snapshots.
// Only the timeline representation crosses the Store boundary.
function toolItem(event, previous, finished, recovery) {
  const item = event.payload.item;
  const createdAt = previous?.createdAt ?? item.createdAt ?? event.occurredAt ?? event.receivedAt;
  const status = !finished ? "running" : event.type === "tool.failed" || item.status === "failed"
    ? "failed" : ["cancelled", "interrupted"].includes(item.status) ? "cancelled" : "completed";
  const result = { id: item.id, type: item.type, turnId: event.turnId, turnStatus: "inProgress",
    title: item.title ?? previous?.title, text: item.text ?? previous?.text ?? "",
    presentationRole: item.presentationRole ?? previous?.presentationRole,
    presentationText: item.presentationText ?? previous?.presentationText,
    rawMetadataJSON: item.rawMetadataJSON ?? previous?.rawMetadataJSON,
    createdAt, status };
  const current = execution(item), prior = execution(previous);
  const tool = toolExecutionForItem(result, {
    native: item, current, prior,
    metrics: finished ? { durationMs: current?.durationMs ?? item.durationMs, exitCode: current?.exitCode ?? item.exitCode } : {},
    input: prior?.input ?? current?.input ?? item.command ?? item.arguments ?? (!finished ? item.text : null),
    result: current?.result ?? (finished ? item.aggregatedOutput ?? item.result ?? item.output ?? item.error
      ?? (current && item.type === "commandExecution" ? null : item.text) : null)
  });
  if (tool) {
    if (tool.checklist) {
      if (tool.checklist.errorCode) result.status = tool.status = "failed";
      if (recovery) tool.checklist = { ...tool.checklist, previousErrorCode: recovery.errorCode };
    }
    result.toolExecution = { ...tool, startedAt: createdAt, ...(finished && { endedAt: event.occurredAt ?? event.receivedAt }) };
    result.rawMetadataJSON = withToolExecutionMetadata(result.rawMetadataJSON, result.toolExecution);
  }
  return result;
}

// A committed running Turn is the only source of this cache. A tool cannot
// establish its own authority, advance a replay cursor or acknowledge a send.
export class ProviderToolActivity {
  constructor({ store, activeReference, observeActivity }) {
    Object.assign(this, { store, activeReference, observeActivity });
    this.turns = new Map();
  }

  committed({ event, binding, session }) {
    if (!event || !binding?.sessionId) return;
    const key = keyOf(event), turn = this.turns.get(key);
    const same = turn && turn.turnId === event.turnId && turn.binding.bindingId === event.bindingId
      && turn.binding.routingVersion === event.routingVersion;
    if (terminal.has(event.type)) {
      if (same) this.turns.delete(key);
      return;
    }
    if (event.type === "provider.error" || event.type === "provider.connection.changed") {
      if (same || (turn && !event.turnId)) turn.recovering = true;
      return;
    }
    if (!event.turnId || binding.isCurrentRoute === false || session?.external?.activeTurnId !== event.turnId) return;
    if (same) {
      turn.blocked = session.status !== "running";
      if (["assistant.message.delta", "assistant.message.completed", "tool.started", "tool.progress"].includes(event.type)) {
        turn.recovering = false;
      }
      if (event.type === "tool.completed" || event.type === "tool.failed") {
        turn.bytes -= turn.items.get(event.itemId)?.bytes ?? 0;
        turn.items.delete(event.itemId);
      }
      return;
    }
    if (session.status !== "running" || !["turn.started", "user.message.accepted", "tool.started", "tool.progress"].includes(event.type)) return;
    if (!turn && this.turns.size >= 512) this.turns.delete(this.turns.keys().next().value);
    const { sessionId, logicalSessionId, providerId, providerSessionId, bindingId, routingVersion } = binding;
    this.turns.set(key, { binding: { sessionId, logicalSessionId, providerId, providerSessionId, bindingId, routingVersion },
      turnId: event.turnId, items: new Map(), finished: new Map(), bytes: 0 });
  }

  reference(providerId, providerSessionId) {
    const turn = this.turns.get(keyOf({providerId, providerSessionId}));
    const reference = turn && this.activeReference(turn.binding.sessionId);
    return reference && !validateBinding(turn.binding, reference) ? reference : null;
  }

  snapshot(sessionId) {
    const reference = this.activeReference(sessionId);
    const turn = reference && this.turns.get(keyOf(reference));
    if (!turn || validateBinding(turn.binding, reference) || turn.binding.sessionId !== sessionId) return [];
    return [...turn.items.values()].map(entry => entry.item);
  }

  alreadyFinished(event) {
    if (!activity.has(event?.type)) return false;
    const turn = this.turns.get(keyOf(event));
    return Boolean(turn && turn.turnId === event.turnId && !validateBinding(event, turn.binding) && turn.finished.has(event.itemId));
  }

  accept(providerId, providerSessionId, envelopeFor) {
    const turn = this.turns.get(keyOf({ providerId, providerSessionId }));
    if (!turn || turn.recovering || turn.blocked || !this.reference(providerId, providerSessionId)) return null;
    const input = envelopeFor(turn.binding);
    const item = input?.payload?.item;
    if (!activity.has(input?.type) || input.turnId !== turn.turnId || input.providerSequence != null ||
        input.resumeToken != null || !isProviderToolItem(item) || !item.id || item.id !== input.itemId ||
        (item.turnId && item.turnId !== turn.turnId) || validateBinding(input, turn.binding)) return null;
    const event = normalizeProviderEvent(input);
    const finished = event.type === "tool.completed" || event.type === "tool.failed";
    const previous = turn.items.get(item.id);
    const failure = turn.finished.get(item.id);
    if (turn.finished.has(item.id)) {
      // Only a receipt for the same call in this bound Turn can settle a lost response.
      const receipt = failure && event.type === "tool.completed" && execution(item)?.checklist;
      if (!receipt?.replayed || receipt.action !== failure.action || item.status !== "completed")
        return { status: "duplicate" };
    }
    // Codex uses repeated item/started for progress, and can refine a tool
    // into a file change once the diff arrives.
    const next = toolItem(event, previous?.item, finished, failure);
    const bytes = Buffer.byteLength(JSON.stringify(next));
    if (bytes > maxBatchBytes || (!previous && turn.items.size >= maxTools)) return null;
    const size = turn.bytes - (previous?.bytes ?? 0);
    if (!finished && size + bytes > 4 * 1024 * 1024) return null;
    this.observeActivity({ event, binding: turn.binding });
    turn.items.set(item.id, { item: next, bytes });
    turn.bytes = size + bytes;
    if (!finished) return { status: "live" };
    const detail = next.toolExecution?.checklist;
    turn.finished.set(item.id, detail?.errorCode === "CHECKLIST_RESPONSE_LOST" ? detail : null);
    if (turn.finished.size > 4096) turn.finished.delete(turn.finished.keys().next().value);
    const { toolExecution, ...stored } = next;
    const committed = this.enqueue(turn, stored, bytes);
    return new PendingToolWrite(committed);
  }

  enqueue(turn, item, bytes) {
    if (turn.batch && (turn.batch.bytes + bytes > maxBatchBytes || turn.batch.items.length >= 32)) this.submit(turn);
    if (!turn.batch) {
      const batch = { items: [], bytes: 0, ...Promise.withResolvers() };
      batch.timer = setImmediate(() => this.submit(turn));
      turn.batch = batch;
    }
    turn.batch.items.push(item);
    turn.batch.bytes += bytes;
    return turn.batch.promise;
  }

  submit(turn) {
    const batch = turn.batch;
    if (!batch) return;
    clearImmediate(batch.timer);
    turn.batch = null;
    const entry = { ...turn.binding, turnId: turn.turnId };
    const write = () => this.store.saveProviderToolResults(entry, batch.items);
    // One small receipt per batch, ordered even across a confirmed rollback/retry.
    const done = Promise.resolve(turn.writing).then(() => persistProviderFact(write));
    const settled = done.then(batch.resolve, error => {
      for (const item of batch.items) turn.finished.delete(item.id);
      batch.reject(error);
    }).finally(() => {
      for (const item of batch.items) {
        const current = turn.items.get(item.id);
        if (current?.item.rawMetadataJSON !== item.rawMetadataJSON) continue;
        turn.bytes -= current.bytes;
        turn.items.delete(item.id);
      }
      if (turn.writing === settled) turn.writing = null;
    });
    // The originating callbacks report failures. A failed history write must
    // never swallow the next Turn receipt or the terminal event.
    turn.writing = settled;
  }

  drain(event) {
    const turn = this.turns.get(keyOf(event));
    if (!turn) return;
    this.submit(turn);
    return turn.writing;
  }
}

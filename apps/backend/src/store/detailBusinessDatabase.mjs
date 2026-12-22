import { presentMemory } from "../application/memoryOperationService.mjs";
import { presentMemoryRecallAudit, presentSessionMemoryHitsPage } from "../application/memoryRecallService.mjs";
import { presentTaskSummary } from "../application/taskSummaryContract.mjs";
import { detailBusinessDate as date } from "../application/detailBusinessDate.mjs";
import { encodeMemoryContinuation, decodeMemoryContinuation } from "../application/detailBusinessMemoryCursor.mjs";

const string = (value, limit = 2000) => typeof value === "string" ? value.slice(0, limit) : "";
const id = value => string(value, 512);
const integer = value => Number.isSafeInteger(value) ? value : null;
const ref = (resourceType, value) => ({ resourceType, id: id(value) });
const page = (items, hasMore = false) => ({ items, hasMore });
function summary(task) {
  const value = presentTaskSummary(task), content = value?.content;
  return { state: string(value?.state, 64), focus: string(content?.focus), progress: string(content?.progress),
    current: value?.state === "ready" && content?.basis?.taskRevision === task.revision,
    messageSummary: string(content?.messageSummary), intervention: value?.state === "ready" ? string(content?.intervention, 64) : "unknown",
    reason: string(content?.reason), nextAction: value?.state === "ready" ? string(content?.nextAction) : "",
    generatedAt: date(content?.generatedAt) };
}
function memory(row, { fullContent = false } = {}) {
  const value = presentMemory(row);
  return { resource: ref("memory", value.id), kind: string(value.kind, 64), content: fullContent ? value.content ?? "" : string(value.content),
    sourceType: string(value.sourceType, 64), trustLevel: string(value.trustLevel, 64),
    promotionStatus: string(value.promotionStatus, 64), version: integer(value.version),
    revokedAt: date(value.revokedAt), updatedAt: date(value.updatedAt),
    primaryTopic: string(value.primaryTopic, 64), deliveryMode: string(value.deliveryMode, 64),
    tags: value.tags.slice(0, 16).map(value => string(value, 128)) };
}

export function focusTasks(store, scope) {
  if (scope.session.sessionKind !== "projectChat" || !scope.project) return page([]);
  const rows = store.listTasksByProject(scope.project.id).filter(row => !row.archived && !row.deletion_status && row.lifecycle_state !== "done")
    .map(row => ({ row, summary: summary(row) })).sort((a, b) =>
      Number(b.summary.intervention === "required") - Number(a.summary.intervention === "required")
      || String(b.row.updated_at).localeCompare(String(a.row.updated_at)) || a.row.id.localeCompare(b.row.id));
  return page(rows.slice(0, 3).map(({ row, summary }) => {
    const logical = row.current_session_id ? (store.getLogicalSession?.(row.current_session_id)
      ?? store.getLogicalSessionByLegacySessionId?.(row.current_session_id)) : null;
    const session = row.current_session_id ? store.getSession(logical?.legacySessionId ?? row.current_session_id) : null;
    const target = session && !session.archived && !logical?.archived && session.taskId === row.id
      ? ref("session", logical?.logicalSessionId ?? session.id) : null;
    return { resource: ref("task", row.id), title: string(row.title, 512), sessionTarget: target, summary };
  }));
}

export function recentRecalls(store, scope) {
  return page(store.listMemoryRecallAudit({ sessionId: scope.session.id, limit: 8 })
        .map(row => presentMemoryRecallAudit(store, row)).map(value => ({ resource: ref("memoryRecall", value.id),
          phase: string(value.phase, 64), mode: string(value.mode, 64), reason: string(value.reason, 128),
          injectionStatus: string(value.injectionStatus, 64), createdAt: date(value.createdAt),
          selectedEntries: value.selectedEntries.slice(0, 20).map(entry => ({ resource: ref("memory", entry.id),
            kind: string(entry.kind, 64), content: entry.content == null ? null : string(entry.content), snapshotAtRecall: entry.snapshotAtRecall === true })) })));
}

export function memoryHits(store, scope, cursor, limit) {
  const result = presentSessionMemoryHitsPage(store, scope.session.id, { limit, cursor });
  return { items: result.items.map(entry => ({ resource: ref("memory", entry.id), kind: string(entry.kind, 64),
    content: entry.content ?? "", snapshotAtRecall: entry.snapshotAtRecall, unavailable: entry.unavailable,
    lastHitAt: date(entry.lastHitAt), primaryTopic: string(entry.primaryTopic, 64),
    hitReason: string(entry.hitReason, 128) })), hasMore: result.hasMore, sourceCursor: result.nextCursor };
}

export function memoryPage(store, scope, cursor, limit, options) {
  const worker = scope.session.sessionKind === "worker";
  const ownerType = worker ? "workerSession" : "project", ownerId = worker ? scope.session.workerSessionId : scope.project?.id;
  if (!ownerId) return { items: [], hasMore: false, sourceCursor: null };
  const continuation = decodeMemoryContinuation(cursor);
  const result = store.listMemoryPage({ ownerType, ownerId, includeRevoked: true, limit, ...(continuation !== null ? { cursor: continuation } : {}) });
  const sourceCursor = result.hasMore ? encodeMemoryContinuation(result.nextCursor) : null;
  if (result.hasMore && sourceCursor === null) throw Object.assign(new Error("Missing memory continuation"), { code: "DETAIL_SOURCE_CURSOR_INVALID", status: 500 });
  return { items: result.items.map(row => memory(row, options)), hasMore: result.hasMore, sourceCursor };
}

import { isWorkerMemorySource } from "./memorySourceSession.mjs";
import { isTrustedMemory } from "./memoryRecallService.mjs";

export class MemoryLifecycleService {
  constructor({ store } = {}) {
    if (!store) throw new TypeError("MemoryLifecycleService requires a store.");
    this.store = store;
  }

  preserveBeforeCompaction({ sessionId, content, kind = "episodic", sourceEventSeqs = [] } = {}) {
    const session = this.store.getSession(sessionId);
    if (!session || session.deletedAt) throw lifecycleError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    if (session.sessionKind === "worker" && (!session.workerSessionId
        || !isWorkerMemorySource(this.store.getWorkerSession(session.workerSessionId), session)))
      throw lifecycleError("MEMORY_SCOPE_REQUIRED", "Worker Session has no valid memory owner.");
    const owner = session.workerSessionId
      ? { ownerType: "workerSession", ownerId: session.workerSessionId, workerSessionId: session.workerSessionId }
      : session.projectId
        ? { ownerType: "project", ownerId: session.projectId }
        : { ownerType: "agent", ownerId: session.agentId };
    if (!owner.ownerId) throw lifecycleError("MEMORY_SCOPE_REQUIRED", "Session has no durable Memory owner.");
    const memory = this.store.createMemory({
      ...owner,
      kind,
      content: requiredText(content, "content"),
      sourceType: "pre_compaction",
      sourceSessionId: session.id,
      sourceEventSeqs,
      trustLevel: "trusted",
      promotionStatus: "active",
      autoApplied: false
    });
    this.store.createMemoryAudit({
      memoryId: memory.id, action: "pre_compaction_preserve", actorType: "system",
      actorId: session.id, after: memory, reason: "Recoverable safety checkpoint before provider compaction"
    });
    return memory;
  }

  consolidate({ memoryIds, content, actorId = null, expectedVersions } = {}) {
    const memories = unique(memoryIds).map((id) => this.store.getMemory(id));
    if (memories.length < 2 || memories.some((memory) => !memory)) {
      throw lifecycleError("MEMORY_NOT_FOUND", "At least two consolidation inputs must exist.");
    }
    // Compare inside the same worker transaction that supersedes the inputs.
    if (expectedVersions && (expectedVersions.length !== memories.length ||
        memories.some((memory, index) => memory.version !== expectedVersions[index]))) {
      throw Object.assign(lifecycleError("MEMORY_VERSION_CONFLICT", "A selected memory changed."), {statusCode:409});
    }
    const ownerKey = `${memories[0].owner_type}:${memories[0].owner_id}`;
    if (memories.some((memory) => `${memory.owner_type}:${memory.owner_id}` !== ownerKey
        || memory.owner_type === "workerSession" && memory.worker_session_id !== memory.owner_id)) {
      throw lifecycleError("MEMORY_SCOPE_MISMATCH", "Consolidation inputs must share one owner.");
    }
    if (memories.some((memory) => !isTrustedMemory(memory))) {
      throw lifecycleError("UNTRUSTED_MEMORY_PROMOTION_FORBIDDEN", "Untrusted memories cannot be automatically consolidated or promoted.");
    }
    if (memories.some((memory) => memory.promotion_status !== "active" || memory.revoked_at)) {
      throw lifecycleError("MEMORY_NOT_ACTIVE", "Only active memories can be consolidated.");
    }
    const first = memories[0];
    if (expectedVersions && memories.some(memory => memory.kind !== first.kind)) {
      throw Object.assign(lifecycleError("MEMORY_SCOPE_MISMATCH", "Select memories of the same type."), {statusCode:409});
    }
    const consolidated = this.store.createMemory({
      ownerType: first.owner_type,
      ownerId: first.owner_id,
      workerSessionId: first.owner_type === "workerSession" ? first.owner_id : null,
      kind: first.kind,
      content: requiredText(content, "content"),
      primaryTopic: memories.every((memory) => memory.primary_topic === first.primary_topic)
        ? first.primary_topic : "other",
      deliveryMode: "on_demand",
      sourceType: "consolidated",
      sourceSessionId: first.source_session_id,
      sourceEventSeqs: memories.filter(memory => memory.source_session_id === first.source_session_id)
        .flatMap(memory => safeArray(memory.source_event_seqs_json)),
      trustLevel: "trusted",
      promotionStatus: "active",
      structuredJson: { consolidation: { sourceMemoryIds: memories.map((memory) => memory.id) } }
    });
    this.store.copyMemorySources(memories.map(memory => memory.id), consolidated.id);
    for (const memory of memories) {
      const updated = this.store.updateMemory(memory.id, {
        promotionStatus: "superseded",
        replacesMemoryId: consolidated.id,
        version: Number(memory.version ?? 1) + 1
      });
      this.store.createMemoryAudit({
        memoryId: memory.id, action: "supersede", actorType: "system", actorId,
        before: memory, after: updated, reason: `Consolidated into ${consolidated.id}`
      });
    }
    const audit = this.store.createMemoryAudit({
      memoryId: consolidated.id, action: "consolidate", actorType: "system", actorId,
      after: consolidated, reason: `Sources: ${memories.map((memory) => memory.id).join(", ")}`
    });
    return { memory: consolidated, audit };
  }

  rollbackConsolidation(auditId, actorId = null, expected = null) {
    const audit = this.store.getMemoryAudit(auditId);
    const consolidated = audit?.action === "consolidate" ? this.store.getMemory(audit.memoryId) : null;
    const sourceIds = safeJson(consolidated?.structured_json)?.consolidation?.sourceMemoryIds;
    if (!consolidated || !Array.isArray(sourceIds)) {
      throw lifecycleError("CONSOLIDATION_AUDIT_NOT_FOUND", "Consolidation audit cannot be rolled back.");
    }
    if (expected && (expected.memoryId !== consolidated.id || expected.expectedVersion !== consolidated.version ||
        audit.after?.version !== consolidated.version || consolidated.promotion_status !== "active" || consolidated.revoked_at ||
        sourceIds.some(id => {
          const source = this.store.getMemory(id);
          return !source || source.replaces_memory_id !== consolidated.id || source.revoked_at ||
            source.promotion_status !== "superseded" || source.owner_type !== consolidated.owner_type || source.owner_id !== consolidated.owner_id;
        }))) {
      throw Object.assign(lifecycleError("MEMORY_VERSION_CONFLICT", "Consolidation has changed."), {statusCode:409});
    }
    const revoked = this.store.updateMemory(consolidated.id, {
      revokedAt: new Date().toISOString(),
      promotionStatus: "rolled_back",
      version: Number(consolidated.version ?? 1) + 1
    });
    for (const sourceId of sourceIds) {
      const source = this.store.getMemory(sourceId);
      if (!source || source.replaces_memory_id !== consolidated.id) continue;
      this.store.updateMemory(source.id, {
        promotionStatus: "active", replacesMemoryId: null,
        version: Number(source.version ?? 1) + 1
      });
    }
    this.store.createMemoryAudit({
      memoryId: consolidated.id, action: "rollback_consolidation", actorType: "user", actorId,
      before: consolidated, after: revoked, rollbackOf: auditId
    });
    return revoked;
  }
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw lifecycleError("INVALID_INPUT", `${field} is required.`);
  return normalized;
}

function unique(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];
}

function safeArray(value) {
  const parsed = safeJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

function safeJson(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

function lifecycleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

import { resolveMemorySourceSession } from "../application/memorySourceSession.mjs";
import { validateMemoryInput, validateMemoryOwnerReference, validateMemoryRecallScope } from "../application/memoryUserValidation.mjs";
import { createUserMemory, userPreferenceScopePatch, reviewExtractedMemory } from "../application/memoryOperationService.mjs";
import { validateMemoryClassification, parseMemoryClassification } from "../application/memoryTaxonomy.mjs";
import { assertWorker, runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

const actorId = "user:local-macos";
const fail = (code, message = code, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
const fields = (input, allowed) => { for (const key of Object.keys(input ?? {})) if (!allowed.includes(key)) fail("INVALID_INPUT", `Unknown field "${key}".`); };
export function createMemoryUserDomain(store) {
  assertWorker();
  function requireMemory(id, context) {
    const memory = store.getMemory(id);
    if (!memory) fail("MEMORY_NOT_FOUND", "Memory not found.", 404);
    if (context && memory.version !== context.expectedVersion) fail("MEMORY_VERSION_CONFLICT", "Memory changed.", 409);
    return memory;
  }
  const handlers = {
    readUserMemoryJobs: () => store.listMemoryExtractionJobs(100),
    readUserMemoryPage(input) {
      const { global = false, ...query } = input;
      const owner = !global && validateMemoryOwnerReference(store, query.ownerType, query.ownerId);
      if (query.ownerType === "workerSession" && !owner?.legacy_session_id) return { items: [], hasMore: false, nextCursor: null };
      return store.listMemoryPage(query);
    },
    readSourceMemoryPage({ sourceSessionId: requested, sourceItemId, ...query }) {
      const sourceSessionId = resolveMemorySourceSession(store, requested);
      if (!sourceSessionId || store.listActiveMemoryMarkers(sourceSessionId, [sourceItemId]).missingItemIds.length) fail("MESSAGE_NOT_FOUND", "Source message was not found.", 404);
      return store.listMemoryPage({ ...query, sourceSessionId, sourceItemId });
    },
    readUserMemoryDetail(id) { const memory = requireMemory(id); return { memory, audit: store.listMemoryAudit({ memoryId: id }) }; },
    readUserMemoryAudit: input => store.listMemoryAudit(input),
    validateUserMemoryRecall: scope => { validateMemoryRecallScope(store, scope); return true; }
  };
  const commands = {
    createUserMemoryRecord(input, context) { validateMemoryInput(input, store); return createUserMemory(store, input, context?.actorId ?? actorId); },
    updateUserMemoryRecord(id, input, context) {
      const memory = requireMemory(id, context);
      if (memory.revoked_at) fail("MEMORY_REVOKED", "A revoked Memory is immutable.", 409);
      fields(input, ["content", "tags", "expiresAt", "primaryTopic", "secondaryTopics", "keywords", "appliesTo", "deliveryMode", "preferenceScope"]);
      if (input.tags != null && (!Array.isArray(input.tags) || input.tags.some(tag => typeof tag !== "string" || !tag.trim()))) fail("INVALID_INPUT", "tags must be an array of non-empty strings.");
      if (input.content != null && !String(input.content).trim()) fail("INVALID_INPUT", "content cannot be empty.");
      const classification = ["primaryTopic", "secondaryTopics", "keywords", "appliesTo", "deliveryMode"].some(key => Object.hasOwn(input, key))
        ? validateMemoryClassification({ ...parseMemoryClassification(memory), ...input, ownerType: memory.owner_type, kind: memory.kind }) : {};
      const updated = store.updateMemory(id, {
        ...userPreferenceScopePatch(memory, input.content, input.preferenceScope),
        ...(input.content != null ? { content: String(input.content).trim() } : {}),
        ...(input.tags != null ? { tags: input.tags.map(tag => tag.trim()) } : {}), ...classification,
        ...(Object.hasOwn(input, "expiresAt") ? { expiresAt: input.expiresAt || null } : {}), version: Number(memory.version ?? 1) + 1 });
      store.createMemoryAudit({ memoryId: id, action: "update", actorType: "user", actorId: context?.actorId ?? actorId, before: memory, after: updated });
      return updated;
    },
    setUserMemoryRevoked(id, action, input, context) {
      if (!["revoke", "restore"].includes(action)) fail("INVALID_INPUT");
      fields(input, ["reason"]);
      const memory = requireMemory(id, context), revoke = action === "revoke";
      if (context?.memoryId && (context.memoryId !== memory.id || memory.promotion_status !== "active" || !memory.revoked_at))
        fail("MEMORY_VERSION_CONFLICT", "This memory cannot be restored.", 409);
      const already = Boolean(memory.revoked_at) === revoke;
      if (already) return { memory, already };
      const updated = store.updateMemory(id, { revokedAt: revoke ? new Date().toISOString() : null, version: Number(memory.version ?? 1) + 1 });
      store.createMemoryAudit({ memoryId: id, action, actorType: "user", actorId: context?.actorId ?? actorId, reason: input.reason ?? null, before: memory, after: updated });
      return { memory: updated, already: false };
    },
    reviewUserMemoryRecord(id, input, context) { return reviewExtractedMemory(store, id, { ...input, actorId: context?.actorId ?? actorId }); },
    rollbackUserMemoryAudit(id, context) {
      if (context) {
        const current = requireMemory(context.memoryId, context);
        const audit = store.getMemoryAudit(id);
        if (current.revoked_at || audit?.memoryId !== current.id || audit.before?.id !== current.id ||
            audit.before.revoked_at || !["update","rollback"].includes(audit.action))
          fail("MEMORY_AUDIT_NOT_ROLLBACKABLE", "This record cannot be restored.", 409);
      }
      const memory = store.rollbackMemoryAudit(id, context?.actorId ?? actorId);
      if (!memory) fail("MEMORY_AUDIT_NOT_ROLLBACKABLE", "Memory audit cannot be rolled back.", 409);
      return memory;
    }
  };
  for (const [method, execute] of Object.entries(commands)) handlers[method] = request => runKnowledgeCommand(store, method, request, execute);
  return handlers;
}

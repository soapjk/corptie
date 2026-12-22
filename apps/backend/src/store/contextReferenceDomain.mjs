import { normalizeStoredText, normalizeStoredItem, isAgentNoise } from "./storedTimelinePresentation.mjs";
import { createHash } from "node:crypto";
import { SessionContextReferenceService } from "../application/sessionContextReferenceService.mjs";
import { assertWorker, runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createContextReferenceDomain(store) {
  assertWorker();
  // These entry points use only the synchronous owner/entity methods. File,
  // network and Session history materialization are exclusively host effects.
  const service = new SessionContextReferenceService({ store });
  const owner = id => service.assertOwner(id);
  const owned = (id, ref) => { const value = service.ownedReference(id, ref); return { reference: value, revision: hash(value) }; };
  const target = (ownerId, type, input) => {
    const session = owner(ownerId), id = input.targetId;
    if (typeof id !== "string" || !id.trim()) fail("INVALID_INPUT");
    const getter = { project: "getProject", workerSession: "getWorkerSession", agent: "getAgent", session: "getSession" }[type];
    if (!getter) fail("INVALID_CONTEXT_REFERENCE_TYPE");
    if (type === "session" && id === session.id) fail("CONTEXT_REFERENCE_CYCLE");
    const value = store[getter](id);
    if (!value || value.deletedAt) fail(`${type.toUpperCase()}_NOT_FOUND`, 404);
    return { targetKey: id, targetId: id, displayName: value.name ?? value.title,
      ...(type === "session" ? { inclusionMode: "recentMessages" } : {}) };
  };
  const handlers = {
    readContextReferenceOwner: owner,
    readContextReferenceList: id => { owner(id); return store.listSessionContextReferences(id); },
    readOwnedContextReference: owned,
    readContextReferenceTarget: target,
    readContextReferenceDocument: (ownerId, referenceId, revision) => {
      const current = checked(ownerId, referenceId, revision);
      if (current.targetType === "project") return service.resolveProject(current);
      if (current.targetType === "workerSession") return service.resolveWorkerSession(current);
      if (current.targetType === "agent") return service.resolveAgent(current);
      if (current.targetType === "session") {
        const session = store.getSession(current.targetId);
        if (!session) fail("SESSION_NOT_FOUND", 404);
        const messages = [];
        let before;
        while (messages.length < 8) {
          const rows = store.selectAll(`SELECT id, type, text, raw_metadata_json AS rawMetadataJSON, created_at
            FROM session_items WHERE session_id=? AND type IN ('userMessage','agentMessage')
              ${before ? "AND (created_at,id)<(?,?)" : ""}
            ORDER BY created_at DESC, id DESC LIMIT 8`, [session.id, ...(before ?? [])]);
          for (const row of rows) {
            const provider = session.external?.provider;
            const text = normalizeStoredText(row.text, provider);
            if (!text?.trim() || isAgentNoise(text)) continue;
            const item = normalizeStoredItem({ ...row, text }, provider);
            if (!item.text?.trim()) continue;
            messages.push(`${item.type === "userMessage" ? "User" : "Assistant"}: ${item.text.trim()}`);
            if (messages.length === 8) break;
          }
          if (rows.length < 8) break;
          before = [rows.at(-1).created_at, rows.at(-1).id];
        }
        return { session, messages: messages.reverse() };
      }
      fail("INVALID_CONTEXT_REFERENCE_TYPE");
    }
  };
  function checked(ownerId, referenceId, revision) {
    const current = owned(ownerId, referenceId);
    if (revision !== current.revision) fail("CONTEXT_REFERENCE_CHANGED");
    return current.reference;
  }
  function changed(operationId, ownerId) {
    store.enqueueEventOutbox({ outboxId: `knowledge-reference:${operationId}`, topic: "knowledge-effects", createdAt: new Date().toISOString(),
      sessionId: ownerId, eventType: "ContextReferenceChanged", payload: { owner: "knowledge", kind: "context-reference-changed", sessionId: ownerId } });
  }
  handlers.commitContextReferenceCreate = request => runKnowledgeCommand(store, "commitContextReferenceCreate", request, input => {
    const session = owner(input.ownerSessionId);
    const normalized = input.value;
    if (["project", "workerSession", "agent", "session"].includes(normalized.targetType)) target(session.id, normalized.targetType, normalized);
    if (normalized.targetType === "localFile" && store.listSessionContextReferences(session.id).filter(ref => ref.targetType === "localFile").length >= 32) {
      fail("CONTEXT_REFERENCE_LIMIT", 400);
    }
    let created;
    try { created = store.createSessionContextReference({ ...normalized, ownerSessionId: session.id }); }
    catch (error) { if (String(error.message).includes("UNIQUE constraint failed")) fail("CONTEXT_REFERENCE_DUPLICATE"); throw error; }
    changed(request.operationId, session.id); return created;
  });
  handlers.commitContextReferenceUpdate = request => runKnowledgeCommand(store, "commitContextReferenceUpdate", request, input => {
    const reference = checked(input.ownerSessionId, input.referenceId, input.revision);
    if (!input.patch) fail("INVALID_CONTEXT_REFERENCE_PATCH", 400);
    if (input.patch.locator != null && reference.targetType !== "localFile") fail("INVALID_FILE_REFERENCE", 400);
    const allowed = ["targetKey", "locator", "displayName", "inclusionMode", "enabled", "priority", "status", "snapshotTitle", "snapshotText", "snapshotAt", "contentHash", "metadata"];
    if (!input.patch || Object.keys(input.patch).some(key => !allowed.includes(key))) fail("INVALID_CONTEXT_REFERENCE_PATCH", 400);
    let updated;
    try { updated = store.updateSessionContextReference(reference.referenceId, input.patch); }
    catch (error) { if (String(error.message).includes("UNIQUE constraint failed")) fail("CONTEXT_REFERENCE_DUPLICATE"); throw error; }
    changed(request.operationId, input.ownerSessionId); return updated;
  });
  handlers.commitContextReferenceDelete = request => runKnowledgeCommand(store, "commitContextReferenceDelete", request, input => {
    checked(input.ownerSessionId, input.referenceId, input.revision);
    const deleted = store.deleteSessionContextReference(input.referenceId);
    changed(request.operationId, input.ownerSessionId); return deleted;
  });
  return Object.freeze(handlers);
}
function hash(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function fail(code, statusCode = 409) { throw Object.assign(new Error(code), { code, statusCode }); }

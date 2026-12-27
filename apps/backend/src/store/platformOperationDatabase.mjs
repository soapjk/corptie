import { resolvePlatformAdminSession } from "../utils/platformAdminSession.mjs";
import { authorizeDirectUserTaskCreation } from "../application/directUserTaskCreationAuthorization.mjs";
function sessionDescriptor(store, session) { const logical = store.getLogicalSessionByLegacySessionId(session.id); return { sessionId: logical?.logicalSessionId ?? session.id, providerSessionId: session.id, agentId: session.agentId ?? null, projectId: session.projectId ?? null, workerSessionId: session.workerSessionId ?? null, sessionKind: session.sessionKind, status: session.status, activeBinding: logical?.activeBinding ?? null }; }
function resolveSession(store, id) { return store.getSession(id) ?? store.getSession(store.getLogicalSession(id)?.legacySessionId); }
export function readPlatformStoredSession(store, sessionId) { const summary = found(resolveSession(store, sessionId), "SESSION_NOT_FOUND"); const detail = store.getDetail?.(summary.id) ?? {}; return { ...detail, ...summary, id: summary.id, items: detail.items ?? store.getItems?.(summary.id) ?? [] }; }
export function readPlatformStoredUsage(store, sessionId) { const session = found(resolveSession(store, sessionId), "SESSION_NOT_FOUND"); const logical = store.getLogicalSessionByLegacySessionId?.(session.id); const providerId = logical?.activeBinding?.providerId ?? session.external?.provider ?? "unknown"; const model = session.external?.currentModel ?? null; const context = store.getSessionContextUsage?.(session.id); const account = store.getProviderModelUsage?.(providerId, model); return { account: account?.account ?? { available: false, provider: providerId, model }, context: context?.providerId === providerId ? context.context : null }; }
function found(value, code) {
  if (!value) throw Object.assign(new Error(code), {code});
  return value;
}
export function createPlatformOperationDatabase(store) {
  return {
    readPlatformAdminSession: input => resolvePlatformAdminSession(store, input),
    authorizePlatformWorkerSessionCreation: ({ sessionId }) => {
      const { session, logicalSessionId } = resolvePlatformAdminSession(store, { sessionId });
      return authorizeDirectUserTaskCreation({ store, session, logical: store.getLogicalSession(logicalSessionId) });
    },
    resolvePlatformSession: id => resolveSession(store, id),
    readPlatformStoredSession: id => readPlatformStoredSession(store, id),
    readPlatformStoredUsage: id => readPlatformStoredUsage(store, id),
    listPlatformSessionDescriptors: (projectId, agentId) => store.listSessions().filter(s => !s.deletedAt && (!projectId || s.projectId === projectId) && (!agentId || s.agentId === agentId)).map(s => sessionDescriptor(store, s)),
    getPlatformSessionDescriptor(id) { const session = resolveSession(store, id); return session ? sessionDescriptor(store, session) : null; },
    readPlatformOperationReceipt: (id, key) => store.selectOne("SELECT * FROM platform_admin_operations WHERE actor_session_id=? AND idempotency_key=?", [id, key]),
    writePlatformOperationReceipt({actorId, sessionId, receipt, tool, action, requestDigest, now}) {
      const binding = resolvePlatformAdminSession(store, {actorId, sessionId});
      if (binding.actorSessionId !== receipt.actorSessionId) throw Object.assign(new Error("Platform authorization changed"), {code:"PLATFORM_ADMIN_SESSION_REQUIRED"});
    store.db.run(
      `INSERT INTO platform_admin_operations
       (operation_id, actor_session_id, tool_name, action, target_type, target_id, target_version, idempotency_key, request_digest, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [receipt.auditId, receipt.actorSessionId, tool, action, receipt.target.type, receipt.target.id, receipt.target.version == null ? null : String(receipt.target.version), receipt.idempotencyKey, requestDigest, JSON.stringify(receipt), now]
    );
    store.scheduleSave();
    }
  };
}

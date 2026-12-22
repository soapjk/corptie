import { detailWorkerSession, readDetailDocumentScope } from "../application/detailDocumentScope.mjs";
import { readAutomationNotifications } from "./automationNotificationFeed.mjs";
import { focusWorkerSessions, recentRecalls, memoryHits, memoryPage } from "./detailBusinessDatabase.mjs";
import {detailSessionMetadata} from "../application/detailSessionMetadata.mjs";
import { getSessionReferenceData } from "./sessionReferenceDomain.mjs";
import { deviceError } from "../application/clientDeviceAuthority.mjs";
import { userPreferenceScopePatch, presentMemory, createUserMemory, reviewExtractedMemory } from "../application/memoryOperationService.mjs";
import { validateMemoryClassification, parseMemoryClassification } from "../application/memoryTaxonomy.mjs";
import { presentMemoryRecallAudit } from "../application/memoryRecallService.mjs";
import { validateMemoryInput } from "../application/memoryUserValidation.mjs";

function currentScope(store, { sessionId, workerSessionId, projectId, actorId }) {
  const session = store.getSession(sessionId);
  if (!session || session.archived) throw deviceError("SESSION_NOT_FOUND", 404);
  const task = detailWorkerSession(store, session, workerSessionId);
  const currentProjectId = task?.project_id ?? session.projectId ?? null;
  if ((task?.id ?? null) !== workerSessionId || currentProjectId !== projectId) throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  return { session, task, projectId, sessionId, actor: { id: actorId } };
}

function ownedMemory(store, scope, id) {
  const row = store.getMemory(id);
  if (!row || row.owner_type !== (scope.task ? "workerSession" : "project")
      || row.owner_id !== (scope.task?.id ?? scope.projectId)) throw deviceError("MEMORY_NOT_FOUND", 404);
  return row;
}

export function createClientInspectorDatabase(store, coordinationState) {
  function detailScope(input) {
    const { session, task, projectId } = currentScope(store, input);
    return { session, task, project: projectId ? { id: projectId } : null };
  }
  return {
    readDetailDocumentScope: (id, bindingOnly) => readDetailDocumentScope(store, id, coordinationState, bindingOnly),
    readClientInspectorMemory: (input, id) => ownedMemory(store, currentScope(store, input), id),
    pollAutomationNotifications: (environment, cursor) => readAutomationNotifications(store, environment, cursor),
    readDetailFocusWorkerSessions: input => focusWorkerSessions(store, detailScope(input)),
    readDetailRecentRecalls: input => recentRecalls(store, detailScope(input)),
    readDetailMemoryHits: (input, cursor, limit) => memoryHits(store, detailScope(input), cursor, limit),
    readDetailMemoryPage: (input, cursor, limit, options) => memoryPage(store, detailScope(input), cursor, limit, options),
    readDetailInvalidations(after) {
      const revision = store.stateRevision();
      if (after == null || revision < after || revision - after > 256 || store.oldestStateChangeRevision() > after + 1)
        return {revision, reset:true};
      if (after === revision) return {revision, changes:[]};
      const rows = store.stateChangesAfter(after);
      if (rows.some(row => row.entityType === "protocol")) return { revision, reset: true };
      const unique = new Map(rows.map(row => [JSON.stringify([row.entityType,row.entityId]), row]));
      const changes = [...unique.values()].map(({entityType, entityId}) => {
        if (entityType === "session") {
          const session = store.getSession(entityId);
          return {entityType,entityId, fingerprint:detailSessionMetadata(session),
            session:session ? {workerSessionId:session.workerSessionId,projectId:session.projectId} : null};
        }
        return {entityType,entityId, ...(entityType === "workerSession" ? {projectId:store.getWorkerSession(entityId)?.project_id} : {})};
      });
      return {revision, changes, reset:!rows.length};
    },
    readClientInspectorScope(id, actorId, pinnedRead = false) {
      const reference = getSessionReferenceData(store, id);
      if (!reference?.session || reference.session.archived || reference.session.deletedAt || reference.logical?.archived)
        throw deviceError("SESSION_NOT_FOUND", 404);
      const { session, logical, sessionId } = reference;
      const logicalSessionId = logical?.logicalSessionId ?? sessionId;
      const projectId = session.projectId ?? null;
      // Pin reads are authorized by the exact Session grant. Never widen to the Project.
      const task = pinnedRead ? null : detailWorkerSession(store, session, logicalSessionId);
      return { session, sessionId, logicalSessionId,
        routingVersion:logical?.routingVersion ?? null, task, projectId, actor:{type:"user",id:actorId},
        context:{kind:"local_user",actorId,projectId}};
    },
    readClientInspectorArtifact(input, id) {
      const scope = currentScope(store, input), artifact = store.getArtifact(id);
      if (!artifact || artifact.projectId !== scope.projectId || artifact.status === "revoked"
          || (scope.session.sessionKind !== "projectChat" && artifact.scope !== "project"
            && !(artifact.scope === "session" && artifact.boundSessionId === scope.sessionId)))
        throw deviceError("ARTIFACT_NOT_FOUND", 404);
      return artifact;
    },
    readClientInspectorMemoryAudit(input, id) {
      ownedMemory(store, currentScope(store, input), id);
      return store.listMemoryAudit({memoryId:id});
    },
    readClientInspectorOverview: input => overview(store, currentScope(store, input)),
    readClientInspectorRecalls(input) {
      const { sessionId } = currentScope(store, input);
      return store.listMemoryRecallAudit({ sessionId, limit: 8 }).map(row => presentMemoryRecallAudit(store, row));
    },
    readClientInspectorMemoryPage(input, cursor) {
      const { task, projectId } = currentScope(store, input);
      const ownerId = task?.id ?? projectId;
      if (!ownerId) return { items: [], hasMore: false };
      const page = store.listMemoryPage({ ownerType: task ? "workerSession" : "project", ownerId, includeRevoked: true, limit: 50, cursor });
      return { items: page.items.map(presentMemory), hasMore: page.hasMore, nextCursor: page.nextCursor ?? null };
    },
    changeClientInspectorMemory(input, action, fields) {
      const scope = currentScope(store, input);
      const { sessionId, task } = scope;
      switch (action) {
      case "memory.create": {
        const input = { ownerType: task ? "workerSession" : "project", ownerId: task?.id ?? scope.projectId,
          kind: fields.kind, content: fields.content, preferenceScope: fields.preferenceScope, tags: tags(fields.tags), sourceSessionId: sessionId,
          ...validateMemoryClassification({ ...fields, ownerType: task ? "workerSession" : "project" }) };
        validateMemoryInput(input, store);
        return presentMemory(createUserMemory(store, input, scope.actor.id));
      }
      case "memory.rollback": {
        const memory = ownedMemory(store, scope, fields.id);
        const audit = store.getMemoryAudit(fields.auditId);
        if (!audit || audit.memoryId !== memory.id) throw deviceError("MEMORY_AUDIT_NOT_FOUND", 404);
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        if (Number(fields.expectedVersion) !== Number(memory.version ?? 1)) throw deviceError("MEMORY_VERSION_CHANGED", 409);
        const restored = store.rollbackMemoryAudit(fields.auditId, scope.actor.id);
        if (!restored) throw deviceError("MEMORY_AUDIT_NOT_ROLLBACKABLE", 409);
        return presentMemory(restored);
      }
      case "memory.confirm": case "memory.reject": {
        ownedMemory(store, scope, fields.id);
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        return presentMemory(reviewExtractedMemory(store, fields.id, {
          action: action === "memory.confirm" ? "confirm" : "reject",
          content: fields.content, expectedVersion: fields.expectedVersion,
          reason: fields.reason, actorId: scope.actor.id
        }));
      }
      case "memory.update": case "memory.revoke": case "memory.restore": {
        const memory = ownedMemory(store, scope, fields.id);
        if (Number(fields.expectedVersion) !== Number(memory.version ?? 1)) throw deviceError("MEMORY_VERSION_CHANGED", 409);
        const patch = { version: Number(memory.version ?? 1) + 1 };
        if (action === "memory.update") {
          if (memory.revoked_at) throw deviceError("MEMORY_REVOKED", 409);
          if (typeof fields.content !== "string" || !fields.content.trim()) throw deviceError("INVALID_MEMORY_CONTENT", 400);
          patch.content = fields.content.trim(); patch.tags = tags(fields.tags);
          Object.assign(patch, userPreferenceScopePatch(memory, patch.content, fields.preferenceScope));
          Object.assign(patch, validateMemoryClassification({ ...parseMemoryClassification(memory),
            ...fields, ownerType: memory.owner_type, kind: memory.kind }));
        } else {
          if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
          patch.revokedAt = action === "memory.revoke" ? new Date().toISOString() : null;
        }
        const updated = store.updateMemory(memory.id, patch);
        store.createMemoryAudit({ memoryId: memory.id, action: action.split(".")[1],
          actorType: "user", actorId: scope.actor.id, before: memory, after: updated, reason: fields.reason ?? null });
        return presentMemory(updated);
      }
      default: throw deviceError("INVALID_INSPECTOR_COMMAND", 400);
      }
    }
  };
}

function overview(store, { projectId, task }) {
    const sections = {};
    if (projectId && !task) {
      const focus = store.listWorkerSessionsByProject(projectId).filter(row => !row.archived && !row.deletion_status && row.lifecycle_state !== "done")
        .map(row => {
          const summary = parseSummary(row.user_summary_json);
          const current = summary?.state === "ready" && summary?.content?.schemaVersion === 1 && summary?.content?.basis?.taskRevision === row.revision;
          return { id: row.id, title: row.title, taskRevision: row.revision, updatedAt: row.updated_at,
            needsIntervention: current && summary.content.intervention === "required", summary };
        }).sort((a, b) => Number(b.needsIntervention) - Number(a.needsIntervention) || b.updatedAt.localeCompare(a.updatedAt));
      sections.focusTasks = focus.slice(0, 3);
    }
    return { ...sections,
      projectId, workerSessionId: task?.id ?? null, taskDefinition: task ? {

         summary: parseSummary(task.user_summary_json),
        title: task.title, revision: task.revision, priority: task.priority, mainAgentId: task.role_id, lifecycleState: task.lifecycle_state,
        autoTitleEnabled: task.auto_title_enabled !== 0,
        coordinationEnabled: task.coordination_enabled === 1,
        coordinationDispatches: store.listWorkerSessionCoordinationDispatches?.(task.id) ?? [],
        parentWorkerSessionId: task.parent_logical_session_id ?? null,
        hierarchy: store.hierarchySummaries?.([task.id]).get(task.id) ?? null,
        agents: (store.getProject(projectId)?.contributorAgentIds ?? []).map(id => {
          const agent = store.getAgent(id); return { id, name: agent?.name ?? id };
        })
      } : null,
      projectDescription: projectId ? store.getProject(projectId)?.description ?? "" : null };
}

function tags(value) {
  const items = typeof value === "string" ? value.split(",").map(v => v.trim()).filter(Boolean) : value ?? [];
  if (!Array.isArray(items) || items.some(v => typeof v !== "string" || !v.trim())) throw deviceError("INVALID_TAGS", 400);
  return items;
}
function parseSummary(value) { try { return JSON.parse(value ?? "null"); } catch { return null; } }

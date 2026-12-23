import { detailWorkerSession, inspectorArtifactOwned, inspectorMemoryOwned } from "./detailDocumentScope.mjs";
import { currentDetailScope } from "./detailRequestScope.mjs";
import { deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { executeClientCommand } from "./clientEntityCommands.mjs";
import { clientCommandPrincipalKey } from "./clientCommandPrincipal.mjs";
import { inspectorArtifactReceipt, inspectorArtifactTarget } from "./clientInspectorFiles.mjs";
import { publicArtifactResult } from "./attachmentPin.mjs";

const ACTION_FIELDS = {
  "abilities.update": ["expectedResourceVersion", "kind", "id", "disabled", "reset"],
  "reference.create": ["targetType", "targetId", "locator", "displayName"],
  "reference.update": ["id", "enabled", "locator"], "reference.delete": ["id"], "reference.refresh": ["id"],
  "reference.import": ["fileName", "dataBase64"], "artifact.import": ["fileName", "dataBase64", "title"],
  "artifact.create": ["title", "summary", "content", "mimeType", "relation", "required", "versionPolicy"],
  "artifact.publish": ["id", "title", "summary", "content", "expectedResourceVersion", "expectedPinnedVersion", "expectedPinnedHash", "referenceId"],
  "artifact.reference": ["id", "version", "required", "relation"],
  "artifact.acknowledge": ["id", "confirmed"],
  "artifact.unreference": ["id", "reason", "confirmed"],
  "artifact.revoke": ["id", "reason", "confirmed"],
  "artifact.supersede": ["id", "confirmed"],
  "provider.switch": ["providerId", "expectedRoutingVersion", "confirmed"],
  "memory.create": ["kind", "content", "tags", "primaryTopic", "secondaryTopics", "keywords", "appliesTo", "deliveryMode", "preferenceScope"],
  "memory.update": ["id", "content", "tags", "primaryTopic", "secondaryTopics", "keywords", "appliesTo", "deliveryMode", "preferenceScope", "expectedVersion"],
  "memory.revoke": ["id", "reason", "confirmed", "expectedVersion"],
  "memory.restore": ["id", "reason", "confirmed", "expectedVersion"],
  "memory.rollback": ["id", "auditId", "confirmed", "expectedVersion"],
  "memory.confirm": ["id", "content", "confirmed", "expectedVersion"],
  "memory.reject": ["id", "reason", "confirmed", "expectedVersion"],
  "workerSession.update": ["title", "priority", "mainAgentId", "autoTitleEnabled", "coordinationEnabled"],
  "workerSession.reclaimWorktree": ["confirmed"],
  "worktree.autoFollow": ["enabled", "expectedWorktreeId", "expectedTargetWorktreeId", "expectedHierarchyRevision", "expectedBindingRevision"],
};

/** Paired-user facade over the same services as desktop. Never proxies a URL. */
export class ClientInspectorAPI {
  constructor(options) { Object.assign(this, options); }
  scope(id, identity) {
    if (this.store.readDetailDocumentScope) {
      const { session, logicalSessionId, routingVersion, task, project } = currentDetailScope(this.store, id);
      const projectId = project?.id ?? task?.project_id ?? session.projectId ?? null;
      const actorId = `client-device:${identity.deviceId}`;
      return { session, sessionId: session.id, logicalSessionId, workerSessionId: session.workerSessionId ?? null, routingVersion, task, projectId,
        actor: { type: "user", id: actorId }, context: { kind: "local_user", actorId, projectId } };
    }
    let reference;
    try { reference = this.resolveSession(id); }
    catch (error) {
      if (error.code === "SESSION_NOT_FOUND") throw deviceError("SESSION_NOT_FOUND", 404);
      throw error;
    }
    const session = this.store.getSession(reference.sessionId);
    const task = detailWorkerSession(this.store, session, reference.logicalSessionId);
    const projectId = task?.project_id ?? session.projectId ?? null;
    return { session, sessionId: reference.sessionId, logicalSessionId: reference.logicalSessionId, routingVersion: reference.routingVersion,
      task, workerSessionId: session.workerSessionId ?? null, projectId, actor: { type: "user", id: `client-device:${identity.deviceId}` },
      context: { kind: "local_user", actorId: `client-device:${identity.deviceId}`, projectId } };
  }
  readScope(id, identity, pinnedRead = false) {
    return this.databaseStore.readClientInspectorScope(id, `client-device:${identity.deviceId}`, pinnedRead);
  }
  async snapshot(identity, id) {
    const scope = await this.readScope(id, identity);
    const { session, sessionId } = scope;
    const sections = {};
    const errors = {};
    // Independent sections retain independent failures; an Artifact timeout is not an empty list.
    const read = async (key, operation) => {
      try { sections[key] = await operation(); }
      catch (error) { errors[key] = error.code ?? "INSPECTOR_SECTION_FAILED"; }
    };
    await Promise.all([
      read("references", () => this.references.list(sessionId)),
      read("artifacts", () => this.artifactPage(scope, 0)),
      read("memories", () => this.memoryPage(scope)),
      read("recalls", () => this.databaseStore.readClientInspectorRecalls(databaseScope(scope))),
      read("schedules", () => this.schedules.list({ logicalSessionId: scope.logicalSessionId, status: "active" }, pairedDeviceActor(identity))),
      read("turn", () => this.observability.latestSummary(scope.logicalSessionId ?? sessionId, { kind: "local_user" })),
      read("providers", () => this.providers(sessionId)),
      ...(this.abilities ? [read("abilities", () => this.abilities.inspect(scope.logicalSessionId ?? sessionId))] : [])
    ]);
    const { focusTasks, ...details } = await this.databaseStore.readClientInspectorOverview(databaseScope(scope));
    if (focusTasks) sections.focusTasks = focusTasks;
    return { schemaVersion: 1, sessionId: id, resolvedSessionId: sessionId, ...details,
      summary: session.summary ?? null,
      environment: { logicalSessionId: scope.logicalSessionId, provider: session.external?.provider ?? null, agentId: session.agentId ?? null,
        cwd: session.external?.cwd ?? null, routingVersion: scope.routingVersion ?? null },
      sections, errors };
  }
  async artifactPage(scope, offset) {
    const { session, projectId, context } = scope;
    const options = { limit: 21, offset, currentProjectOnly: true, logicalSessionId: scope.logicalSessionId };
    const sessionOnly = session.sessionKind === "worker" || !projectId;
    const rows = sessionOnly && this.artifacts.listForSession
      ? await this.artifacts.listForSession(context, scope.sessionId, session.workerSessionId ?? null, options)
      : sessionOnly ? [] : await this.artifacts.list(context, options);
    const items = rows.slice(0, 20).map(item => publicArtifactResult({ ...item, audit: (item.audit ?? []).slice(0, 30) }));
    return { items, hasMore: rows.length > 20, nextOffset: rows.length > 20 ? offset + items.length : null };
  }
  memoryPage(scope, cursor = undefined) {
    return this.databaseStore.readClientInspectorMemoryPage(databaseScope(scope), cursor ?? null);
  }
  async read(identity, sessionId, resource, input = {}) {
    const scope = await this.readScope(sessionId, identity, resource === "artifact" && input.referenceId != null);
    if (resource === "abilities" && this.abilities) return this.abilities.inspect(scope.logicalSessionId ?? scope.sessionId);
    if (resource === "session-worktree") {
      if (!this.readSessionWorktree) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      // Parameters cannot select an unrelated repository or Worktree.
      return this.readSessionWorktree(scope.sessionId);
    }
    if (resource === "header") {
      const external = scope.session.external ?? {};
      return {
        schemaVersion: 1,
        provider: external.provider ?? null,
        cwd: external.workspace?.path ?? external.cwd ?? null,
        branchName: external.workspace?.branchName ?? null,
        continuationState: external.workspace?.continuationState ?? null,
        transitionStrategy: external.workspace?.transitionStrategy ?? null
      };
    }
    if (resource === "artifacts") {
      if (!Number.isSafeInteger(input.offset) || input.offset < 0) throw deviceError("INVALID_OFFSET", 400);
      return this.artifactPage(scope, input.offset);
    }
    if (resource === "memories") return this.memoryPage(scope, input.cursor);
    if (resource === "artifact") {
      // Explicit pins are authorized in the existing joined grant query. A
      // legacy unpinned request must prove ownership before creating a read grant.
      if (input.referenceId == null) await this.artifact(scope, input.id);
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.readId ?? "")) throw deviceError("INVALID_READ_ID", 400);
      return this.artifacts.get(this.artifactReadContext(scope), input.id, {
        version: input.version, contentHash: input.contentHash, referenceId: input.referenceId,
        offset: input.offset, limit: 65536, turnExecutionId: `device-inspector:${identity.deviceId}:${input.readId}`
      });
    }
    if (resource === "turn" || resource === "trace") {
      const summary = await this.observability.summary(input.id, { kind: "local_user" });
      if (!summary || summary.identity.logicalSessionId !== (scope.logicalSessionId ?? scope.sessionId)) throw deviceError("TURN_NOT_CURRENT", 409);
      if (resource === "turn") return summary;
      return this.observability.spans(input.id, { cursor: input.cursor, limit: 100, context: { kind: "local_user" } });
    }
    if (resource === "memory-audit") {
      return { items: await this.databaseStore.readClientInspectorMemoryAudit(databaseScope(scope), input.id) };
    }
    if (resource === "worker-session-worktree") {
      if (!scope.task) throw deviceError("TASK_REQUIRED", 409);
      return this.inspectWorkerSessionWorktree(scope.task.id);
    }
    throw deviceError("ROUTE_NOT_AVAILABLE", 404);
  }
  artifactReadContext(scope) {
    const imageViewer = { sessionId: scope.sessionId, projectId: scope.projectId, routingVersion: scope.routingVersion,
      logicalSessionId: scope.routingVersion == null && scope.logicalSessionId === scope.sessionId ? null : scope.logicalSessionId };
    return { ...scope.context, imageViewer };
  }
  artifact(scope, id) {
    if (this.databaseStore) return this.databaseStore.readClientInspectorArtifact(databaseScope(scope), id);
    const artifact = this.store.getArtifact(id);
    if (!inspectorArtifactOwned(scope, artifact)) throw deviceError("ARTIFACT_NOT_FOUND", 404);
    return artifact;
  }
  memory(scope, id) {
    if (this.databaseStore) return this.databaseStore.readClientInspectorMemory(databaseScope(scope), id);
    const memory = this.store.getMemory(id);
    if (!inspectorMemoryOwned(scope, memory)) throw deviceError("MEMORY_NOT_FOUND", 404);
    return memory;
  }
  command(api, identity, sessionId, input, revalidate) {
    const fields = ACTION_FIELDS[input?.action];
    if (!fields || !/^[A-Za-z0-9_-]{8,128}$/.test(input?.requestId ?? "")
        || !input.fields || typeof input.fields !== "object" || Array.isArray(input.fields)
        || Object.keys(input.fields).some(key => !fields.includes(key))) throw deviceError("INVALID_INSPECTOR_COMMAND", 400);
    return Promise.all([this.readScope(sessionId, identity), api.schemaReady]).then(([scope]) => executeClientCommand(api, identity, revalidate, {
      kind: `inspector:${input.action}`, entityId: scope.sessionId, requestId: input.requestId,
      fields: input.fields, uncertainCode: "INSPECTOR_OUTCOME_UNCERTAIN",
      run: async fingerprint => {
        let current = await this.readScope(sessionId, identity);
        if (/^(reference|memory|abilities)\./.test(input.action) && (current.logicalSessionId !== scope.logicalSessionId
            || current.sessionId !== scope.sessionId || current.projectId !== scope.projectId
            || current.workerSessionId !== scope.workerSessionId)) throw deviceError("DETAIL_SCOPE_CHANGED", 409);
        if (input.action.startsWith("artifact.")) {
          if (current.logicalSessionId !== sessionId || current.logicalSessionId !== scope.logicalSessionId || current.sessionId !== scope.sessionId
              || current.projectId !== scope.projectId || current.routingVersion !== scope.routingVersion)
            throw deviceError("DETAIL_SCOPE_CHANGED", 409);
          if (revalidate) {
            const revalidateUser = async () => {
              if (clientCommandPrincipalKey(await revalidate()) !== clientCommandPrincipalKey(identity))
                throw deviceError("INVALID_CREDENTIAL", 401);
            };
            current = { ...current, context: { ...current.context, revalidateUser } };
          }
        }
        return this.perform(current, input.action, input.fields, fingerprint);
      }
    }));
  }
  async perform(scope, action, fields, fingerprint) {
    const { sessionId, task } = scope;
    const context = action.startsWith("artifact.") ? { ...scope.context, inspectorOwner: {
      logicalSessionId: scope.logicalSessionId, sessionId, routingVersion: scope.routingVersion
    } } : scope.context;
    switch (action) {
      case "abilities.update": {
        if (!this.abilities) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        const receipt = await this.abilities.update(scope.logicalSessionId ?? sessionId, { ...fields, requestId: fingerprint });
        if (!receipt.idempotentReplay) this.onAbilitiesChanged?.(scope, receipt);
        return receipt;
      }
      case "worktree.autoFollow": return this.setWorktreeAutoFollow(sessionId, fields);
      case "reference.import": case "artifact.import": return this.importFile({ ...scope, context }, action, fields, fingerprint);
      case "reference.create": return this.references.create(sessionId, fields.targetType === "session"
        ? { ...fields, targetId: (await this.databaseStore.readClientInspectorScope(fields.targetId, scope.actor.id)).sessionId } : fields);
      case "reference.update": {
        if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") throw deviceError("INVALID_ENABLED", 400);
        if (fields.locator !== undefined && typeof fields.locator !== "string") throw deviceError("INVALID_FILE_REFERENCE", 400);
        if (fields.enabled === undefined && fields.locator === undefined) throw deviceError("INVALID_ENABLED", 400);
        return this.references.update(sessionId, fields.id, {
          ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
          ...(fields.locator !== undefined ? { locator: fields.locator } : {}) });
      }
      case "reference.delete": await this.references.delete(sessionId, fields.id); return { removed: true };
      case "reference.refresh": return this.references.refresh(sessionId, fields.id);
      case "artifact.create": {
        if (!scope.projectId) throw deviceError("PROJECT_REQUIRED", 409);
        if (fields.versionPolicy && !["fixed", "latest_approved"].includes(fields.versionPolicy)) throw deviceError("INVALID_VERSION_POLICY", 400);
        if (fields.relation && !["implementation_spec", "security_requirement", "test_plan", "research_evidence", "handoff", "acceptance_evidence"].includes(fields.relation)) throw deviceError("INVALID_ARTIFACT_RELATION", 400);
        const artifact = await this.artifacts.create(context, { ...fields, ...inspectorArtifactTarget(scope, fingerprint) });
        return inspectorArtifactReceipt(artifact);
      }
      case "artifact.publish": {
        const artifact = await this.artifact(scope, fields.id);
        if (artifact.visibility === "session_private" && artifact.boundSessionId === sessionId) {
          if (typeof fields.referenceId !== "string" || !fields.referenceId.trim()) throw deviceError("ARTIFACT_REFERENCE_REQUIRED", 400);
          const result = await this.artifacts.publishAndRepin(context, fields.id, { ...fields, sessionId,
            logicalSessionId: scope.logicalSessionId, idempotencyKey: fingerprint });
          return inspectorArtifactReceipt({ ...result, version: result.pinnedVersion });
        }
        if (artifact.scope !== "project") throw deviceError("ARTIFACT_READ_ONLY", 409);
        return publicArtifactResult(await this.artifacts.publishVersion(context, fields.id, fields));
      }
      case "artifact.reference": {
        if (!scope.logicalSessionId) throw deviceError("LOGICAL_SESSION_ID_REQUIRED", 409);
        return this.artifacts.createReference(context, fields.id, { ...fields, logicalSessionId: scope.logicalSessionId,
          versionPolicy: "fixed", reuseExisting: true });
      }
      case "artifact.acknowledge": case "artifact.unreference": {
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        // Recheck the audience alongside the mutation, not in a separate lookup.
        return action === "artifact.acknowledge" ? this.artifacts.acknowledgePendingReference(context, fields.id)
          : this.artifacts.revokeReference(context, fields.id, fields.reason ?? "user");
      }
      case "artifact.supersede": case "artifact.revoke": {
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        return publicArtifactResult(await (action === "artifact.supersede" ? this.artifacts.supersede(context, fields.id)
          : this.artifacts.revokeArtifact(context, fields.id, fields.reason ?? "user")));
      }
      case "provider.switch": {
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        return this.switchProvider(sessionId, fields.providerId, fingerprint, fields.expectedRoutingVersion);
      }
      case "workerSession.update": {
        if (!task) throw deviceError("TASK_REQUIRED", 409);
        if (fields.mainAgentId && !((await this.databaseStore.getProject(scope.projectId))?.contributorAgentIds ?? []).includes(fields.mainAgentId)) {
          throw deviceError("AGENT_OUTSIDE_PROJECT", 403);
        }
        return this.updateWorkerSession(task.id, fields, task);
      }
      case "workerSession.reclaimWorktree": {
        if (!task) throw deviceError("TASK_REQUIRED", 409);
        if (fields.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
        return this.reclaimWorkerSessionWorktree(task.id);
      }
      case "memory.create": case "memory.rollback": case "memory.confirm": case "memory.reject":
      case "memory.update": case "memory.revoke": case "memory.restore":
        return this.databaseStore.changeClientInspectorMemory(databaseScope(scope), action, fields);
      default: throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    }
  }
}

function databaseScope(scope) {
  return { sessionId: scope.sessionId, logicalSessionId: scope.logicalSessionId,
    workerSessionId: scope.session.workerSessionId ?? null, projectId: scope.projectId ?? null, actorId: scope.actor.id };
}

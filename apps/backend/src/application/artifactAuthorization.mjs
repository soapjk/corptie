import { createHash } from "node:crypto";
import { canReadArtifact } from "../domain/sessionAuthorization.mjs";
import { authenticatedArtifactInvocation } from "./artifactAuthorityPort.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";

export class SessionAuthorizationResolver {
  constructor({ store } = {}) {
    if (!store) throw new TypeError("SessionAuthorizationResolver requires a store.");
    this.store = store;
  }

  resolve(input = {}) {
    const invocation = input.invocationContext?.revalidate();
    if (input.invocationContext) input = authenticatedArtifactInvocation({
      ...input, logicalSessionId: input.authenticatedLogicalSessionId ?? input.logicalSessionId
    }, invocation);
    const claimedLogicalSessionId = normalized(input.logicalSessionId ?? input.authenticatedLogicalSessionId);
    const claimedProductSessionId = normalized(input.sessionId);
    const claimedRoutingVersion = input.routingVersion;
    const claimedSession = claimedProductSessionId ? this.store.getSession(claimedProductSessionId) : null;
    const owner = claimedLogicalSessionId && this.store.getSessionOwnership
      ? this.store.getSessionOwnership(claimedLogicalSessionId, { creationParent: !claimedSession || !!claimedSession.taskId }) : null;
    const logical = owner ? { ...owner, legacySessionId: owner.historicalSessionId,
      // An unmigrated route can carry the default assistant kind while
      // the active Worker still proves ownership via its resource.
      projectId: Object.hasOwn(owner, "logicalProjectId") ? owner.logicalProjectId : owner.projectId,
      activeBinding: owner.bindingId ? { bindingId: owner.bindingId, routingVersion: owner.bindingRoutingVersion } : null }
      : claimedLogicalSessionId ? (this.store.getSessionOwnership ? null : this.store.getLogicalSession(claimedLogicalSessionId))
      : claimedProductSessionId ? this.store.getLogicalSessionByLegacySessionId(claimedProductSessionId) : null;
    if (claimedRoutingVersion != null && logical?.routingVersion !== claimedRoutingVersion)
      throw bindingError("Authenticated Session route changed.");
    if (claimedLogicalSessionId && (logical?.logicalSessionId !== claimedLogicalSessionId || !logical.legacySessionId))
      throw bindingError("Authenticated logical Session is not active.");
    if (claimedProductSessionId && logical?.legacySessionId && logical.legacySessionId !== claimedProductSessionId) {
      throw bindingError("Logical Session and product Session bindings do not match.");
    }
    const productSessionId = logical?.legacySessionId ?? claimedProductSessionId;
    const session = claimedProductSessionId ? claimedSession : productSessionId ? this.store.getSession(productSessionId) : null;
    if (!session || session.id !== productSessionId || session.deletedAt || logical?.deletedAt)
      throw bindingError("Artifact access requires an authenticated active Session.");
    const agent = session.agentId ? this.store.getAgent(session.agentId) : null;
    if (!agent) throw bindingError("Session Agent binding is invalid.");
    if (!invocation && input.actorId && input.actorId !== session.agentId) throw bindingError("Authenticated Agent does not match the Session binding.");
    const sessionKind = session.sessionKind;
    if (!["worker", "projectChat", "assistantChat"].includes(sessionKind)) throw bindingError("Session kind is invalid.");
    if (input.expectedSessionKind && input.expectedSessionKind !== sessionKind) throw bindingError("Session kind changed.");
    const project = session.projectId ? this.store.getProject(session.projectId) : null;
    if (sessionKind !== "assistantChat" && !project) throw bindingError("Session Project binding is invalid.");
    if (owner && (!owner.historicalSessionId || owner.historicalSessionId !== session.id
        || (owner.projectId && owner.projectId !== project?.id)
        || (logical.projectId && owner.sessionKind !== sessionKind)
        || (owner.mainAgentId && owner.mainAgentId !== session.agentId)
        || (owner.taskId ?? null) !== (session.taskId ?? null))) {
      throw bindingError("Artifact Session ownership changed.");
    }
    let task = null, delegatedOwner = null;
    if (input.projectId != null && input.projectId !== project?.id) throw bindingError("Authenticated Project changed.");
    if (sessionKind === "worker") {
      if ((input.requireLogicalBinding || logical) && (!logical?.activeBinding
          || logical.activeBinding.routingVersion !== logical.routingVersion || logical.transitionState || session.transitionState))
        throw bindingError("An active Worker route is required.");
      const taskId = owner?.taskId ?? session.taskId;
      const shadow = session.sessionPurpose === "coordinationShadow" || session.shadowOwnerSessionId;
      const delegation = shadow && input.allowCoordinationRead === true && logical && taskId
        ? coordinationDelegation(this.store, logical.logicalSessionId) : null;
      const delegatedRead = !!delegation && delegation.taskId === taskId;
      if (delegatedRead) delegatedOwner = delegation.ownerSessionId;
      if (shadow && !delegatedRead) throw bindingError("A shadow cannot modify its owner's attachments.");
      // A live thread does not prove the resource still belongs to this
      // Worker. The owner query checks the reverse edge in the same read.
      if (taskId && owner) {
        if (!delegatedRead && !owner.isCurrentWorker)
          throw bindingError("Worker Session no longer owns its exact Task binding.");
        task = { id: taskId, project_id: project.id, resource_version: owner.resourceVersion };
      } else if (!taskId && logical?.projectId === project.id) {
        task = null;
      } else {
        task = taskId ? this.store.getTask(taskId) : null;
        if (!task || task.project_id !== project.id || task.archived
          || task.current_session_id !== session.id && !delegatedRead
          || task.deletion_status) {
          throw bindingError("Worker Session no longer owns its exact Task binding.");
        }
      }
    }
    const logicalSessionId = logical?.logicalSessionId ?? session.external?.logicalSessionId ?? session.id;
    const claimedProviderBindingId = normalized(input.providerBindingId);
    const activeProviderBindingId = logical?.activeBinding?.bindingId ?? null;
    if (claimedProviderBindingId && claimedProviderBindingId !== activeProviderBindingId
        && (activeProviderBindingId || logical || claimedProviderBindingId !== "product-session:" + session.id)) {
      throw bindingError("Provider binding is not the logical Session's active route.");
    }
    const providerBindingId = activeProviderBindingId
      ?? claimedProviderBindingId
      ?? `product-session:${session.id}`;
    const ownershipRevision = owner?.resourceVersion ?? logical?.ownershipRevision ?? null;
    const permissionSnapshot = owner?.permissionSnapshotJson ?? (logical?.activeBinding
      ? JSON.stringify(logical.activeBinding.permissionSnapshot ?? {}) : null);
    const authorizationRevision = revision([
      logicalSessionId, logical?.routingVersion ?? 0, providerBindingId,
      ...(permissionSnapshot && permissionSnapshot !== "{}" ? [permissionSnapshot] : []),
      session.id, session.updatedAt ?? "", sessionKind, session.agentId,
      project?.id, task?.id ?? "", ownershipRevision ?? task?.resource_version ?? 0,
      task?.updated_at ?? ""
    ]);
    return Object.freeze({
      logicalSessionId,
      productSessionId: session.id,
      routingVersion: logical?.routingVersion ?? null,
      sessionOwned: Boolean(logical?.projectId),
      delegatedOwner,
      ownershipRevision,
      permissionRevision: permissionSnapshot != null ? revision([permissionSnapshot]) : null,
      archived: Boolean(session.archived || logical?.archived),
      sessionKind,
      agentId: session.agentId,
      projectId: project?.id ?? null,
      taskId: task?.id ?? null,
      providerBindingId,
      authorizationRevision,
      session,
      task
    });
  }
}

export class ArtifactReferenceAuthorizer {
  constructor({ store } = {}) {
    if (!store) throw new TypeError("ArtifactReferenceAuthorizer requires a store.");
    this.store = store;
  }

  authorize(context, request = {}) {
    const artifactId = required(request.artifactId, "artifactId");
    const explicitReferenceId = normalized(request.referenceId);
    if (!explicitReferenceId || explicitReferenceId !== request.referenceId) throw hiddenArtifactError();
    const records = this.store.getArtifactAuthorizationRecords(artifactId, explicitReferenceId,
      Number.isSafeInteger(request.version) ? request.version : null, context.imageViewer ?? null);
    if (context.imageViewer) {
      const viewer = records?.viewer, claimed = context.imageViewer;
      if (!viewer || !viewer.sessionId || viewer.sessionId !== claimed.sessionId
          || (claimed.logicalSessionId && viewer.logicalSessionId !== claimed.logicalSessionId)
          || (claimed.projectId !== undefined && viewer.projectId !== claimed.projectId)
          || (claimed.bindingId && viewer.bindingId !== claimed.bindingId)
          || (claimed.routingVersion != null && viewer.routingVersion !== claimed.routingVersion)
          || (claimed.forSubmission && (viewer.readOnly || !viewer.bindingId))) throw hiddenArtifactError();
      context = { ...viewer, authorizationRevision: revision([
        context.authorizationRevision, viewer.logicalSessionId, viewer.sessionId, viewer.projectId,
        viewer.routingVersion, viewer.bindingId, viewer.kind, viewer.taskId, viewer.readOnly
      ]) };
    }
    const artifact = records?.artifact;
    if (!artifact || artifact.status === "revoked") {
      throw hiddenArtifactError();
    }
    const reference = records?.reference;
    if (!reference || reference.referenceId !== explicitReferenceId || reference.artifactId !== artifactId
        || artifact.artifactId !== artifactId || reference.revokedAt
        || reference.projectId !== artifact.projectId || context.projectId !== artifact.projectId
        || !referenceAudience(context, artifact, reference)) throw hiddenArtifactError();
    const version = positiveInteger(request.version, "version");
    if (reference.pinnedVersion !== version) {
      throw artifactError("ARTIFACT_VERSION_NOT_PINNED", "Requested Artifact version is not pinned by an active Reference.", 403);
    }
    const artifactVersion = records?.version;
    if (!artifactVersion) throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "Pinned Artifact version is missing.", 404);
    if (artifactVersion.artifactId !== artifactId || artifactVersion.version !== version) throw hiddenArtifactError();
    const contentHash = checkedArtifactHash(request.contentHash, reference.pinnedHash, artifactVersion.contentHash);
    const authorizationRevision = revision([
      context.authorizationRevision,
      artifact.resourceVersion,
      reference.referenceId,
      reference.resourceVersion,
      reference.revokedAt ?? "",
      reference.pinnedVersion
    ]);
    return Object.freeze({ artifact, version: artifactVersion, reference, authorizationRevision, contentHash });
  }
}


export function artifactError(code, message, statusCode, details = null) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
}

function hiddenArtifactError() {
  return artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact was not found or is not authorized for this Session.", 404);
}

function bindingError(message) {
  return artifactError("ARTIFACT_SESSION_BINDING_INVALID", message, 409);
}

function revision(parts) {
  return createHash("sha256").update(parts.map((value) => String(value ?? "")).join("\0")).digest("hex");
}


function positiveInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw artifactError("ARTIFACT_INVALID_INPUT", `${field} must be a positive integer.`, 400);
  return value;
}

function required(value, field) {
  const text = normalized(value);
  if (!text) throw artifactError("ARTIFACT_INVALID_INPUT", `${field} is required.`, 400);
  return text;
}

function normalized(value) { return typeof value === "string" && value.trim() ? value.trim() : null; }

// An explicit reference names its own audience. A system-created work-scope
// reference carries only the reader's existing access to this Artifact.
function referenceAudience(context, artifact, reference) {
  if (["local_user", "platform_admin"].includes(context.kind)) return true;
  const session = context.productSessionId ?? context.sessionId;
  if (!session || !["worker", "projectChat", "assistantChat"].includes(context.kind)) return false;
  if (context.kind === "projectChat" && context.projectId) return true;
  if (reference.sessionId || reference.taskId) {
    return (!reference.sessionId || [session, context.logicalSessionId, context.delegatedOwner].includes(reference.sessionId))
      && (!reference.taskId || reference.taskId === context.taskId);
  }
  return reference.authorizedByActorId === "system:work-scope-read" && canReadArtifact(context, artifact);
}

export function checkedArtifactHash(...values) {
  let expected;
  for (const value of values) {
    if (value == null) continue;
    if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value) || (expected && expected !== value)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "The fixed Artifact content does not match.", 409);
    }
    expected = value;
  }
  return expected;
}

export function verifyArtifactBytes(bytes, ...hashes) {
  return checkedArtifactHash(...hashes, createHash("sha256").update(bytes).digest("hex"));
}

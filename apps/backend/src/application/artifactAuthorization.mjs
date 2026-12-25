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
      ? this.store.getSessionOwnership(claimedLogicalSessionId) : null;
    const logical = owner ? { ...owner, legacySessionId: owner.historicalSessionId,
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
    if (logical && ((logical.projectId ?? null) !== (session.projectId ?? null)
        || logical.sessionKind !== sessionKind || (logical.mainAgentId && logical.mainAgentId !== session.agentId))) {
      throw bindingError("Artifact Session ownership changed.");
    }
    if (input.projectId != null && input.projectId !== project?.id) throw bindingError("Authenticated Project changed.");
    let worker = null, delegatedOwner = null;
    if (sessionKind === "worker") {
      if (!logical?.activeBinding || session.archived || logical.archived || logical.activeBinding.routingVersion !== logical.routingVersion
          || logical.transitionState || session.transitionState)
        throw bindingError("An active Worker route is required.");
      const shadow = session.sessionPurpose === "coordinationShadow" || session.shadowOwnerSessionId;
      if (shadow) {
        const delegation = input.allowCoordinationRead && logical && coordinationDelegation(this.store, logical.logicalSessionId);
        if (!delegation?.ownerSessionId || !delegation.workerSessionId || delegation.ownerSessionId === session.id
            || delegation.mainSessionId !== delegation.workerSessionId || delegation.mainSessionId === logical.logicalSessionId)
          throw bindingError("An active coordination read delegation is required.");
        delegatedOwner = delegation.ownerSessionId;
        worker = { id: logical.logicalSessionId };
      } else {
        const workerSessionId = session.workerSessionId;
        if (!workerSessionId || logical.logicalSessionId !== workerSessionId
            || owner && (!owner.isCurrentWorker || owner.workerSessionId !== workerSessionId)) {
          throw bindingError("Worker Session ownership changed.");
        }
        worker = owner ? { id: workerSessionId, project_id: project.id, legacy_session_id: session.id,
          role_id: owner.mainAgentId, ownership_revision: owner.ownershipRevision ?? owner.resourceVersion } : this.store.getWorkerSession(workerSessionId);
        if (!worker || worker.project_id !== project.id || worker.archived || worker.deletion_status
            || worker.deleted_at || worker.legacy_session_id !== session.id || worker.role_id !== session.agentId) {
          throw bindingError("Worker Session projection changed.");
        }
      }
    }
    const logicalSessionId = logical?.logicalSessionId ?? worker?.id ?? session.external?.logicalSessionId ?? session.id;
    if (input.workerSessionId != null && input.workerSessionId !== worker?.id)
      throw bindingError("Worker identity changed.");
    const claimedProviderBindingId = normalized(input.providerBindingId);
    const activeProviderBindingId = logical?.activeBinding?.bindingId ?? null;
    if (claimedProviderBindingId && claimedProviderBindingId !== activeProviderBindingId
        && (activeProviderBindingId || logical || claimedProviderBindingId !== "product-session:" + session.id)) {
      throw bindingError("Provider binding is not the logical Session's active route.");
    }
    const providerBindingId = activeProviderBindingId
      ?? claimedProviderBindingId
      ?? `product-session:${session.id}`;
    const ownershipRevision = logical?.ownershipRevision ?? owner?.resourceVersion ?? worker?.ownership_revision ?? null;
    const permissionSnapshot = owner?.permissionSnapshotJson ?? (logical?.activeBinding
      ? JSON.stringify(logical.activeBinding.permissionSnapshot ?? {}) : null);
    const authorizationRevision = revision([
      logicalSessionId, logical?.routingVersion ?? 0, providerBindingId,
      ...(permissionSnapshot && permissionSnapshot !== "{}" ? [permissionSnapshot] : []),
      session.id, session.updatedAt ?? "", sessionKind, session.agentId,
      project?.id, worker?.id ?? "", delegatedOwner, ownershipRevision ?? 0
    ]);
    return Object.freeze({
      logicalSessionId,
      productSessionId: session.id,
      routingVersion: logical?.routingVersion ?? null,
      delegatedOwner,
      ownershipRevision,
      permissionRevision: permissionSnapshot != null ? revision([permissionSnapshot]) : null,
      archived: Boolean(session.archived || logical?.archived),
      sessionKind,
      agentId: session.agentId,
      projectId: project?.id ?? null,
      workerSessionId: worker?.id ?? null,
      providerBindingId,
      authorizationRevision,
      session,
      workerSession: worker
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
        viewer.routingVersion, viewer.bindingId, viewer.kind, viewer.workerSessionId, viewer.readOnly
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
  if (["local_user", "platform_admin"].includes(context.kind))
    return hasArtifactAccess(context, artifact);
  const session = context.productSessionId ?? context.sessionId;
  if (!session || !["worker", "projectChat", "assistantChat"].includes(context.kind)) return false;
  if (reference.sessionId) return reference.sessionId === session || reference.sessionId === context.delegatedOwner;
  return reference.authorizedByActorId === "system:work-scope-read" && hasArtifactAccess(context, artifact);
}

// A logical ID may also be another Session's projection ID. Never use the
// logical identifier, source, role or project membership as private ownership.
export function hasArtifactAccess(context, artifact, store) {
  if (artifact.status === "revoked" || context.projectId !== artifact.projectId) return false;
  if (artifact.scope === "session") {
    if (artifact.visibility !== "session_private") return false;
    if (!artifact.boundSessionId) return artifact.retainedAfterDeletion === true && ["local_user","platform_admin"].includes(context.kind);
    if (["worker", "projectChat", "assistantChat"].includes(context.kind))
      return artifact.boundSessionId === (context.productSessionId ?? context.sessionId)
        || artifact.boundSessionId === context.delegatedOwner;
  } else if (artifact.scope !== "project" || !["project_private", "repository_tracked"].includes(artifact.visibility)) {
    return false;
  }
  return canReadArtifact(context, artifact, store);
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

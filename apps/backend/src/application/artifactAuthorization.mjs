import { createHash } from "node:crypto";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";

export class SessionAuthorizationResolver {
  constructor({ store } = {}) {
    if (!store) throw new TypeError("SessionAuthorizationResolver requires a store.");
    this.store = store;
  }

  resolve(input = {}) {
    const invocation = input.invocationContext?.revalidate();
    const claimedLogicalSessionId = normalized(invocation?.metadata.logicalSessionId ?? input.authenticatedLogicalSessionId ?? input.logicalSessionId);
    const claimedProductSessionId = normalized(input.sessionId);
    const logical = claimedLogicalSessionId
      ? this.store.getLogicalSession(claimedLogicalSessionId)
      : claimedProductSessionId ? this.store.getLogicalSessionByLegacySessionId(claimedProductSessionId) : null;
    if (claimedLogicalSessionId && !logical) throw bindingError("Authenticated logical Session is not active.");
    if (claimedProductSessionId && logical?.legacySessionId && logical.legacySessionId !== claimedProductSessionId) {
      throw bindingError("Logical Session and product Session bindings do not match.");
    }
    const productSessionId = logical?.legacySessionId ?? claimedProductSessionId;
    const session = productSessionId ? this.store.getSession(productSessionId) : null;
    if (!session) throw bindingError("Artifact access requires an authenticated active Session.");
    const canonicalOwnership = logical?.lifecycleState != null;
    // Source-level read budget: logical + Session projection + Role + Project
    // stay at four calls for a Worker. Canonical ownership removes the fifth
    // Task read; routing/ownership checks reuse the logical row. Runtime timing
    // and query plans are verified separately on an isolated final snapshot.
    if (canonicalOwnership && (logical.projectId !== session.projectId || logical.sessionKind !== session.sessionKind
      || logical.agentId !== session.agentId || logical.deletedAt)) throw bindingError('Session ownership projection changed.');
    const agent = session.agentId ? this.store.getAgent(session.agentId) : null;
    if (!agent) throw bindingError("Session Agent binding is invalid.");
    if (!invocation && input.actorId && input.actorId !== session.agentId) throw bindingError("Authenticated Agent does not match the Session binding.");
    const sessionKind = session.sessionKind;
    if (!["worker", "projectChat", "assistantChat"].includes(sessionKind)) throw bindingError("Session kind is invalid.");
    if (input.expectedSessionKind && input.expectedSessionKind !== sessionKind) throw bindingError("Session kind changed.");
    const project = session.projectId ? this.store.getProject(session.projectId) : null;
    if (sessionKind !== "assistantChat" && !project) throw bindingError("Session Project binding is invalid.");
    let task = null;
    if (sessionKind === "worker" && !canonicalOwnership) {
      task = session.taskId ? this.store.getTask(session.taskId) : null;
      // Only the host's read port opts in. Ordinary Artifact tools and every
      // write still require the exact current Session; a shadow is not its owner.
      const delegatedRead = input.allowCoordinationRead === true && logical
        && coordinationDelegation(this.store, logical.logicalSessionId)?.taskId === task?.id;
      if (!task || task.project_id !== project.id
        || task.current_session_id !== session.id && !delegatedRead
        || task.deletion_status === "deleting") {
        throw bindingError("Worker Session no longer owns its exact Task binding.");
      }
    }
    const logicalSessionId = logical?.logicalSessionId ?? session.external?.logicalSessionId ?? session.id;
    const claimedProviderBindingId = normalized(input.providerBindingId);
    const activeProviderBindingId = logical?.activeBinding?.bindingId ?? null;
    if (canonicalOwnership && sessionKind === 'worker' && (!activeProviderBindingId
      || logical.archived || session.archived || session.deletedAt
      || (Object.hasOwn(logical,'workResourceId') && (!logical.workResourceId || logical.deletionStatus
        || logical.currentSessionId !== session.id || logical.workResourceId !== session.taskId))
      || logical.activeBinding.routingVersion !== logical.routingVersion))
      throw bindingError('Worker Session has no current execution route.');
    if (!invocation && claimedProviderBindingId && activeProviderBindingId
      && claimedProviderBindingId !== activeProviderBindingId) {
      throw bindingError("Provider binding is not the logical Session's active route.");
    }
    const providerBindingId = activeProviderBindingId
      ?? claimedProviderBindingId
      ?? `product-session:${session.id}`;
    const authorizationRevision = revision([
      logicalSessionId, logical?.routingVersion ?? 0, providerBindingId,
      session.id, session.updatedAt ?? "", sessionKind, session.agentId,
      project?.id, task?.id ?? "", task?.resource_version ?? 0,
      task?.updated_at ?? "", logical?.ownershipRevision ?? 0
    ]);
    return Object.freeze({
      logicalSessionId,
      productSessionId: session.id,
      sessionKind,
      agentId: session.agentId,
      projectId: project?.id ?? null,
      taskId: task?.id ?? null,
      providerBindingId,
      authorizationRevision,
      canonicalOwnership,
      ownershipRevision: logical?.ownershipRevision ?? null,
      routingVersion: logical?.routingVersion ?? null,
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
    if (!explicitReferenceId) throw hiddenArtifactError();
    const records = this.store.getArtifactAuthorizationRecords(artifactId, explicitReferenceId, Number.isSafeInteger(request.version) ? request.version : null);
    const artifact = records?.artifact;
    if (!artifact || artifact.status === "revoked") {
      throw hiddenArtifactError();
    }
    const isManager = ["projectChat", "local_user", "platform_admin"].includes(context.kind);
    const reference = records?.reference;
    if (!reference || reference.artifactId !== artifactId || reference.revokedAt ||
      !(context.productSessionId || isManager || reference.authorizedByActorId === "system:work-scope-read" ||
        (context.taskId && reference.taskId === context.taskId))) throw hiddenArtifactError();
    const version = positiveInteger(request.version, "version");
    if (reference.pinnedVersion !== version) {
      throw artifactError("ARTIFACT_VERSION_NOT_PINNED", "Requested Artifact version is not pinned by an active Reference.", 403);
    }
    const artifactVersion = records?.version;
    if (!artifactVersion) throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "Pinned Artifact version is missing.", 404);
    const authorizationRevision = revision([
      context.authorizationRevision,
      artifact.resourceVersion,
      reference.referenceId,
      reference.resourceVersion,
      reference.revokedAt ?? "",
      reference.pinnedVersion
    ]);
    return Object.freeze({ artifact, version: artifactVersion, reference, authorizationRevision });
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

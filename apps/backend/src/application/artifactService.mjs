import { canManageArtifact } from "../domain/sessionAuthorization.mjs";
import { PROJECT_BACKUP_FORMAT } from "./artifactBackupManifest.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import { isDatabaseArtifactContent } from "./artifactContentDescriptor.mjs";
import { assertDeliveryGrants } from "./childArtifactSelection.mjs";
import { ChildArtifactCleanup } from "./childArtifactCleanup.mjs";
import { messageImageBytes } from "./messageImageBytes.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, link, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import mimeTypes from "mime-types";
import { resolvePlatformAdminSession } from "../utils/platformAdminSession.mjs";
import { hasArtifactAccess, checkedArtifactHash, verifyArtifactBytes, ArtifactReferenceAuthorizer, SessionAuthorizationResolver, artifactError as pinnedReadError } from "./artifactAuthorization.mjs";
import { buildArtifactContextIndex } from "./artifactContextIndex.mjs";
import { ArtifactReadCoordinator, ARTIFACT_READ_DEFAULT_LIMITS } from "./artifactReadCoordinator.mjs";
import { assertArtifactExportOutsideProjects, materializeArtifactBytes, publishArtifactRepositoryFile } from "./artifactMaterialization.mjs";
import { authorizeArtifactPromotion } from "./artifactPromotionAuthorization.mjs";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { integrationTrackingTargets } from "./worktreeIntegrationGraph.mjs";
import {
  artifactStorageDirectorySnapshots, ensureArtifactStorageParent, resolveArtifactVersionStorageKey,
  restoreArtifactStorageDirectories, safeArtifactStoragePath
} from "./artifactStorageLayout.mjs";

export const ARTIFACT_VISIBILITIES = Object.freeze([
  "project_private", "session_private", "repository_tracked"
]);
export const ARTIFACT_RELATIONS = Object.freeze([
  "implementation_spec", "security_requirement", "test_plan", "research_evidence",
  "handoff", "acceptance_evidence"
]);
const VISIBILITIES = new Set(ARTIFACT_VISIBILITIES);
const RELATIONS = new Set(ARTIFACT_RELATIONS);
const VERSION_POLICIES = new Set(["fixed", "latest_approved"]);
const ARTIFACT_SCOPES = new Set(["project", "session"]);
const MAX_READ_BYTES = ARTIFACT_READ_DEFAULT_LIMITS.maxPageBytes;
const ARTIFACT_SEARCH_INDEX_STATE_KEY = "artifact-search-index:v1";
const ARTIFACT_USAGE_RECONCILIATION_STATE_KEY = "artifact-turn-read-usage:v1";
const ARTIFACT_ORPHAN_AUDIT_STATE_KEY = "artifact-orphan-audit:v1";
const ARTIFACT_ORPHAN_AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export class ArtifactService {
  constructor(options = {}) {
    this.store = options.store;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? randomUUID;
    this.contentRoot = options.contentRoot ?? null;
    this.namingOperations = new Map();
    this.childCleanup = new ChildArtifactCleanup(this.store, () => this.contentRoot, (id, child) => this.relocateRetiredArtifact(id, child));
    this.sessionAuthorizationResolver = options.sessionAuthorizationResolver
      ?? new SessionAuthorizationResolver({ store: this.store });
    this.referenceAuthorizer = options.referenceAuthorizer
      ?? new ArtifactReferenceAuthorizer({ store: this.store });
    this.readCoordinator = options.readCoordinator
      ?? new ArtifactReadCoordinator({ store: this.store, clock: this.clock });
    if (!this.store) throw new TypeError("ArtifactService requires a store.");
  }

  async initialize({ performMaintenance = true } = {}) {
    this.contentRoot ??= this.store.layout?.artifactsDirectory
      ?? join(this.store.settings().dataRoot, "artifacts");
    await mkdir(join(this.contentRoot, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.contentRoot, "tmp"), { recursive: true, mode: 0o700 });
    if (!performMaintenance) return [];
    return this.runStartupMaintenance();
  }

  async runStartupMaintenance() {
    const recovered = await this.recoverContentOperations();
    this.childCleanup.start();
    // Layout migration is explicit and bounded; never move production content
    // during startup or as a side effect of reading a version.
    const lastOrphanAudit = this.store.getRuntimeState?.(ARTIFACT_ORPHAN_AUDIT_STATE_KEY);
    const orphanAuditDue = !lastOrphanAudit?.completedAt
      || Date.now() - Date.parse(lastOrphanAudit.completedAt) >= ARTIFACT_ORPHAN_AUDIT_INTERVAL_MS;
    const orphaned = orphanAuditDue ? await this.auditOrphanedContent({ includeHierarchy: false }) : [];
    if (orphanAuditDue) {
      this.store.setRuntimeState?.(ARTIFACT_ORPHAN_AUDIT_STATE_KEY, { completedAt: this.clock() });
    }
    if (!this.store.getRuntimeState?.(ARTIFACT_SEARCH_INDEX_STATE_KEY)?.completedAt) {
      this.searchIndexRebuildPromise = new Promise((resolve) => {
        setTimeout(resolve, 0);
      }).then(async () => {
        const result = await this.rebuildSearchIndex();
        this.store.setRuntimeState?.(ARTIFACT_SEARCH_INDEX_STATE_KEY, { completedAt: this.clock() });
        return result;
      }).catch((error) => {
        this.searchIndexRebuildError = error;
        return { indexedArtifacts: 0, errorCode: error?.code ?? "ARTIFACT_INDEX_REBUILD_FAILED" };
      });
    } else {
      this.searchIndexRebuildPromise = Promise.resolve({ indexedArtifacts: 0, skipped: "already_current" });
    }
    if (!this.store.getRuntimeState?.(ARTIFACT_USAGE_RECONCILIATION_STATE_KEY)?.completedAt) {
      this.store.reconcileArtifactTurnReadUsage?.(this.clock());
      this.store.setRuntimeState?.(ARTIFACT_USAGE_RECONCILIATION_STATE_KEY, { completedAt: this.clock() });
    }
    return [...recovered, ...orphaned];
  }

  async rebuildSearchIndex() {
    let indexedArtifacts = 0;
    for (const artifact of this.store.listArtifacts({ includeRevoked: true })) {
      this.#indexArtifact(artifact);
      indexedArtifacts += 1;
    }
    return { indexedArtifacts };
  }

  async useDataRoot(layout) {
    if (!layout?.artifactsDirectory) throw new TypeError("ArtifactService requires a data root layout.");
    this.contentRoot = layout.artifactsDirectory;
    await mkdir(join(this.contentRoot, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.contentRoot, "tmp"), { recursive: true, mode: 0o700 });
    const rows = this.store.records.artifact.storedVersionPaths();
    for (const row of rows) await access(this.#safeStoragePath(row.storage_key), constants.R_OK);
    return { verifiedArtifacts: rows.length };
  }

  context(input = {}, { allowCoordinationRead = false, creationTargetId = null } = {}) {
    if (input.kind === "child_delivery") {
      if (typeof input.revalidateUser !== "function") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Delivery authority is required.", 403);
      const operation = input.revalidateUser();
      if (operation?.operationId !== input.childDeliveryOperationId || !isSessionDelivery(operation.actor)) throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Delivery authority changed.", 403);
      return { kind: "child_delivery", actorId: operation.actor.id, sessionId: operation.actor.id,
        projectId: operation.projectId, workerSessionId: operation.parentWorkerSessionId, childWorkerSessionId: operation.workerSessionId,
        artifactIds: operation.snapshot.artifacts.map(item => item.artifactId),
        readOnlyOutputIds: operation.snapshot.artifacts.filter(item => item.referenceOnly && item.disposition === "deliver").map(item => item.artifactId),
        childDeliveryOperationId: operation.operationId, revalidateUser: input.revalidateUser };
    }
    if (input.kind === "parent_task_deletion") return this.#parentDeletionContext(input);
    if (input.kind === "platform_admin") {
      const binding = resolvePlatformAdminSession(this.store, input);
      const projectId = requiredText(input.projectId, "projectId");
      if (!this.store.getProject(projectId)) {
        throw artifactError("ARTIFACT_PROJECT_NOT_FOUND", "Project not found.", 404);
      }
      return {
        kind: "platform_admin",
        actorId: binding.actorSessionId,
        projectId,
        sessionId: binding.actorSessionId,
        workerSessionId: null
      };
    }
    if (input.kind === "local_user") {
      input.revalidateUser?.();
      const projectId = input.projectId == null ? null : requiredText(input.projectId, "projectId");
      // Paired inspector writes retain their authenticated Session boundary.
      // The same lookup validates the Project, including on the commit pass.
      const expected = input.inspectorOwner;
      const targetId = expected ? expected.logicalSessionId : creationTargetId;
      const target = targetId == null ? null
        : this.store.records.artifact.referenceTarget(requiredText(targetId, "logicalSessionId"));
      if (expected && (!target || target.projectId !== projectId
          || target.historicalSessionId !== expected.sessionId || target.routingVersion !== expected.routingVersion))
        throw artifactError("ARTIFACT_SESSION_BINDING_INVALID", "The current Session cannot modify this attachment.", 403);
      if (targetId == null && projectId && !this.store.getProject(projectId)) throw artifactError("ARTIFACT_PROJECT_NOT_FOUND", "Project not found.", 404);
      return { kind: "local_user", actorId: input.actorId ?? "local-user", projectId, sessionId: null, workerSessionId: null, revalidateUser: input.revalidateUser,
        ...(expected && { inspectorOwner: target }),
        ...(creationTargetId != null && { creationTarget: target }),
        childDeliveryOperationId:input.childDeliveryOperationId };
    }
    const resolved = this.sessionAuthorizationResolver.resolve({
      invocationContext: input.invocationContext,
      requireLogicalBinding: input.requireLogicalBinding,
      actorId: input.actorId,
      sessionId: input.sessionId,
      authenticatedLogicalSessionId: input.logicalSessionId,
      providerBindingId: input.providerBindingId, routingVersion: input.routingVersion,
      allowCoordinationRead,
      expectedSessionKind: input.expectedSessionKind
    });
    const actorId = resolved.agentId;
    const sessionId = resolved.productSessionId;
    const projectId = resolved.projectId;
    const workerSessionId = resolved.workerSessionId;
    if (input.projectId && input.projectId !== projectId) {
      throw artifactError("ARTIFACT_PROJECT_FORBIDDEN", "Claimed Project does not match the Session binding.", 403);
    }
    if (input.workerSessionId && input.workerSessionId !== workerSessionId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Claimed Worker does not match the Session binding.", 403);
    }
    return {
      kind: resolved.sessionKind, actorId, projectId, sessionId, productSessionId: sessionId, workerSessionId,
      logicalSessionId: resolved.logicalSessionId,
      providerBindingId: resolved.providerBindingId,
      delegatedOwner: resolved.delegatedOwner, permissionRevision: resolved.permissionRevision,
      ownershipRevision: resolved.ownershipRevision,
      routingVersion: resolved.routingVersion, archived: resolved.archived,
      authorizationRevision: resolved.authorizationRevision
    };
  }

  list(contextInput, options = {}) {
    const context = this.context(contextInput);
    const listOptions = {
      includeRevoked: options.includeRevoked === true,
      limit: options.limit ?? null,
      offset: options.offset ?? 0
    };
    const artifacts = options.currentProjectOnly === true
      ? this.store.listArtifactsByProject(context.projectId, listOptions)
      : this.store.listArtifacts(listOptions);
    const visible = artifacts.filter(artifact => artifact.status === "revoked"
      ? options.includeRevoked === true && this.#canManageArtifact(context, artifact)
      : this.#canRead(context, artifact));
    if (context.kind !== "local_user" || !options.currentProjectOnly || !visible.length || visible.length > 201)
      return visible.map(artifact => this.#presentForContext(context, artifact));
    const ids = visible.map(row => row.artifactId);
    const versions = groupByArtifactId(this.store.listArtifactVersionsByArtifactIds(ids));
    const references = groupByArtifactId(this.store.listArtifactReferencesByArtifactIds(ids, { includeRevoked: true }));
    const audit = groupByArtifactId(this.store.listArtifactAuditByArtifactIds(ids));
    return visible.map(artifact => this.#presentForContext(context, artifact, {
      ...artifact, versions: versions.get(artifact.artifactId) ?? [],
      references: (references.get(artifact.artifactId) ?? []).filter(ref => ref.projectId === context.projectId),
      audit: (audit.get(artifact.artifactId) ?? []).filter(event => event.projectId === context.projectId)
    }));
  }

  listForWorkerSession(contextInput, workerSessionIdValue, options = {}) {
    const context = this.context(contextInput);
    const workerSessionId = requiredText(workerSessionIdValue, "workerSessionId");
    if (context.kind === "parent_task_deletion" && context.workerSessionId !== workerSessionId)
      throw artifactError("TASK_DELETE_FORBIDDEN", "删除作业与目标任务会话不匹配。", 403);
    if (context.kind === "worker" && context.workerSessionId !== workerSessionId)
      throw artifactError("ARTIFACT_SESSION_FORBIDDEN", "Another Session's grants are private.", 403);
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task) throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Worker Session not found.", 404);
    if (task.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Task belongs to another Project.", 403);
    }
    if (!task.legacy_session_id) return [];
    const artifacts = this.store.listArtifactsReferencedByWorkerSession(workerSessionId, {
      includeRevokedReferences: options.includeRevokedReferences === true,
      limit: options.limit ?? null, offset: options.offset ?? 0
    });
    return this.#sessionPage(context, { historicalSessionId: task.legacy_session_id, logicalSessionId: workerSessionId,
      projectId: task.project_id, archived: task.archived }, artifacts, options);
  }

  listForSession(contextInput, sessionId, workerSessionId, { limit = 21, offset = 0, logicalSessionId = null } = {}) {
    const context = this.context(contextInput);
    if (!sessionId) return [];
    const artifacts = this.store.resourceArtifactPage({ projectId: context.projectId, sourceSessionId: sessionId,
      sourceOwner: logicalSessionId, workerSessionId, limit, offset });
    return this.#sessionPage(context, { historicalSessionId: sessionId, logicalSessionId: logicalSessionId ?? sessionId,
      projectId: context.projectId, workerSessionId }, artifacts);
  }

  // The HTTP caller has already resolved and authorized this owner. Use its
  // stable timeline projection key, without one legacy-ID lookup per Artifact.
  listForOwnedSession(contextInput, owner, { limit = 101, offset = 0 } = {}) {
    const context = this.context(contextInput);
    if (owner.projectId !== context.projectId || owner.deletedAt)
      throw artifactError('ARTIFACT_SESSION_FORBIDDEN', 'Session is outside this Project.', 403);
    const sessionId = owner.historicalSessionId;
    if (!sessionId) return [];
    const artifacts = this.store.listArtifactsReferencedBySession(sessionId, { limit, offset, projectId: owner.projectId, logicalSessionId: owner.logicalSessionId });
    return this.#sessionPage(context, owner, artifacts);
  }

  // Source-inclusive inspector pages and grant-only collections both use three
  // bounded detail reads, independent of the number of rows on this page.
  #sessionPage(context, owner, artifacts, { includeRevokedReferences = false } = {}) {
    const sessionId = owner.historicalSessionId;
    const ids = artifacts.map(row => row.artifactId);
    const versions = groupByArtifactId(this.store.listArtifactVersionsByArtifactIds(ids));
    const references = groupByArtifactId(this.store.listArtifactReferencesByArtifactIds(ids, { sessionId, includeRevoked: includeRevokedReferences === true }));
    const audit = groupByArtifactId(this.store.listArtifactAuditByArtifactIds(ids));
    return artifacts.flatMap(artifact => {
      const refs = (references.get(artifact.artifactId) ?? []).filter(ref => ref.projectId === owner.projectId);
      const owns = (artifact.scope === "project" || artifact.boundSessionId === sessionId)
        && this.#canRead(context, artifact);
      if (!owns && !refs.some(ref => !ref.revokedAt && ref.sessionId === sessionId
          && (["local_user", "platform_admin"].includes(context.kind) || context.sessionId === sessionId))) return [];
      const manageable = owns && this.#canManageArtifact(context, artifact);
      const privatePublish = manageable && artifact.status === 'active'
        && artifact.scope === 'session' && artifact.visibility === 'session_private'
        && !owner.archived && artifact.boundSessionId === sessionId && refs.some(ref => !ref.revokedAt && ref.sessionId === sessionId && ref.versionPolicy === 'fixed');
      const visibleVersions = (versions.get(artifact.artifactId) ?? []).filter(v =>
        owns || refs.some(r => !r.revokedAt && r.sessionId === sessionId && r.pinnedVersion === v.version));
      // The catalog preview describes the latest version. A grant-only viewer
      // must see metadata for a pinned version, even after another publication.
      const preview = visibleVersions[0];
      if (!owns && !preview) return [];
      return { ...artifact, logicalSessionId: owner.logicalSessionId,
        ...(!owns && { currentVersion: preview.version,
          approvedVersion: visibleVersions.find(v => v.approvalStatus === "approved")?.version ?? null,
          previewMime: preview.mimeType, previewByteLength: preview.byteLength,
          previewState: preview.approvalStatus, previewKept: null }),
        versions: visibleVersions,
        references: refs.map(ref => ({ ...ref, logicalSessionId: owner.logicalSessionId })),
        audit: owns ? audit.get(artifact.artifactId) ?? [] : [],
        access: { read: true, write: manageable, delete: manageable, manageReferences: manageable },
        availableActions: ['read', ...(privatePublish ? ['publish_and_repin'] : []),
          ...(manageable && artifact.scope === 'project' && artifact.status === 'active' ? ['publish'] : [])] };
    });
  }

  prepareReadDatabase(contextInput, artifactId, options = {}) {
    const context = this.#pinnedReadContext(contextInput);
    if (options.version == null) throw artifactError("ARTIFACT_INVALID_INPUT", "version is required.", 400);
    const requestedVersion = boundedInteger(options.version, 1, Number.MAX_SAFE_INTEGER, null, "version");
    if (options.referenceId != null && (typeof options.referenceId !== "string" || !options.referenceId.trim()
        || options.referenceId !== options.referenceId.trim())) throw artifactError("ARTIFACT_INVALID_INPUT", "Invalid referenceId.", 400);
    checkedArtifactHash(options.contentHash);
    let referenceId = optionalText(options.referenceId);
    if (!referenceId) {
      const artifact = this.store.getArtifact(artifactId);
      if (!artifact || artifact.status === "revoked" || artifact.projectId !== context.projectId)
        throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact is unavailable.", 404);
      if (this.#canRead(context, artifact)) {
        const version = this.store.getArtifactVersion(artifactId, requestedVersion);
        if (!version) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested Artifact version does not exist.", 409);
        referenceId = this.#ensureProjectScopeReadReference(context, artifact, version).referenceId;
      } else {
        referenceId = this.#matchingReferences(context, artifact)
          .find(ref => ref.pinnedVersion === requestedVersion)?.referenceId;
      }
    }
    const authorized = this.referenceAuthorizer.authorize(context, {
      artifactId, version: requestedVersion, contentHash: options.contentHash,
      referenceId
    });
    const offset = boundedInteger(options.offset, 0, Number.MAX_SAFE_INTEGER, 0, "offset");
    const limit = boundedInteger(options.limit, 1, MAX_READ_BYTES, ARTIFACT_READ_DEFAULT_LIMITS.defaultPageBytes, "limit");
    const format = options.format ?? (isTextMime(authorized.version.mimeType) ? "text" : "base64");
    if (!["text", "base64"].includes(format)) throw artifactError("ARTIFACT_INVALID_INPUT", "format must be text or base64.", 400);
    if (format === "text" && !isTextMime(authorized.version.mimeType)) {
      throw artifactError("ARTIFACT_TEXT_ENCODING_INVALID", "Text format is unavailable for this MIME type.", 415);
    }
    const turnExecutionId = requiredText(options.turnExecutionId ?? contextInput.turnExecutionId, "turnExecutionId");
    const anticipatedBytes = authorized.version.storageKey ? limit : 0;
    const input = { logicalSessionId: context.logicalSessionId, providerBindingId: context.providerBindingId,
      turnExecutionId, artifactId, version: requestedVersion, contentHash: authorized.contentHash,
      offset, limit, format, referenceId, authorizationRevision: authorized.authorizationRevision, anticipatedBytes };
    if (format === "text" && contextInput.coordinationRead === true && options.continuationReceiptId != null) {
      // A supplied cursor must prove its own boundary, even when this Turn
      // independently reached the same offset under a different grant.
      const prior = this.store.getArtifactReadReceipt(options.continuationReceiptId);
      if (!prior || prior.logicalSessionId !== input.logicalSessionId || prior.providerBindingId !== input.providerBindingId
        || prior.artifactId !== artifactId || prior.version !== requestedVersion || prior.referenceId !== referenceId
        || prior.format !== format || prior.byteOffset + prior.byteLength !== offset) {
        throw artifactError("ARTIFACT_RANGE_INVALID", "Document cursor does not match the authorized text page.", 416);
      }
    } else if (format === "text" && !this.store.hasArtifactTextReadBoundary(input)) {
      throw artifactError("ARTIFACT_RANGE_INVALID", "Text offset must continue an authorized page from this exact Turn and Reference.", 416);
    }
    return { context: { ...context, revalidateUser: undefined }, authorized, input,
      userRead: context.kind === "local_user" && options.userRead === true };
  }

  async get(contextInput, artifactId, options = {}) {
    const { context, authorized, input, userRead } = this.prepareReadDatabase(contextInput, artifactId, options);
    const { version: requestedVersion, referenceId, offset, limit, format } = input;
    const reauthorize = async () => {
      const currentContext = this.#pinnedReadContext(contextInput);
      const current = this.referenceAuthorizer.authorize(currentContext, {
        artifactId, version: requestedVersion, referenceId, contentHash: options.contentHash
      });
      if (current.authorizationRevision !== authorized.authorizationRevision
        || currentContext.providerBindingId !== context.providerBindingId) {
        throw pinnedReadError("ARTIFACT_READ_CONCURRENT_UPDATE", "Artifact authorization changed during the page read.", 409);
      }
      return current;
    };
    // Human catalog reading has its own bounded window; never enlarges Agent
    // Turn budgets or allows a tool caller to opt out of those limits.
    const coordinator = userRead
      ? (this.userReadCoordinator ??= new ArtifactReadCoordinator({ store: this.store,
        limits: { maxUniqueBytesPerTurn: 2 * 1024 * 1024, maxUniquePagesPerTurn: 32 } })) : this.readCoordinator;
    const page = await coordinator.read({
      ...input,
      signal: options.signal ?? contextInput.signal,
      reauthorize,
      load: () => this.#readPinnedPage(authorized.version, { offset, limit, format, contentHash: authorized.contentHash }),
      recordUsage: (_receipt, loadedPage) => this.#recordUsage(
        context, authorized.artifact, authorized.version, "get", offset, loadedPage.byteLength
      )
    });
    const pendingUpdate = page.authorization.reference.pendingVersion == null ? null : {
      version: page.authorization.reference.pendingVersion
    };
    return Object.freeze({
      artifactId,
      version: requestedVersion, referenceId, contentHash: page.contentHash,
      mimeType: authorized.version.mimeType,
      totalBytes: page.totalBytes ?? 0,
      encoding: page.encoding,
      content: page.content,
      range: Object.freeze({ offset, byteLength: page.byteLength, nextOffset: page.nextOffset }),
      complete: page.nextOffset == null,
      pendingUpdate,
      readReceiptId: page.readReceiptId,
      deduplicated: page.deduplicated,
      turnBudget: page.turnBudget
    });
  }

  // Host-mediated document reading shares the ordinary immutable-page reader,
  // authorization, receipts and Turn budget. It never uses the evidence reader
  // (which intentionally has different limits) or impersonates the main Session.
  documentLocatorDatabase(contextInput, target, { cursor = null } = {}) {
    const input = { ...contextInput, coordinationRead: true };
    const context = this.context(input, { allowCoordinationRead: true });
    const raw = requiredText(target, "targetId");
    const [identity, query = ""] = raw.split("?");
    const params = new URLSearchParams(query);
    const refId = identity.startsWith("artifact_reference:") ? identity : params.get("referenceId");
    if (raw.split("?").length > 2 || [...params.keys()].some(key =>
        !["version", "hash", "referenceId"].includes(key) || params.getAll(key).length !== 1)
        || (params.has("referenceId") && (!refId || params.get("referenceId") !== refId))
        || (params.has("hash") && !params.has("version"))) {
      throw artifactError("ARTIFACT_INVALID_INPUT", "Invalid document locator.", 400);
    }
    let reference = refId ? this.store.getArtifactReference(refId) : null;
    if (refId && (!reference || reference.revokedAt)) {
      throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact Reference is missing or revoked; search for an active Artifact locator.", 404);
    }
    const artifactId = identity.startsWith("artifact_reference:") ? reference.artifactId
      : (identity.startsWith("artifact:") ? identity : `artifact:${identity}`);
    if (!reference && params.has("version")) {
      const target = this.store.getArtifact(artifactId);
      if (target && !this.#canRead(context, target))
        reference = this.#matchingReferences(context, target).find(ref => ref.pinnedVersion === Number(params.get("version")));
    }
    const authorized = reference && this.referenceAuthorizer.authorize(context,
      { artifactId, referenceId: reference.referenceId, version: reference.pinnedVersion, contentHash: params.get("hash") });
    const artifact = authorized?.artifact ?? this.#readableArtifact(context, artifactId);
    let pin;
    if (cursor) {
      try { pin = JSON.parse(cursor); } catch { /* validated below */ }
      if (!pin || pin.artifactId !== artifactId || !Number.isSafeInteger(pin.offset) || pin.offset <= 0
        || !Number.isSafeInteger(pin.version) || pin.version < 1
        || typeof pin.continuationReceiptId !== "string" || !pin.continuationReceiptId
        || Object.keys(pin).some(key => !["artifactId", "version", "referenceId", "contentHash", "offset", "continuationReceiptId"].includes(key))
        || pin.referenceId !== (reference?.referenceId ?? null)) {
        throw artifactError("ARTIFACT_RANGE_INVALID", "Use the document's returned nextCursor with the same targetId.", 400);
      }
    } else {
      const requestedVersion = params.has("version") ? Number(params.get("version")) : reference?.pinnedVersion;
      const selected = authorized?.version ?? this.#selectedVersion(context, artifact, requestedVersion);
      if (!selected) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested Artifact version does not exist.", 409);
      pin = { artifactId, version: selected.version,
        referenceId: reference?.referenceId ?? null, offset: 0 };
    }
    // A caller cannot change an explicitly supplied link/Reference pin by
    // forging a continuation. Page authorization still revalidates every read.
    if (params.has("version") && Number(params.get("version")) !== pin.version
      || reference && (reference.pinnedVersion !== pin.version)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Document continuation does not match its immutable locator.", 409);
    }
    pin.contentHash = checkedArtifactHash(params.get("hash"), pin.contentHash, authorized?.contentHash);
    return { artifact, pin };
  }

  async readDocument(contextInput, target, { cursor = null, signal } = {}) {
    const input = { ...contextInput, coordinationRead: true, signal };
    const locator = this.documentLocatorDatabase(input, target, { cursor });
    return readArtifactDocumentPages(locator, options => this.get(input, locator.artifact.artifactId, options), signal);
  }

  evidenceDatabase(contextInput, artifactId, options = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    const pins = this.#matchingReferences(context, artifact);
    const reference = options.referenceId != null
      ? pins.find(ref => ref.referenceId === options.referenceId)
      : pins.find(ref => ref.relation === "implementation_spec" && ref.versionPolicy === "fixed"
        && (options.version == null || ref.pinnedVersion === options.version));
    if (options.referenceId != null || !this.#canRead(context, artifact)) {
      if (!reference || reference.versionPolicy !== "fixed")
        throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Evidence grant is unavailable.", 404);
      const { version } = this.referenceAuthorizer.authorize(context, {
        artifactId, version: options.version ?? reference.pinnedVersion, referenceId: reference.referenceId,
        contentHash: options.contentHash
      });
      if (!version.storageKey) throw artifactError("ARTIFACT_PINNED_READ_UNAVAILABLE", "Pinned evidence is unavailable.", 404);
      return { context: { ...context, revalidateUser: undefined }, artifact, version, reference };
    }
    const version = this.#selectedVersion(context, artifact, options.version ?? reference?.pinnedVersion, { pins });
    if (!version?.storageKey) throw artifactError("ARTIFACT_PINNED_READ_UNAVAILABLE", "Pinned Artifact content is unavailable.", 404);
    return { context: { ...context, revalidateUser: undefined }, artifact, version, reference };
  }

  recordReadDatabase(plan, byteLength) {
    return this.#recordUsage(plan.context, plan.authorized?.artifact ?? plan.artifact,
      plan.authorized?.version ?? plan.version, "get", plan.input?.offset ?? 0, byteLength);
  }

  async readPinnedEvidence(contextInput, artifactId, options = {}) {
    const plan = this.evidenceDatabase(contextInput, artifactId, options);
    const buffer = await readFile(this.#safeStoragePath(plan.version.storageKey));
    const contentHash = verifyArtifactBytes(buffer, plan.version.contentHash, options.contentHash);
    const current = this.evidenceDatabase(contextInput, artifactId, {
      version: plan.version.version, referenceId: plan.reference?.referenceId, contentHash
    });
    const readReceiptId = this.recordReadDatabase(current, buffer.byteLength);
    if (!readReceiptId) throw artifactError("ARTIFACT_READ_RECEIPT_UNAVAILABLE", "Pinned Artifact reads require a Session-scoped read receipt.", 409);
    return {
      artifactId, version: current.version.version, contentHash, approvalStatus: current.version.approvalStatus,
      relation: current.reference?.relation ?? null, versionPolicy: current.reference?.versionPolicy ?? null, complete: true,
      content: buffer.toString("utf8"), readReceiptId, byteLength: buffer.byteLength
    };
  }

  async search(contextInput, queryValue, options = {}) {
    const context = this.context(contextInput);
    const query = requiredText(queryValue, "query");
    const limit = boundedInteger(options.limit, 1, 50, 20, "limit");
    const results = [];
    const requestedKinds = normalizedStringList(options.kinds);
    const requestedTags = normalizedStringList(options.tags);
    const categoryPrefix = normalizeCategoryPath(options.categoryPrefix ?? "");
    const requestedScope = optionalText(options.scope);
    if (requestedScope && !ARTIFACT_SCOPES.has(requestedScope)) {
      throw artifactError("ARTIFACT_SCOPE_INVALID", `Unsupported Artifact scope: ${requestedScope}`, 400);
    }
    const matches = await this.store.searchArtifactDocumentsAsync(null, query, Math.max(limit * 4, 50));
    for (const match of matches) {
      const artifact = this.store.getArtifact(match.artifactId);
      if (!artifact) continue;
      if (!this.#canRead(context, artifact)) continue;
      if (requestedScope && artifact.scope !== requestedScope) continue;
      if (requestedKinds.length > 0 && !requestedKinds.includes(artifact.kind)) continue;
      if (categoryPrefix && artifact.categoryPath !== categoryPrefix
        && !artifact.categoryPath.startsWith(`${categoryPrefix}/`)) continue;
      if (requestedTags.length > 0 && !requestedTags.every((tag) => artifact.tags.includes(tag))) continue;
      const presented = this.#presentForContext(context, artifact);
      const pins = this.#matchingReferences(context, artifact, presented.references);
      const version = this.#selectedVersion(context, artifact, null, { versions: presented.versions, pins });
      if (version) {
        results.push({
          artifact: presented,
          version,
          referenceId: pins.find(pin => pin.pinnedVersion === version.version)?.referenceId ?? null,
          relevance: match.score,
          excerpt: null
        });
        this.#recordUsage(context, artifact, version, "search", 0, 0);
      }
      if (results.length >= limit) break;
    }
    return { query: queryValue, count: results.length, results };
  }

  searchDatabase(contextInput, queryValue, options = {}) {
    const context = this.context(contextInput);
    const query = requiredText(queryValue, "query");
    const limit = boundedInteger(options.limit, 1, 50, 20, "limit");
    const results = [];
    const requestedKinds = normalizedStringList(options.kinds);
    const requestedTags = normalizedStringList(options.tags);
    const categoryPrefix = normalizeCategoryPath(options.categoryPrefix ?? "");
    const requestedScope = optionalText(options.scope);
    if (requestedScope && !ARTIFACT_SCOPES.has(requestedScope)) {
      throw artifactError("ARTIFACT_SCOPE_INVALID", `Unsupported Artifact scope: ${requestedScope}`, 400);
    }
    const matches = this.store.searchArtifactDocuments(null, query, Math.max(limit * 4, 50));
    for (const match of matches) {
      const artifact = this.store.getArtifact(match.artifactId);
      if (!artifact) continue;
      if (!this.#canRead(context, artifact)) continue;
      if (requestedScope && artifact.scope !== requestedScope) continue;
      if (requestedKinds.length > 0 && !requestedKinds.includes(artifact.kind)) continue;
      if (categoryPrefix && artifact.categoryPath !== categoryPrefix
        && !artifact.categoryPath.startsWith(`${categoryPrefix}/`)) continue;
      if (requestedTags.length > 0 && !requestedTags.every((tag) => artifact.tags.includes(tag))) continue;
      const presented = this.#presentForContext(context, artifact);
      const pins = this.#matchingReferences(context, artifact, presented.references);
      const version = this.#selectedVersion(context, artifact, null, { versions: presented.versions, pins });
      if (version) {
        results.push({
          artifact: presented,
          version,
          referenceId: pins.find(pin => pin.pinnedVersion === version.version)?.referenceId ?? null,
          relevance: match.score,
          excerpt: null
        });
      }
      if (results.length >= limit) break;
    }
    return { query: queryValue, count: results.length, results, recordUsage: Boolean(context.sessionId && results.length) };
  }

  recordSearchUsageDatabase(contextInput, matches) {
    const context = this.context(contextInput);
    if (!Array.isArray(matches) || matches.length > 50) throw artifactError("ARTIFACT_INVALID_INPUT", "Invalid search results.", 400);
    for (const match of matches) {
      const artifact = this.#readableArtifact(context, match.artifactId);
      const version = this.#selectedVersion(context, artifact, null);
      if (version?.version === match.version) this.#recordUsage(context, artifact, version, "search", 0, 0);
    }
  }

  async create(contextInput, input = {}) {
    // Queue identity is not authority. Resolve the authenticated binding once
    // inside createDatabaseSteps, after any earlier request has finished.
    const key = input.idempotencyKey ?? input.artifactId;
    if (!key) return this.#create(contextInput, input);
    this.createFlights ??= new Map();
    const scope = JSON.stringify([contextInput.logicalSessionId ?? contextInput.sessionId ?? contextInput.actorId, key]);
    const previous = this.createFlights.get(scope) ?? Promise.resolve();
    const flight = previous.catch(() => {}).then(() => this.#create(contextInput, input));
    this.createFlights.set(scope, flight);
    try { return await flight; } finally { if (this.createFlights.get(scope) === flight) this.createFlights.delete(scope); }
  }

  async #create(context, input) {
    const result = await this.#runDatabaseSteps(this.createDatabaseSteps(context, input));
    if (result.idempotentReplay && input.content != null) {
      await verifyCreationReplay(result, sha256(contentBuffer(input.content)), key => this.#safeStoragePath(key));
    }
    return result;
  }

  // The local user is still the creator. The Session is only the audience.
  // Resolve it once per phase, retaining the route stamp across file I/O.
  #creationTarget(context, input) {
    if (context.kind !== "local_user" || input.logicalSessionId == null) return null;
    if (!context.projectId || input.boundSessionId != null || input.artifactId != null
        || input.referenceId != null || input.scope != null && input.scope !== "session"
        || input.visibility !== "session_private"
        || input.required != null && typeof input.required !== "boolean") {
      throw artifactError("ARTIFACT_SCOPE_INVALID", "Invalid Session attachment target.", 400);
    }
    const logicalSessionId = requiredText(input.logicalSessionId, "logicalSessionId");
    const target = context.creationTarget;
    if (logicalSessionId !== input.logicalSessionId || target?.logicalSessionId !== logicalSessionId || !target.historicalSessionId || target.projectId !== context.projectId
        || (input.expectedRoutingVersion != null && target.routingVersion !== input.expectedRoutingVersion)) {
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Session is unavailable.", 403);
    }
    return target;
  }

  *createDatabaseSteps(contextInput, input = {}) {
    const context = this.context(contextInput, { creationTargetId: input.logicalSessionId });
    const target = this.#creationTarget(context, input);
    if (context.kind === "assistantChat") {
      if ((input.scope && input.scope !== "session")
        || (input.visibility && input.visibility !== "session_private")
        || (input.boundSessionId && input.boundSessionId !== context.sessionId)) {
        throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Chat Sessions may create only their own Session Artifacts.", 403);
      }
      input = { ...input, scope: "session", visibility: "session_private", boundSessionId: context.sessionId };
    }
    if (context.kind === "worker" && (input.logicalSessionId != null || input.workerSessionId != null || input.boundSessionId != null))
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Workers cannot select another owner.", 403);
    const requestedScope = input.scope
      ?? (input.visibility ? artifactScope(input.visibility) : (context.kind === "worker" ? "session" : "project"));
    if (context.kind === "worker" && requestedScope !== "project") return yield* this.createWorkerDatabaseSteps(context, input);
    // #assertCanManageArtifact also checks the worker binding.
    if (!["worker", "assistantChat"].includes(context.kind)) this.#assertManager(context);
    const visibility = enumValue(
      input.visibility ?? (requestedScope === "project" ? "project_private" : "session_private"),
      VISIBILITIES,
      "ARTIFACT_VISIBILITY_INVALID"
    );
    const scope = artifactScope(visibility, input.scope);
    if (context.kind === "worker" && scope !== "project") {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Worker may create only Project-public or their own private Artifacts.", 403);
    }
    const binding = target ? { boundSessionId: target.historicalSessionId }
      : this.#validateBinding(context.projectId, visibility, input);
    if (!context.projectId && visibility !== "session_private") throw artifactError("ARTIFACT_SCOPE_INVALID", "Project ownership is required for non-Session resources.", 400);
    this.#assertCanManageArtifact(context, { projectId: context.projectId, scope, ...binding });
    if (scope === "project" && binding.boundSessionId) {
      throw artifactError("ARTIFACT_SCOPE_INVALID", "Project-scoped Artifacts cannot be privately bound to a Session.", 400);
    }
    const taxonomy = normalizeArtifactTaxonomy(input);
    const workerIdempotencyKey = ["worker", "assistantChat"].includes(context.kind) ? requiredText(input.idempotencyKey, "idempotencyKey") : null;
    // Reuse the Artifact and Reference identities as the local creation
    // receipt. A retry must never pick another grant for a revoked original.
    const localKey = context.kind === "local_user" && !input.artifactId && input.idempotencyKey != null
      ? requiredText(input.idempotencyKey, "idempotencyKey") : null;
    if (localKey && (localKey.length > 200 || localKey !== input.idempotencyKey))
      throw artifactError("ARTIFACT_IDEMPOTENCY_KEY_INVALID", "Invalid request key.", 400);
    const digest = localKey && sha256(Buffer.from(JSON.stringify([context.actorId, localKey])));
    const grant = target ? {
      referenceId: `artifact_reference:local:${digest ?? this.idFactory()}`, sessionId: target.historicalSessionId,
      relation: enumValue(input.relation ?? "implementation_spec", RELATIONS, "ARTIFACT_RELATION_INVALID"),
      versionPolicy: enumValue(input.versionPolicy ?? "fixed", VERSION_POLICIES, "ARTIFACT_VERSION_POLICY_INVALID"),
      required: input.required === true, pinnedVersion: 1
    } : null;
    const artifactId = input.artifactId
      ? canonicalId(input.artifactId, "artifact")
      : digest ? `artifact:local:${digest}` : workerIdempotencyKey
        ? `artifact:worker-work:${sha256(Buffer.from(`${context.sessionId}\0${workerIdempotencyKey}`))}`
        : `artifact:${this.idFactory()}`;
    const existingArtifact = this.store.getArtifact(artifactId);
    if (existingArtifact) {
      const existingVersion = this.store.getArtifactVersion(existingArtifact.artifactId, 1);
      if (existingArtifact.projectId !== context.projectId || existingArtifact.status !== "active"
        || (existingArtifact.boundSessionId ?? null) !== (binding.boundSessionId ?? null)
        || (workerIdempotencyKey && existingArtifact.sourceSessionId !== context.sessionId)
        || (localKey && (existingArtifact.createdByActorId !== context.actorId || existingArtifact.visibility !== visibility
          || existingVersion?.approvalStatus !== (input.approvalStatus === "draft" ? "draft" : "approved")))
        || (input.content != null && (existingVersion?.mimeType !== (optionalText(input.mimeType) ?? "text/markdown")
          || existingVersion?.byteLength !== contentBuffer(input.content).byteLength))
        || existingArtifact.title !== requiredText(input.title, "title")
        || existingArtifact.summary !== (optionalText(input.summary) ?? "")
        || existingArtifact.scope !== scope
        || existingArtifact.kind !== taxonomy.kind
        || existingArtifact.categoryPath !== taxonomy.categoryPath
        || !sameStringSet(existingArtifact.tags, taxonomy.tags)
        || !sameStringSet(existingArtifact.aliases, taxonomy.aliases)
        || !sameStringSet(existingArtifact.keywords, taxonomy.keywords)
        || !existingVersion) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "idempotencyKey is already associated with different Project Artifact input.", 409);
      }
      return this.#creationResult(existingArtifact, grant?.referenceId ?? null,
        input.content == null ? null : sha256(contentBuffer(input.content)), true, context, target, grant);
    }
    const createdAt = this.clock();
    const actorId = context.kind === "worker" ? context.sessionId : context.actorId;
    if (visibility === "repository_tracked") {
      if (input.confirmedRepositoryTracked !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Repository-tracked Artifact creation requires explicit confirmation.", 409);
      if (input.content != null) throw artifactError("ARTIFACT_REPOSITORY_CONTENT_FORBIDDEN", "Repository-tracked content is not copied into private storage.", 400);
      this.store.runInTransaction(() => {
        const locator = requiredText(input.repositoryLocator, "repositoryLocator");

        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title: requiredText(input.title, "title"),
          summary: optionalText(input.summary) ?? "", visibility, scope, ...taxonomy, ...binding,
          repositoryLocator: locator,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          actorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, byteLength: 0,
          mimeType: "application/vnd.corptie.repository-reference", storageKey: null,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          supersedesVersion: null, approvalStatus: "approved", actorId, createdAt
        });
        this.store.updateArtifact(artifactId, { currentVersion: 1, approvedVersion: 1, updatedAt: createdAt });
        this.#audit(context, artifactId, "artifact.created", { visibility, repositoryLocator: locator }, null, 1);
        this.#defaultCreateReference(context, artifactId, input);
      });
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created);
      return this.present(created);
    }
    const buffer = contentBuffer(input.content);
    const authorityStamp = attachmentAuthorityStamp(context, target);
    const prepared = yield { kind: "content", authorityStamp, args: [artifactId, 1, buffer, input.title, input.mimeType ?? "text/markdown", {
      artifactId, projectId: context.projectId, scope, title: input.title, ...binding
    }] };
    try {
      this.store.runInTransaction(() => {
        const currentContext = this.context(contextInput, { creationTargetId: input.logicalSessionId });
        assertAttachmentAuthority(currentContext, authorityStamp, this.#creationTarget(currentContext, input));
        if (!target) this.#validateBinding(currentContext.projectId, visibility, input);
        this.#assertCanManageArtifact(currentContext,{projectId:currentContext.projectId,scope,...binding});
        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title: requiredText(input.title, "title"),
          summary: optionalText(input.summary) ?? "", visibility, scope, ...taxonomy, ...binding,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          actorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, byteLength: buffer.byteLength,
          mimeType: optionalText(input.mimeType) ?? "text/markdown", storageKey: prepared.storageKey,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          supersedesVersion: null, approvalStatus: input.approvalStatus === "draft" ? "draft" : "approved",
          actorId, createdAt
        });
        this.store.updateArtifact(artifactId, {
          currentVersion: 1, approvedVersion: input.approvalStatus === "draft" ? null : 1, updatedAt: createdAt
        });
        this.#audit(context, artifactId, "artifact.created", { visibility }, null, 1);
        if (grant) {
          this.#insertReference(currentContext, artifactId, grant);
          if (target.workerSessionId && target.parentWorkerSessionId) this.store.records.artifact.markOriginalChildArtifact(artifactId, target.workerSessionId);
        } else {
          this.#defaultCreateReference(currentContext, artifactId, input);
          const source = binding.boundSessionId && this.store.getSession(binding.boundSessionId)?.workerSessionId;
          if (source && this.store.getWorkerSession(source)?.parent_logical_session_id)
            this.store.records.artifact.markOriginalChildArtifact(artifactId, source);
        }
        this.store.records.artifactRetention.documentPins(artifactId, 1, context.projectId, input.mimeType ?? "text/markdown", buffer, input.attachments);
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created);
      return this.#creationResult(created, grant?.referenceId ?? null, sha256(buffer), false, context, target, grant);
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      throw error;
    }
  }

  #defaultCreateReference(context, artifactId, input) {
    if (input.associateWithSource === false || !context.sessionId || !["worker", "projectChat", "assistantChat"].includes(context.kind)) return;
    this.#createReferenceForContext(context, artifactId, {
      sessionId: context.sessionId,
      version: 1, relation: input.relation ?? "implementation_spec", required: false, versionPolicy: "fixed"
    });
  }

  async #createWorkerArtifact(...args) { return this.#runDatabaseSteps(this.createWorkerDatabaseSteps(...args)); }

  *createWorkerDatabaseSteps(context, input) {
    const owner = { scope: "session", boundSessionId: context.sessionId };
    if (context.archived || context.delegatedOwner || context.kind !== "worker" || !context.sessionId
        || !context.projectId || !context.workerSessionId || context.workerSessionId !== context.logicalSessionId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Worker is no longer writable.", 403);
    }
    const closing = this.store.records.artifact.closingDelivery(owner.boundSessionId);
    if (closing) throw artifactError("CHILD_DELIVERY_IN_PROGRESS", "Child delivery is in progress.", 409);
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 200) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_KEY_INVALID", "idempotencyKey must not exceed 200 characters.", 400);
    }
    if (input.visibility != null && input.visibility !== "session_private" || input.scope != null && input.scope !== "session") {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Worker Artifact visibility is fixed to session_private.", 403);
    }
    if (input.boundSessionId != null || input.repositoryLocator != null || input.confirmedRepositoryTracked != null) {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Workers cannot choose Session, Repository, or visibility scope for an Artifact.", 403);
    }

    const title = requiredText(input.title, "title");
    const summary = optionalText(input.summary) ?? "";
    const taxonomy = normalizeArtifactTaxonomy(input);
    const buffer = contentBuffer(input.content);
    const mimeType = optionalText(input.mimeType) ?? "text/markdown";
    const approvalStatus = input.approvalStatus == null
      ? "approved"
      : enumValue(input.approvalStatus, new Set(["draft", "approved"]), "ARTIFACT_APPROVAL_STATUS_INVALID");
    const relation = enumValue(input.relation ?? "acceptance_evidence", RELATIONS, "ARTIFACT_RELATION_INVALID");
    if (input.required != null && typeof input.required !== "boolean") {
      throw artifactError("ARTIFACT_INVALID_INPUT", "required must be a boolean.", 400);
    }
    const required = input.required === true;
    const versionPolicy = enumValue(input.versionPolicy ?? "fixed", VERSION_POLICIES, "ARTIFACT_VERSION_POLICY_INVALID");
    const contentHash = sha256(buffer);
    const requestFingerprint = sha256(Buffer.from(JSON.stringify({
      title, summary, taxonomy, contentHash, mimeType, approvalStatus, relation, required, versionPolicy,
      ...(input.attachments?.length ? { attachments: input.attachments } : {})
    }), "utf8"));

    const receipt = () => this.store.getArtifactWorkerCreateOperation(context.sessionId, idempotencyKey);
    const existing = receipt();
    if (existing) return this.#workerCreateReplay(context, existing, requestFingerprint, contentHash);

    const artifactId = `artifact:${this.idFactory()}`;
    const referenceId = `artifact_reference:${this.idFactory()}`;
    const createdAt = this.clock();
    const workerActorId = context.sessionId;
    const workerAuditContext = { ...context, actorId: workerActorId };
    const authorityStamp = attachmentAuthorityStamp(context);
    const prepared = yield { kind: "content", authorityStamp, args: [artifactId, 1, buffer, title, mimeType, {
      artifactId, projectId: context.projectId, ...owner, title
    }] };
    try {
      this.store.runInTransaction(() => {
        const currentWorker = this.#assertActiveWorkerBinding(context);
        if (this.store.records.artifact.closingDelivery(owner.boundSessionId))
          throw artifactError("CHILD_DELIVERY_IN_PROGRESS", "Child delivery is in progress.", 409);
        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title, summary,
          visibility: "session_private", ...owner, ...taxonomy,
          sourceSessionId: context.sessionId,
          sourceEventId: null, actorId: workerActorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, byteLength: buffer.byteLength,
          mimeType, storageKey: prepared.storageKey, sourceSessionId: context.sessionId,
          sourceEventId: null, supersedesVersion: null, approvalStatus,
          actorId: workerActorId, createdAt
        });
        this.store.updateArtifact(artifactId, {
          currentVersion: 1, approvedVersion: approvalStatus === "approved" ? 1 : null, updatedAt: createdAt
        });
        this.store.createArtifactReference({
          referenceId, artifactId, projectId: context.projectId,
          sessionId: owner.boundSessionId, relation, required,
          versionPolicy, pinnedVersion: 1,
          actorId: workerActorId, authorizedAt: createdAt
        });
        if (currentWorker?.parent_logical_session_id && context.workerSessionId) this.store.records.artifact.markChildArtifact(artifactId, context.workerSessionId);
        this.store.records.artifactRetention.documentPins(artifactId, 1, context.projectId, mimeType, buffer, input.attachments);
        this.#audit(workerAuditContext, artifactId, "artifact.created", {
          visibility: "session_private", source: "worker"
        }, null, 1);
        this.#audit(workerAuditContext, artifactId, "artifact.reference_created", {
          referenceId, workerSessionId: context.workerSessionId, relation, required,
          versionPolicy, pinnedVersion: 1, source: "worker"
        }, null, 1);
        this.#audit(workerAuditContext, artifactId, "artifact.worker_created_and_referenced", {
          referenceId, idempotencyKey, relation, required, versionPolicy,
          pinnedVersion: 1
        }, null, 1);
        this.store.createArtifactWorkerCreateOperation({
          sessionId: context.sessionId, projectId: context.projectId,
          workerSessionId: context.workerSessionId, idempotencyKey, requestFingerprint,
          artifactId, referenceId, createdAt
        });
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created);
      return this.#creationResult(created, referenceId, contentHash, false);
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      if (error.code === "ARTIFACT_SESSION_BINDING_INVALID" || error.code === "ARTIFACT_TASK_FORBIDDEN") throw error;
      const raced = receipt();
      if (raced) return this.#workerCreateReplay(context, raced, requestFingerprint, contentHash);
      throw error;
    }
  }

  #creationResult(artifact, referenceId, contentHash, idempotentReplay, context = null, target = null, grant = null) {
    const result = this.present(artifact);
    if (target) {
      const ref = result.references.find(row => row.referenceId === referenceId);
      if (!ref || ref.revokedAt || ref.sessionId !== target.historicalSessionId
          || ref.projectId !== target.projectId || ref.artifactId !== artifact.artifactId || ref.pinnedVersion !== 1) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "Original attachment grant is unavailable.", 409);
      }
      if (ref.versionPolicy !== grant.versionPolicy || ref.relation !== grant.relation || ref.required !== grant.required)
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "The request key identifies a different grant.", 409);
      result.logicalSessionId = target.logicalSessionId;
      ref.logicalSessionId = target.logicalSessionId;
      result.references = [ref];
    }
    if (!referenceId && context?.sessionId) {
      const original = result.references.find(row => row.pinnedVersion === 1
        && row.sessionId === context.sessionId && !row.revokedAt);
      referenceId = original?.referenceId ?? null;
    }
    // Version 1 is the stored creation intent, even after later publications.
    const version = result.versions.find(row => row.version === 1);
    if (target && !version)
      throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "The original attachment version is unavailable.", 409);
    if ((target || version?.mimeType?.startsWith("image/")) && contentHash) {
      version.contentHash = contentHash;
      const ref = result.references.find(row => row.referenceId === referenceId && row.pinnedVersion === 1);
      if (referenceId && (!ref || ref.revokedAt)) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "The original image pin is no longer available.", 409);
      }
      if (ref) ref.pinnedHash = contentHash;
      result.contentHash = contentHash;
      result.version = 1;
    }
    return { ...result, referenceId, idempotentReplay };
  }

  #workerCreateReplay(context, operation, requestFingerprint, contentHash) {
    if (operation.request_fingerprint !== requestFingerprint) {
      throw artifactError(
        "ARTIFACT_IDEMPOTENCY_CONFLICT",
        "idempotencyKey is already associated with different Worker Artifact input.",
        409
      );
    }
    if (operation.project_id !== context.projectId || operation.worker_session_id !== context.workerSessionId) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_SCOPE_INVALID", "Stored Worker Artifact operation does not match the current authoritative binding.", 409);
    }
    const { artifact, reference, version } = this.store.getArtifactAuthorizationRecords(operation.artifact_id, operation.reference_id, 1) ?? {};
    if (!artifact || !reference || !version || reference.pinnedVersion !== 1
      || artifact.projectId !== context.projectId
      || artifact.status !== "active"
      || artifact.scope !== "session" || artifact.visibility !== "session_private"
      || artifact.boundSessionId !== context.sessionId || reference.sessionId !== context.sessionId
      || reference.artifactId !== artifact.artifactId
      || reference.projectId !== context.projectId
      || reference.revokedAt != null) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "Stored Worker Artifact operation is incomplete or outside its authoritative scope.", 409);
    }
    return this.#creationResult(artifact, reference.referenceId, contentHash, true);
  }

  async importLocalFile(contextInput, input = {}) {
    const path = resolve(requiredText(input.path, "path"));
    const info = await stat(path);
    if (!info.isFile()) throw artifactError("ARTIFACT_IMPORT_NOT_FILE", "Import path must be a local regular file.", 400);
    const content = await readFile(path);
    const artifact = await this.create(contextInput, { ...input, content, title: input.title ?? basename(path),
      mimeType: input.mimeType ?? artifactMimeTypeForFilename(path) });
    return { artifact, receipt: { sourcePath: path, sourcePreserved: true, byteLength: content.byteLength, contentHash: sha256(content), remoteWrite: false } };
  }

  // Supplying a grant is a constraint even for a project-wide editor.
  // Reuse the same point lookup and audience rules as content reads.
  #mutationGrant(context, artifactId, referenceId, version, contentHash) {
    const owner = context.inspectorOwner;
    const viewer = owner ? { ...context, imageViewer: {
      sessionId: owner.historicalSessionId, logicalSessionId: owner.logicalSessionId,
      projectId: context.projectId, routingVersion: owner.routingVersion
    } } : context;
    return this.referenceAuthorizer.authorize(viewer, { artifactId, referenceId, version, contentHash });
  }

  patchPlanDatabase(contextInput, artifactId, input = {}, replayOnly = false) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.status === "revoked") throw artifactError("ARTIFACT_REVOKED", "Revoked Artifact is immutable.", 409);
    const key = requiredText(input.idempotencyKey, "idempotencyKey");
    if (key.length > 200) throw artifactError("ARTIFACT_INVALID_INPUT", "idempotencyKey is too long.", 400);
    const sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const requestHash = requiredText(input.requestHash, "requestHash");
    const row = this.store.records.artifact.patchReceipt(sessionId, key);
    if (row) {
      if (row.request_hash !== requestHash) throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "Patch key was used with different input.", 409);
      const receipt = JSON.parse(row.receipt_json);
      if (input.referenceId != null) {
        const advanced = context.kind === "worker" && artifact.scope === "session";
        this.#mutationGrant(context, artifactId, input.referenceId, advanced ? receipt.version : input.version,
          advanced ? receipt.contentHash : input.contentHash);
      }
      return { replay: { ...receipt, idempotentReplay: true } };
    }
    if (replayOnly) return {};
    const base = input.referenceId == null ? this.store.getArtifactVersion(artifactId, input.version)
      : this.#mutationGrant(context, artifactId, input.referenceId, input.version, input.contentHash).version;
    if (artifact.currentVersion !== input.version || !base) {
      throw artifactError("ARTIFACT_PATCH_CONFLICT", "Patch base version is not current.", 409);
    }
    if (!isTextMime(base.mimeType) || base.byteLength > 4 * 1024 * 1024) {
      throw artifactError("ARTIFACT_PATCH_UNSUPPORTED", "Patch requires a text Artifact no larger than 4 MiB.", 400);
    }
    return { artifact, base, requestHash, sessionId, key };
  }

  // Called only by the publication transaction, after its grant check
  // and any private repin. Never compare an advanced pin to the old base.
  commitPatchDatabase(contextInput, artifactId, input, versionNumber, contentHash, referenceId) {
    const context = this.context(contextInput), sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const receipt = { artifactId, version: versionNumber, contentHash, ...(referenceId && { referenceId }),
      auditAction: "artifact.patched", idempotencyKey: input.idempotencyKey, idempotentReplay: false };
    this.store.records.artifact.savePatchReceipt({
      sessionId,
      key: input.idempotencyKey,
      requestHash: input.requestHash,
      artifactId,
      receipt: JSON.stringify(receipt),
      createdAt: this.clock()
    });
    this.#audit(context, artifactId, "artifact.patched", { idempotencyKey: input.idempotencyKey,
      editCount: input.editCount }, input.version, versionNumber);
    return receipt;
  }

  async patch(contextInput, artifactId, input = {}) {
    const patch = { ...input, requestHash: sha256(Buffer.from(JSON.stringify({ artifactId, ...input }))),
      editCount: input.edits?.length };
    const { replay, artifact, base, sessionId, key } = this.patchPlanDatabase(contextInput, artifactId, patch);
    if (replay) return replay;
    if (!Array.isArray(input.edits) || !input.edits.length || input.edits.length > 100) {
      throw artifactError("ARTIFACT_INVALID_INPUT", "Provide 1 to 100 exact text edits.", 400);
    }
    const buffer = await readFile(this.#safeStoragePath(base.storageKey));
    if (input.contentHash != null) verifyArtifactBytes(buffer, input.contentHash, base.contentHash);
    let content = buffer.toString("utf8");
    for (const edit of input.edits) {
      if (typeof edit.oldText !== "string" || !edit.oldText.length || typeof edit.newText !== "string") {
        throw artifactError("ARTIFACT_INVALID_INPUT", "Each edit requires nonempty oldText and string newText.", 400);
      }
      const at = content.indexOf(edit.oldText);
      if (at < 0 || content.indexOf(edit.oldText, at + 1) >= 0) {
        throw artifactError("ARTIFACT_PATCH_AMBIGUOUS", "Each oldText must match exactly once; edits apply in order.", 409);
      }
      content = content.slice(0, at) + edit.newText + content.slice(at + edit.oldText.length);
    }
    if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw artifactError("ARTIFACT_PATCH_UNSUPPORTED", "Patched text exceeds 4 MiB.", 400);
    if (content === buffer.toString("utf8")) throw artifactError("ARTIFACT_PATCH_NO_CHANGE", "Patch must change content.", 400);
    let receipt;
    const commitPatch = (versionNumber, contentHash, referenceId) => {
      receipt = this.commitPatchDatabase(contextInput, artifactId, patch, versionNumber, contentHash, referenceId);
    };
    try {
      await this.publishVersion(contextInput, artifactId, {
        content, mimeType: base.mimeType, expectedResourceVersion: artifact.resourceVersion,
        expectedPinnedVersion: input.version, expectedPinnedHash: input.contentHash,
        referenceId: input.referenceId, idempotencyKey: `patch:${sha256(Buffer.from(sessionId + key))}`
      }, commitPatch);
      return receipt;
    } catch (error) {
      const raced = this.patchPlanDatabase(contextInput, artifactId, patch, true);
      if (raced.replay) return raced.replay;
      throw error;
    }
  }

  async publishVersion(...args) { return this.#runDatabaseSteps(this.publishVersionDatabaseSteps(...args)); }

  *publishVersionDatabaseSteps(contextInput, artifactId, input = {}, onPublished = null) {
    const context = this.context(contextInput);
    const grantFor = actor => this.#mutationGrant(actor, artifactId, input.referenceId,
      input.expectedPinnedVersion, input.expectedPinnedHash);
    // Private Worker retries must reconcile the original receipt before
    // checking the old pin, which the first publication already advanced.
    let grant = input.referenceId != null && context.kind !== "worker" ? grantFor(context) : null;
    const artifact = grant?.artifact ?? this.#sameProjectArtifact(context, artifactId);
    if (context.kind === "worker" && artifact.scope === "session") {
      const target = { ...input, logicalSessionId: context.logicalSessionId, sessionId: context.sessionId };
      return yield* this.publishAndRepinDatabaseSteps(contextInput, artifactId, target, onPublished);
    }
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.visibility === "repository_tracked") throw artifactError("ARTIFACT_REPOSITORY_CONTENT_FORBIDDEN", "Repository-tracked Artifacts do not store private versions.", 400);
    if (artifact.status === "revoked") throw artifactError("ARTIFACT_REVOKED", "Revoked Artifact is immutable.", 409);
    const versionNumber = artifact.currentVersion + 1;
    const buffer = contentBuffer(input.content);
    if (input.referenceId != null) grant ??= grantFor(context);
    let pinCheck = null;
    if (input.expectedPinnedHash != null) {
      const pinned = grant?.version ?? this.store.getArtifactVersion(artifactId,
        boundedInteger(input.expectedPinnedVersion, 1, artifact.currentVersion, null, "expectedPinnedVersion"));
      if (!pinned?.storageKey) throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Pinned content is unavailable.", 409);
      pinCheck = { storageKey: pinned.storageKey, hash: checkedArtifactHash(input.expectedPinnedHash, pinned.contentHash) };
    }
    const authorityStamp = attachmentAuthorityStamp(context, context.inspectorOwner);
    const prepared = yield { kind: "content", authorityStamp,
      args: [artifact.artifactId, versionNumber, buffer, artifact.title, input.mimeType ?? "text/markdown", artifact, pinCheck] };
    const createdAt = this.clock();
    const approvalStatus = input.approvalStatus === "draft" ? "draft" : "approved";
    try {
      let affected = [];
      this.store.runInTransaction(() => {
        const currentContext = this.context(contextInput);
        assertAttachmentAuthority(currentContext, authorityStamp, currentContext.inspectorOwner);
        const currentGrant = grant && grantFor(currentContext);
        if (grant && (currentGrant.authorizationRevision !== grant.authorizationRevision
            || currentGrant.version.storageKey !== grant.version.storageKey)) {
          throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Publication grant changed.", 409);
        }
        const current = currentGrant?.artifact ?? this.#sameProjectArtifact(currentContext, artifactId);
        this.#assertCanManageArtifact(currentContext, current);
        if (current.currentVersion !== artifact.currentVersion
          || current.resourceVersion !== artifact.resourceVersion
          || (input.expectedResourceVersion != null && current.resourceVersion !== input.expectedResourceVersion)) {
          throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed before publish commit.", 409);
        }
        this.store.createArtifactVersion({
          artifactId: artifact.artifactId, version: versionNumber,
          byteLength: buffer.byteLength, mimeType: optionalText(input.mimeType) ?? "text/markdown",
          storageKey: prepared.storageKey, sourceSessionId: context.sessionId,
          sourceEventId: optionalText(input.sourceEventId), supersedesVersion: artifact.currentVersion,
          approvalStatus, actorId: context.actorId, createdAt
        });
        this.store.updateArtifact(artifact.artifactId, {
          currentVersion: versionNumber,
          approvedVersion: approvalStatus === "approved" ? versionNumber : artifact.approvedVersion,
          summary: input.summary == null ? artifact.summary : optionalText(input.summary) ?? "",
          updatedAt: createdAt
        });
        affected = this.#advanceLatestApprovedReferences(context, artifact, versionNumber, approvalStatus);
        this.#audit(context, artifact.artifactId, "artifact.version_published", {
          approvalStatus, affectedReferences: affected
        }, artifact.currentVersion, versionNumber);
        this.store.records.artifactRetention.documentPins(artifact.artifactId, versionNumber, context.projectId, input.mimeType ?? "text/markdown", buffer, input.attachments);
        if (onPublished) onPublished(versionNumber, sha256(buffer));
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const updated = this.store.getArtifact(artifact.artifactId);
      this.#indexArtifact(updated);
      const presented = this.present(updated);
      const version = presented.versions.find(row => row.version === versionNumber);
      if (grant || version.mimeType.startsWith("image/")) version.contentHash = sha256(buffer);
      return { artifact: presented, version, affected };
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      throw error;
    }
  }

  async publishAndRepin(...args) { return this.#runDatabaseSteps(this.publishAndRepinDatabaseSteps(...args)); }

  *publishAndRepinDatabaseSteps(contextInput, artifactId, input = {}, onPublished = null) {
    const context = this.context(contextInput);
    const worker = context.kind === "worker";
    const logicalSessionId = requiredText(input.logicalSessionId ?? (worker ? context.logicalSessionId : null), "logicalSessionId");
    const sessionId = requiredText(input.sessionId ?? (worker ? context.sessionId : null), "sessionId");
    if (!worker) this.#assertManager(context);
    if (worker && (context.logicalSessionId !== logicalSessionId || context.sessionId !== sessionId))
      throw artifactError("ARTIFACT_SESSION_FORBIDDEN", "Session binding does not match.", 403);
    const artifact = this.#sameProjectArtifact(context, artifactId, logicalSessionId);
    if (artifact.visibility !== "session_private" || artifact.scope !== "session" || artifact.boundSessionId !== sessionId)
      throw artifactError("ARTIFACT_PRIVATE_PUBLISH_FORBIDDEN", "Restricted publish requires the owning Session.", 403);
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.status !== "active") {
      throw artifactError("ARTIFACT_VERSION_APPEND_FORBIDDEN", "Artifact status does not allow a new version.", 409);
    }
    const expectedResourceVersion = boundedInteger(
      input.expectedResourceVersion, 1, Number.MAX_SAFE_INTEGER, null, "expectedResourceVersion"
    );
    const expectedPinnedVersion = boundedInteger(
      input.expectedPinnedVersion, 1, Number.MAX_SAFE_INTEGER, null, "expectedPinnedVersion"
    );
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 200) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_KEY_INVALID", "idempotencyKey must not exceed 200 characters.", 400);
    }
    if (input.referenceId != null && (!optionalText(input.referenceId) || input.referenceId !== optionalText(input.referenceId)))
      throw artifactError("ARTIFACT_INVALID_INPUT", "Invalid referenceId.", 400);
    const actorScopeId = context.sessionId ?? `local-actor:${context.actorId}`;
    const buffer = contentBuffer(input.content);
    const mimeType = optionalText(input.mimeType) ?? "text/markdown";
    const summary = input.summary == null ? artifact.summary : String(input.summary).trim();
    const approvalStatus = input.approvalStatus == null
      ? "approved"
      : enumValue(input.approvalStatus, new Set(["draft", "approved"]), "ARTIFACT_APPROVAL_STATUS_INVALID");
    const contentHash = sha256(buffer);
    const fingerprint = importedId => sha256(Buffer.from(JSON.stringify({
      artifactId: artifact.artifactId,
      // Older receipts signed the original selector (including a null selector).
      ...(importedId !== undefined ? { taskId: importedId } : {}),
      ...(!importedId ? { logicalSessionId, sessionId } : {}), expectedResourceVersion,
      expectedPinnedVersion, contentHash, mimeType, summary, approvalStatus,
      ...(!importedId || input.expectedPinnedHash != null ? { expectedPinnedHash: input.expectedPinnedHash ?? null } : {}),
      referenceId: optionalText(input.referenceId), ...(input.attachments?.length ? { attachments: input.attachments } : {})
    }), "utf8"));
    const requestFingerprint = fingerprint();
    const replayResult = operation => this.#publishAndRepinReplay(context, operation,
      operation.request_fingerprint === requestFingerprint ? requestFingerprint : fingerprint(operation.legacy_task_id ?? null),
      contentHash, sessionId);
    const replay = this.store.getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey, logicalSessionId);
    if (replay) return replayResult(replay);

    if (artifact.resourceVersion !== expectedResourceVersion) {
      throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact resource version changed before publish.", 409);
    }
    const exact = input.referenceId == null ? null
      : this.store.getArtifactAuthorizationRecords(artifact.artifactId, input.referenceId, expectedPinnedVersion);
    const references = input.referenceId == null ? this.store.listArtifactReferences({ artifactId: artifact.artifactId })
      : exact?.version && exact.reference ? [exact.reference] : [];
    const candidates = references.filter(reference => reference.sessionId === sessionId
      && reference.projectId === context.projectId && !reference.revokedAt
      && reference.versionPolicy === "fixed" && reference.pinnedVersion === expectedPinnedVersion);
    if (candidates.length === 0) {
      throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Current Session has no active fixed Reference with the expected pin.", 409);
    }
    if (candidates.length > 1) {
      throw artifactError("ARTIFACT_REFERENCE_AMBIGUOUS", "referenceId is required when multiple fixed References share the expected pin.", 409);
    }
    const reference = candidates[0];
    let pinCheck = null;
    if (input.expectedPinnedHash != null) {
      if (!/^[a-f0-9]{64}$/.test(input.expectedPinnedHash)) throw artifactError('ARTIFACT_INVALID_INPUT', 'Invalid pinned hash.', 400);
      const pinned = exact?.version ?? this.store.getArtifactVersion(artifact.artifactId, expectedPinnedVersion);
      if (!pinned?.storageKey) throw artifactError('ARTIFACT_REFERENCE_PIN_CONFLICT', 'Pinned content is unavailable.', 409);
      pinCheck = { storageKey:pinned.storageKey,hash:input.expectedPinnedHash };
    }
    const versionNumber = artifact.currentVersion + 1;
    const prepared = yield { kind: "content", authorityStamp: attachmentAuthorityStamp(context, context.inspectorOwner),
      args: [artifact.artifactId, versionNumber, buffer, artifact.title, mimeType, artifact, pinCheck] };
    const createdAt = this.clock();
    const actorContext = context.kind === "worker" ? { ...context, actorId: context.sessionId } : context;
    try {
      this.store.runInTransaction(() => {
        if (context.inspectorOwner) this.context(contextInput);
        else context.revalidateUser?.();
        const currentArtifact = this.store.getArtifact(artifact.artifactId, logicalSessionId);
        const currentReference = this.store.getArtifactReference(reference.referenceId);
        if (!currentArtifact || currentArtifact.resourceVersion !== expectedResourceVersion
          || currentArtifact.projectId !== context.projectId || currentArtifact.status !== "active"
          || currentArtifact.boundSessionId !== sessionId || currentArtifact.visibility !== "session_private"
          || currentArtifact.currentVersion !== artifact.currentVersion) {
          throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed while the version was being prepared.", 409);
        }
        if (!currentReference || currentReference.revokedAt || currentReference.versionPolicy !== "fixed"
          || currentReference.artifactId !== artifact.artifactId || currentReference.projectId !== context.projectId
          || currentReference.sessionId !== sessionId
          || currentReference.resourceVersion !== reference.resourceVersion
          || currentReference.pinnedVersion !== expectedPinnedVersion) {
          throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Artifact Reference pin changed while the version was being prepared.", 409);
        }
        if (context.kind === "worker") this.#assertActiveWorkerBinding(context);
        this.store.createArtifactVersion({
          artifactId: artifact.artifactId, version: versionNumber,
          byteLength: buffer.byteLength, mimeType,
          storageKey: prepared.storageKey, sourceSessionId: context.sessionId,
          sourceEventId: optionalText(input.sourceEventId), supersedesVersion: artifact.currentVersion,
          approvalStatus, actorId: actorContext.actorId, createdAt
        });
        this.store.updateArtifact(artifact.artifactId, {
          currentVersion: versionNumber,
          approvedVersion: approvalStatus === "approved" ? versionNumber : artifact.approvedVersion,
          summary, updatedAt: createdAt
        });
        this.store.updateArtifactReference(reference.referenceId, {
          pinnedVersion: versionNumber,
          pendingVersion: null
        });
        this.#audit(actorContext, artifact.artifactId, "artifact.private_version_published", {
          referenceId: reference.referenceId, idempotencyKey,
          previousPinnedVersion: expectedPinnedVersion
        }, artifact.currentVersion, versionNumber);
        this.#audit(actorContext, artifact.artifactId, "artifact.reference_repinned", {
          referenceId: reference.referenceId,
          fromVersion: expectedPinnedVersion,
          toVersion: versionNumber
        }, expectedPinnedVersion, versionNumber);
        this.store.createArtifactWorkerPublishOperation({
          actorScopeId, projectId: context.projectId, logicalSessionId, contentHash,
          idempotencyKey, requestFingerprint, artifactId: artifact.artifactId,
          referenceId: reference.referenceId, version: versionNumber,
          operationStatus: "completed", createdAt
        });
        this.store.records.artifactRetention.documentPins(artifact.artifactId, versionNumber, context.projectId, mimeType, buffer, input.attachments);
        onPublished?.(versionNumber, contentHash, reference.referenceId);
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const updated = this.store.getArtifact(artifact.artifactId);
      this.#indexArtifact(updated);
      return this.#publishAndRepinResult(updated, reference.referenceId, versionNumber, "completed", false, contentHash);
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      const raced = this.store.getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey, logicalSessionId);
      if (raced) return replayResult(raced);
      throw error;
    }
  }

  #publishAndRepinReplay(context, operation, requestFingerprint, contentHash, sessionId) {
    if (operation.request_fingerprint !== requestFingerprint
      || operation.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "idempotencyKey is associated with different publish input.", 409);
    }
    checkedArtifactHash(contentHash, operation.content_hash);
    const { artifact, reference, version } = this.store.getArtifactAuthorizationRecords(
      operation.artifact_id, operation.reference_id, Number(operation.version)) ?? {};
    if (!artifact || !reference || !version || artifact.status !== "active" || reference.revokedAt
      || artifact.projectId !== context.projectId || reference.projectId !== context.projectId
      || reference.artifactId !== artifact.artifactId || reference.versionPolicy !== "fixed"
      || reference.pinnedVersion !== Number(operation.version)
      || reference.sessionId !== sessionId || artifact.boundSessionId !== sessionId
      || artifact.scope !== "session" || artifact.visibility !== "session_private") {
      throw artifactError("ARTIFACT_PUBLISH_NEEDS_REPAIR", "Stored publish operation requires repair before retry.", 409);
    }
    return this.#publishAndRepinResult(
      artifact, reference.referenceId, version.version,
      operation.operation_status ?? "completed", true, operation.content_hash ?? contentHash
    );
  }

  #publishAndRepinResult(artifact, referenceId, versionNumber, operationStatus, idempotentReplay, contentHash = undefined) {
    const presented = this.present(artifact);
    const reference = presented.references.find(row => row.referenceId === referenceId);
    const version = presented.versions.find(row => row.version === versionNumber);
    if (!reference || !version || reference.revokedAt || reference.pinnedVersion !== versionNumber)
      throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Published grant changed.", 409);
    if (contentHash) {
      version.contentHash = contentHash;
      reference.pinnedHash = contentHash;
    }
    return {
      artifact: presented, version, reference,
      artifactId: artifact.artifactId, contentHash: contentHash ?? version.contentHash,
      byteLength: version.byteLength, resourceVersion: artifact.resourceVersion,
      referenceId: reference.referenceId, pinnedVersion: reference.pinnedVersion,
      pinnedHash: contentHash ?? reference.pinnedHash, operationStatus, idempotentReplay
    };
  }

  createReference(contextInput, artifactId, input = {}) {
    return this.#createReferenceForContext(this.context(contextInput), artifactId, input);
  }

  #createReferenceForContext(context, artifactId, input) {
    if (context.archived || context.delegatedOwner)
      throw artifactError("ARTIFACT_SESSION_FORBIDDEN", "Session is read-only.", 403);
    const artifact = this.#readableArtifact(context, artifactId);
    const logicalId = optionalText(input.logicalSessionId ?? input.workerSessionId);
    if ([input.sessionId, input.logicalSessionId, input.workerSessionId].filter(id => id != null).length !== 1)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_REQUIRED", "Select exactly one target Session.", 400);
    if (context.inspectorOwner && (logicalId !== context.inspectorOwner.logicalSessionId || !this.#canManageArtifact(context, artifact)))
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Cannot grant access to this attachment.", 403);
    const owner = context.inspectorOwner ?? (logicalId
      ? this.store.records.artifact.referenceTarget(logicalId)
      : this.store.records.artifact.referenceTarget(requiredText(input.sessionId, "sessionId"), { projection: true }));
    if (!owner?.historicalSessionId || input.workerSessionId != null && owner.workerSessionId !== input.workerSessionId)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Session is unavailable.", 403);
    if (owner.projectId !== context.projectId)
      throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact references cannot cross Project boundaries.", 403);
    const sessionId = owner.historicalSessionId;
    if (["worker", "assistantChat"].includes(context.kind) && sessionId !== context.sessionId)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "This Session may grant access only to itself.", 403);
    if (context.kind === "child_delivery" && owner.workerSessionId !== context.workerSessionId)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Delivery references belong to the parent Session.", 403);
    if (!["worker", "assistantChat", "child_delivery"].includes(context.kind)) this.#assertManager(context);
    const relation = enumValue(input.relation, RELATIONS, "ARTIFACT_RELATION_INVALID");
    const versionPolicy = enumValue(input.versionPolicy ?? "fixed", VERSION_POLICIES, "ARTIFACT_VERSION_POLICY_INVALID");
    const pinnedVersion = input.version == null ? artifact.approvedVersion ?? artifact.currentVersion : boundedInteger(input.version, 1, artifact.currentVersion, null, "version");
    const version = this.store.getArtifactVersion(artifact.artifactId, pinnedVersion);
    if (!version && artifact.visibility !== "repository_tracked") throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "Artifact version not found.", 404);

    if (input.reuseExisting === true) {
      const existing = this.store.listArtifactReferences({ artifactId: artifact.artifactId }).find(value =>
        value.sessionId === sessionId && value.pinnedVersion === pinnedVersion
        && value.relation === relation && value.versionPolicy === versionPolicy
        && (!context.inspectorOwner || value.required === (input.required === true)));
      if (existing) return logicalId ? { ...existing, logicalSessionId: logicalId } : existing;
    }
    const reference = this.store.runInTransaction(() => this.#insertReference(context, artifact.artifactId, {
      referenceId: `artifact_reference:${this.idFactory()}`, sessionId, relation,
      required: input.required === true, versionPolicy, pinnedVersion
    }));
    return logicalId ? { ...reference, logicalSessionId: logicalId } : reference;
  }

  #insertReference(context, artifactId, grant) {
    const created = this.store.createArtifactReference({
      ...grant, artifactId, projectId: context.projectId, actorId: context.actorId, authorizedAt: this.clock()
    });
    const { referenceId, relation, versionPolicy, required, pinnedVersion } = created;
    this.#audit(context, artifactId, "artifact.reference_created", { referenceId, relation, versionPolicy, required }, null, pinnedVersion);
    return created;
  }

  prepareWorkerSessionCreationReference(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    if (!this.#canAuthorizeReference(context, artifact)) {
      throw artifactError("ARTIFACT_READ_FORBIDDEN", "Artifact is not authorized for this Session to reference.", 403);
    }
    const relation = enumValue(
      input.relation ?? "implementation_spec",
      RELATIONS,
      "ARTIFACT_RELATION_INVALID"
    );
    const versionPolicy = enumValue(
      input.versionPolicy ?? "fixed",
      VERSION_POLICIES,
      "ARTIFACT_VERSION_POLICY_INVALID"
    );
    if (input.required != null && typeof input.required !== "boolean") {
      throw artifactError("ARTIFACT_INVALID_INPUT", "required must be a boolean.", 400);
    }
    const selected = this.#selectedVersion(context, artifact, input.version);
    if (!selected) throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "Artifact version not found.", 404);
    return Object.freeze({
      context, authorizationInput: contextInput, artifactId: artifact.artifactId, projectId: context.projectId,
      relation, required: input.required === true, versionPolicy,
      pinnedVersion: selected.version, pinnedHash: selected.contentHash
    });
  }

  createPreparedWorkerSessionReference(prepared, workerSessionId) {
    if (!prepared?.authorizationInput)
      throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Prepared Artifact authority is required.", 403);
    const current = this.prepareWorkerSessionCreationReference(prepared.authorizationInput, prepared.artifactId, {
      relation: prepared.relation, required: prepared.required, versionPolicy: prepared.versionPolicy, version: prepared.pinnedVersion
    });
    if (current.projectId !== prepared.projectId || current.pinnedVersion !== prepared.pinnedVersion
        || current.context.sessionId !== prepared.context.sessionId
        || current.context.authorizationRevision !== prepared.context.authorizationRevision) {
      throw artifactError("ARTIFACT_REFERENCE_CHANGED", "Artifact authorization changed while preparing the Session.", 409);
    }
    prepared = current;
    const task = this.store.getWorkerSession(requiredText(workerSessionId, "workerSessionId"));
    if (!task) throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Task not found.", 404);
    if (task.project_id !== prepared?.projectId) {
      throw artifactError(
        "ARTIFACT_CROSS_PROJECT_FORBIDDEN",
        "Artifact references cannot cross Project boundaries.",
        403
      );
    }
    if (task.deletion_status === "deleting") {
      throw artifactError("TASK_DELETION_IN_PROGRESS", "Cannot reference an Artifact while the Task is being deleted.", 409);
    }
    const owner = this.store.records.artifact.referenceTarget(workerSessionId);
    if (!owner?.historicalSessionId || owner.workerSessionId !== workerSessionId || owner.projectId !== prepared.projectId
        || owner.historicalSessionId !== task.legacy_session_id)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "The target Worker needs its active Session projection.", 409);
    const artifact = this.#sameProjectArtifact(prepared.context, prepared.artifactId);
    const version = this.store.getArtifactVersion(artifact.artifactId, prepared.pinnedVersion);
    if (!version) {
      throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "The selected Artifact version is no longer available.", 409);
    }
    const authorizedAt = this.clock();
    const reference = this.store.createArtifactReference({
      referenceId: `artifact_reference:${this.idFactory()}`,
      artifactId: artifact.artifactId,
      projectId: prepared.projectId,
      sessionId: owner.historicalSessionId,
      relation: prepared.relation,
      required: prepared.required,
      versionPolicy: prepared.versionPolicy,
      pinnedVersion: prepared.pinnedVersion,
      pinnedHash: prepared.pinnedHash,
      actorId: prepared.context.sessionId ?? prepared.context.actorId,
      authorizedAt
    });
    this.#audit(prepared.context, artifact.artifactId, "artifact.reference_created", {
      referenceId: reference.referenceId,
      workerSessionId: task.id,
      relation: reference.relation,
      required: reference.required,
      versionPolicy: reference.versionPolicy,
      pinnedHash: reference.pinnedHash,
      source: "worker_session_creation"
    }, null, reference.pinnedVersion);
    return reference;
  }

  revokeReference(contextInput, referenceId, reason) {
    const context = this.context(contextInput);
    const reference = this.store.getArtifactReference(requiredText(referenceId, "referenceId"));
    if (!reference || reference.projectId !== context.projectId) throw artifactError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
    this.#assertCanManageReference(context, reference);
    if (reference.revokedAt) return reference;
    const revoked = this.store.updateArtifactReference(reference.referenceId, {
      revokedAt: this.clock(), revokedByActorId: context.actorId, revocationReason: requiredText(reason, "reason")
    });
    this.#audit(context, reference.artifactId, "artifact.access_revoked", { referenceId, reason });
    this.store.records.artifactRetention.notify();
    return revoked;
  }

  setVersionKept(contextInput, id, version, hash, kept, expectedRevision) {
    const updated = this.store.runInTransaction(() => {
      const context = this.context(contextInput);
      if (context.kind !== "local_user") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "需要用户操作。", 403);
      const row = this.#sameProjectArtifact(context, id);
      const stored = Number.isSafeInteger(version) && this.store.getArtifactVersion(id, version);
      if (!stored || row.status === "revoked") {
        throw artifactError("RESOURCE_VERSION_NOT_FOUND", "找不到对应的固定版本。", 404);
      }
      const key = [id, version];
      const already = Boolean(this.store.records.artifact.keptVersion(key));
      if (already === kept) return false;
      if (row.resourceVersion !== expectedRevision) throw artifactError("RESOURCE_REVISION_CONFLICT", "资源已更新。", 409);
      if (kept) this.store.records.artifactRetention.savePins("keep", "user", "", row.projectId, [{ artifactId: id, version }]);
      else this.store.records.artifact.dropKeep(key);
      this.store.updateArtifact(id, { updatedAt: this.clock() });
      return true;
    });
    if (updated && !kept) this.store.records.artifactRetention.notify();
  }

  commitChildDeliveryDatabase(operation, pin, context) {
    const current = this.#sameProjectArtifact(this.context(context), pin.artifactId);
    const parent = this.store.records.artifact.referenceTarget(operation.parentWorkerSessionId);
    if (!parent || parent.workerSessionId !== operation.parentWorkerSessionId || parent.projectId !== operation.projectId)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Delivery parent is unavailable.", 409);
    if (!pin.referenceOnly && (current.scope !== "session" || current.boundSessionId !== parent.historicalSessionId)) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Delivery ownership is not committed.", 409);
    const selected = pin.deliveryVersions ?? [{ version: pin.currentVersion, contentHash: pin.versions?.find(value => value.version === pin.currentVersion)?.contentHash }];
    const references = this.store.listArtifactReferences({ artifactId: pin.artifactId });
    if (current.status !== "active")
      throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "Delivery artifact is unavailable.", 409);
    if (pin.referenceOnly && current.scope !== "project" || selected.some(item => item.referenceIds)) {
      const child = this.store.getWorkerSession(operation.workerSessionId);
      if (child?.project_id !== operation.projectId)
        throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "Delivery scope changed.", 409);
      assertDeliveryGrants(child, current, selected, references);
    }
    for (const { version, contentHash } of selected) {
      const stored = this.store.getArtifactVersion(pin.artifactId, version);
      if (!stored) throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "Delivery version is unavailable.", 409);
      checkedArtifactHash(contentHash, stored.contentHash);
      if (!references.some(ref => ref.sessionId === parent.historicalSessionId && !ref.revokedAt && ref.relation === "handoff"
        && ref.versionPolicy === "fixed" && ref.pinnedVersion === version)) {
        this.createReference(context, pin.artifactId, { sessionId: parent.historicalSessionId, relation: "handoff", versionPolicy: "fixed", version });
      }
      if (pin.disposition === "deliver") this.store.records.artifactRetention.savePins("delivery", operation.parentWorkerSessionId,
        operation.workerSessionId, operation.projectId, [{ artifactId: pin.artifactId, version, contentHash: stored.contentHash }]);
    }
    return { artifactId: pin.artifactId, resourceVersion: current.resourceVersion };
  }

  async transferChildDeliveryArtifact(operation,pin,revalidate) {
    revalidate();
    if(!operation.snapshot.artifacts.some(item=>item.artifactId===pin.artifactId)
      || operation.snapshot.parentWorkerSessionId!==operation.parentWorkerSessionId) throw artifactError("ARTIFACT_WRITE_FORBIDDEN","Artifact is outside the accepted delivery.",403);
    const context={kind:isSessionDelivery(operation.actor) ? "child_delivery" : "local_user",actorId:operation.actor.id,projectId:operation.projectId,
      revalidateUser:revalidate,childDeliveryOperationId:operation.operationId};
    const selected = pin.deliveryVersions ?? [{ version: pin.currentVersion,
      contentHash: pin.versions?.find(version => version.version === pin.currentVersion)?.contentHash }];
    for (const { version, contentHash } of selected) {
      const stored = this.store.getArtifactVersion(pin.artifactId, version);
      if (!stored) {
        throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `无法读取「${pin.title}」的 v${version}。`, 409);
      }
      if (pin.disposition === "deliver" && stored.storageKey) {
        const path = this.#safeStoragePath(stored.storageKey);
        const file = await stat(path).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!file?.isFile()) throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `「${pin.title}」v${version} 正文不完整，已保留子任务。`, 409);
        const hash = checkedArtifactHash(contentHash, stored.contentHash);
        if (hash) await verifyArtifactFile(path, hash);
      }
    }
    revalidate();
    if (!pin.referenceOnly) await this.transferOwnership(context, pin.artifactId, {
      scope: "session", logicalSessionId: operation.parentWorkerSessionId, expectedResourceVersion: pin.resourceVersion,
      idempotencyKey: `child-delivery:${operation.operationId}:${pin.artifactId}`
    });
    return this.store.runInTransaction(() => {
      revalidate();
      return this.commitChildDeliveryDatabase(operation, pin, context);
    });
  }

  async transferOwnership(...args) { return this.#runDatabaseSteps(this.transferOwnershipDatabaseSteps(...args)); }

  *transferOwnershipDatabaseSteps(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const key = requiredText(input.idempotencyKey, "idempotencyKey");
    const requestHash = sha256(Buffer.from(JSON.stringify({ artifactId, ...input })));
    const artifact = this.#sameProjectArtifact(context, artifactId);
    const prior = this.store.records.artifact.ownershipReceipt(sessionId, key);
    if (prior) {
      if (prior.request_hash !== requestHash) throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "Ownership operation key changed.", 409);
      const receipt = JSON.parse(prior.receipt_json);
      if (receipt.artifactId !== artifact.artifactId || receipt.scope !== artifact.scope || artifact.status !== "active"
          || receipt.sessionId !== artifact.boundSessionId || !this.#canManageArtifact(context, artifact))
        throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "Ownership has changed.", 409);
      return { ...receipt, idempotentReplay: true };
    }
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.status !== "active" || artifact.visibility === "repository_tracked") throw artifactError("ARTIFACT_OWNERSHIP_FORBIDDEN", "Only active stored Artifacts may change ownership.", 409);
    if (artifact.resourceVersion !== input.expectedResourceVersion) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact ownership revision changed.", 409);
    const scope = enumValue(input.scope, ARTIFACT_SCOPES, "ARTIFACT_SCOPE_INVALID");
    if (input.workerSessionId != null || scope === "project" && (input.sessionId != null || input.logicalSessionId != null))
      throw artifactError("ARTIFACT_SCOPE_INVALID", "Conflicting ownership selectors.", 400);
    const next = { ...artifact, scope, boundSessionId: null,
      visibility: scope === "project" ? "project_private" : "session_private" };
    if (scope === "session") {
      if (input.logicalSessionId != null) {
        const owner = this.store.records.artifact.referenceTarget(requiredText(input.logicalSessionId, "logicalSessionId"));
        if (input.sessionId != null || !owner || owner.projectId !== context.projectId)
          throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Invalid destination Session.", 403);
        next.boundSessionId = owner.historicalSessionId;
      } else next.boundSessionId = requiredText(input.sessionId ?? context.sessionId, "sessionId");
    }
    this.#validateBinding(context.projectId, next.visibility, next, input.logicalSessionId);
    // Transfer is a write to both ownership scopes, not a way for a read-only
    // caller to claim an Artifact or inject it into someone else's namespace.
    this.#assertCanManageArtifact(context, next);
    const moved = [];
    let receipt;
    try {
      for (const version of this.store.listArtifactVersions(artifactId)) {
        if (!version.storageKey) continue;
        const target = resolveArtifactVersionStorageKey(this.store, next, version.version, basename(version.storageKey));
        if (dirname(target) !== dirname(version.storageKey)) {
          moved.push({ version, prepared: yield { kind: "copy", args: [next, version, artifact.title] } });
        }
      }
      yield { kind: "commit" };
      this.store.runInTransaction(() => {
        const currentContext = this.context(contextInput);
        const current = this.#sameProjectArtifact(currentContext, artifactId);
        this.#assertCanManageArtifact(currentContext, current);
        if (current.resourceVersion !== input.expectedResourceVersion) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed before ownership commit.", 409);
        this.#validateBinding(currentContext.projectId, next.visibility, next, input.logicalSessionId);
        this.#assertCanManageArtifact(currentContext, next);
        for (const { version, prepared } of moved) {
          this.store.relocateArtifactVersion(artifactId, version.version, version.storageKey, prepared.storageKey);
          this.store.updateArtifactContentOperation(prepared.operationId, "completed");
        }
        const updated = this.store.updateArtifact(artifactId, { scope, visibility: next.visibility,
          boundSessionId: next.boundSessionId, updatedAt: this.clock() });
        if (scope === "session" && context.kind === "worker" &&
            !this.store.listArtifactReferences({ artifactId, sessionId: next.boundSessionId })
              .some(ref => ref.versionPolicy === "fixed" && ref.pinnedVersion === updated.currentVersion)) {
          this.createReference(contextInput, artifactId, { sessionId: next.boundSessionId, relation: "implementation_spec",
            versionPolicy: "fixed", version: updated.currentVersion });
        }
        this.#indexArtifact(updated);
        this.#audit(currentContext, artifactId, "artifact.ownership_changed", {
          idempotencyKey: key, from: { scope: artifact.scope, sessionId: artifact.boundSessionId },
          to: { scope, sessionId: next.boundSessionId }
        });
        receipt = { artifactId, scope, projectId: updated.projectId,
          sessionId: updated.boundSessionId, resourceVersion: updated.resourceVersion,
          auditAction: "artifact.ownership_changed", idempotencyKey: key, idempotentReplay: false };
        this.store.records.artifact.saveOwnershipReceipt(sessionId, key, requestHash, JSON.stringify(receipt));
      });
    } catch (error) {
      for (const { prepared } of moved) yield { kind: "rollback", prepared, error };
      throw error;
    }
    const sourceWorkerSessionId = moved.length && artifact.boundSessionId
      ? this.store.getSession(artifact.boundSessionId)?.workerSessionId : null;
    for (const { version } of moved) yield { kind: "retire", version, sourceWorkerSessionId };
    return receipt;
  }

  async updateMetadata(...args) { return this.updateMetadataDatabase(...args); }

  updateMetadataDatabase(contextInput, artifactId, patch = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const next = {};
    if (patch.title != null) next.title = requiredText(patch.title, "title");
    if (patch.summary != null) next.summary = String(patch.summary).trim();
    if (patch.kind != null) next.kind = normalizeTaxonomyValue(patch.kind, "kind");
    if (patch.categoryPath != null) next.categoryPath = normalizeCategoryPath(patch.categoryPath);
    if (patch.tags != null) next.tags = normalizedStringList(patch.tags);
    if (patch.aliases != null) next.aliases = normalizedStringList(patch.aliases);
    if (patch.keywords != null) next.keywords = normalizedStringList(patch.keywords);
    if (Object.keys(next).length === 0) {
      throw artifactError("ARTIFACT_INVALID_INPUT", "At least one Artifact metadata field is required.", 400);
    }
    next.updatedAt = this.clock();
    let updated;
    this.store.runInTransaction(() => {
      const current = this.#sameProjectArtifact(this.context(contextInput), artifactId);
      this.#assertCanManageArtifact(this.context(contextInput), current);
      if (current.resourceVersion !== artifact.resourceVersion) {
        throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed during metadata update.", 409);
      }
      updated = this.store.updateArtifact(artifact.artifactId, next);
      this.#audit(context, artifact.artifactId, "artifact.metadata_updated", {
        changedFields: Object.keys(next).filter((key) => key !== "updatedAt")
      });
    });
    this.#indexArtifact(updated);
    return this.#presentForContext(context, updated);
  }

  restoreArtifact(contextInput, artifactId) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const updated = this.store.updateArtifact(artifact.artifactId, { status: "active", updatedAt: this.clock() });
    this.#indexArtifact(updated);
    this.#audit(context, artifact.artifactId, "artifact.restored", {});
    return this.#presentForContext(context, updated);
  }

  async changeVisibility(...args) { return this.#runDatabaseSteps(this.changeVisibilityDatabaseSteps(...args)); }

  *changeVisibilityDatabaseSteps(contextInput, artifactId, visibilityValue, { confirmed = false } = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const visibility = enumValue(visibilityValue, VISIBILITIES, "ARTIFACT_VISIBILITY_INVALID");
    if (visibility !== artifact.visibility && confirmed !== true) {
      throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Visibility changes require explicit confirmation.", 409);
    }
    if (visibility !== artifact.visibility && (visibility === "repository_tracked" || artifact.visibility === "repository_tracked")) {
      throw artifactError("ARTIFACT_VISIBILITY_TRANSITION_FORBIDDEN", "Repository-tracked registration cannot be converted to or from private content.", 409);
    }
    this.#validateBinding(context.projectId, visibility, artifact);
    if (artifactScope(visibility) !== artifact.scope) {
      yield* this.transferOwnershipDatabaseSteps(contextInput, artifactId, {
        idempotencyKey: `visibility:${artifact.resourceVersion}:${visibility}`,
        expectedResourceVersion: artifact.resourceVersion, scope: artifactScope(visibility)
      });
      return this.present(this.store.getArtifact(artifactId));
    }
    const updated = this.store.updateArtifact(artifact.artifactId, {
      visibility, scope: artifactScope(visibility), updatedAt: this.clock()
    });
    this.#indexArtifact(updated);
    this.#audit(context, artifact.artifactId, "artifact.visibility_changed", { from: artifact.visibility, to: visibility });
    return this.present(updated);
  }

  supersede(contextInput, artifactId) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.status === "revoked") throw artifactError("ARTIFACT_REVOKED", "Artifact is revoked.", 409);
    const updated = this.store.updateArtifact(artifact.artifactId, { status: "superseded", updatedAt: this.clock() });
    this.#indexArtifact(updated);
    this.#audit(context, artifact.artifactId, "artifact.superseded", {});
    return this.present(updated);
  }

  revokeArtifact(contextInput, artifactId, reason) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const revocationReason = requiredText(reason, "reason");
    const updated = this.store.updateArtifact(artifact.artifactId, { status: "revoked", updatedAt: this.clock() });
    this.#indexArtifact(updated);
    this.store.records.artifactRetention.notify();
    this.#audit(context, artifact.artifactId, "artifact.revoked", { reason: revocationReason });
    return this.present(updated);
  }

  #parentDeletionContext(input) {
      const operation = this.store.getWorkerSessionDeletionOperation(input.operationId);
      const task = this.store.getWorkerSession(operation?.workerSessionId);
      const logical = this.store.getLogicalSession(input.actorId);
      const session = logical && this.store.getSession(logical.legacySessionId);
      const delegated = session?.sessionPurpose === "coordinationShadow" || session?.shadowOwnerSessionId;
      const parentId = delegated ? coordinationDelegation(this.store, logical.logicalSessionId)?.workerSessionId
        : session?.workerSessionId === logical?.logicalSessionId ? session?.workerSessionId : null;
      let ancestor = task;
      const visited = new Set();
      while (ancestor?.parent_logical_session_id && ancestor.parent_logical_session_id !== parentId && !visited.has(ancestor.id)) {
        visited.add(ancestor.id); ancestor = this.store.getWorkerSession(ancestor.parent_logical_session_id);
      }
      if (operation?.state !== "running" || task?.deletion_status !== "deleting"
        || operation.input.actor?.type !== "parent_session" || operation.input.actor.id !== logical?.logicalSessionId
        || logical?.activeBinding?.state !== "active" || logical.archived || session?.archived || session?.deletedAt
        || !parentId || ancestor?.parent_logical_session_id !== parentId || task.project_id !== session?.projectId) {
        throw artifactError("TASK_DELETE_FORBIDDEN", "Artifact 删除必须绑定当前父会话的删除作业。", 403);
      }
      return { kind: "parent_task_deletion", actorId: logical.logicalSessionId, sessionId: session.id, workerSessionId: task.id, projectId: task.project_id,
        operationId: operation.operationId, artifactIds: operation.input.target?.artifactIds ?? [] };
  }

  workerSessionDisposalPlanDatabase(contextInput, workerSessionIdValue, disposition) {
    const context = this.context(contextInput);
    const workerSessionId = requiredText(workerSessionIdValue, "workerSessionId");
    const allowed = ["local_user", "platform_admin"].includes(context.kind)
      || context.kind === "parent_task_deletion" && context.workerSessionId === workerSessionId
      || context.kind === "child_delivery" && context.childWorkerSessionId === workerSessionId && disposition === "retain";
    if (!allowed) throw artifactError("TASK_DELETE_FORBIDDEN", "当前会话无法处置这组成果文件。", 403);
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task || task.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Task not found for Artifact disposal.", 404);
    }
    if (!["delete", "project", "retain"].includes(disposition)) {
      throw artifactError("TASK_ARTIFACT_DISPOSITION_INVALID", `Unsupported Artifact disposition: ${disposition}`, 400);
    }
    const artifacts = this.store.listWorkerSessionDeletionBlockingAssociations(workerSessionId).artifacts
      .map(item => this.store.getArtifact(item.artifactId))
      .filter(artifact => task.legacy_session_id && artifact?.boundSessionId === task.legacy_session_id
        && artifact.scope === "session" && artifact.visibility === "session_private" && artifact.projectId === context.projectId
        && (context.kind !== "parent_task_deletion" || context.artifactIds.includes(artifact.artifactId)));
    return { workerSessionId, disposition, artifacts };
  }

  commitWorkerSessionDisposalDatabase(contextInput, workerSessionId, disposition) {
    const plan = this.workerSessionDisposalPlanDatabase(contextInput, workerSessionId, disposition), context = this.context(contextInput);
    if (disposition === "project") throw new TypeError("Ownership relocation requires its file phases.");
    if (disposition === "delete") for (const artifact of plan.artifacts) {
      const updated = this.store.updateArtifact(artifact.artifactId, { status: "revoked", boundSessionId: null, updatedAt: this.clock() });
      this.#indexArtifact(updated); this.#audit(context, artifact.artifactId, "artifact.revoked", { reason: "task_deleted", workerSessionId });
    }
    return { disposition, artifactIds: plan.artifacts.map(value => value.artifactId) };
  }

  async disposeBoundArtifactsForWorkerSessionDeletion(contextInput, workerSessionIdValue, disposition) {
    const { workerSessionId, artifacts } = this.workerSessionDisposalPlanDatabase(contextInput, workerSessionIdValue, disposition);
    const context = this.context(contextInput);
    if (disposition === "retain") {
      return { disposition, artifactIds: artifacts.map((artifact) => artifact.artifactId) };
    }
    const updated = [];
    for (const artifact of artifacts) {
      const patch = disposition === "delete"
        ? { status: "revoked", boundSessionId: null, updatedAt: this.clock() }
        : {
            visibility: "project_private", scope: "project",
            boundSessionId: null, updatedAt: this.clock()
          };
      if (disposition === "project") await this.transferOwnership(contextInput, artifact.artifactId, {
        scope: "project", expectedResourceVersion: artifact.resourceVersion,
        idempotencyKey: `task-deletion:${workerSessionId}:${artifact.artifactId}:${artifact.resourceVersion}`
      });
      const next = disposition === "project" ? this.store.getArtifact(artifact.artifactId)
        : this.store.updateArtifact(artifact.artifactId, patch);
      this.#indexArtifact(next);
      this.#audit(context, artifact.artifactId,
        disposition === "delete" ? "artifact.revoked" : "artifact.moved_to_project",
        { reason: "task_deleted", workerSessionId });
      updated.push(artifact.artifactId);
    }
    return { disposition, artifactIds: updated };
  }

  acknowledgePendingReference(contextInput, referenceId) {
    const context = this.context(contextInput);
    const reference = this.store.getArtifactReference(requiredText(referenceId, "referenceId"));
    if (!reference || reference.projectId !== context.projectId) throw artifactError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
    this.#assertCanManageReference(context, reference);
    if (!reference.sessionId || reference.revokedAt) throw artifactError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
    if (!reference.pendingVersion) return reference;
    const target = this.store.records.artifact.referenceTarget(reference.sessionId, { projection: true });
    if (!target || target.projectId !== context.projectId)
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "The reference has no active Session projection.", 403);
    const updated = this.store.updateArtifactReference(reference.referenceId, {
      pinnedVersion: reference.pendingVersion, pinnedHash: reference.pendingHash,
      pendingVersion: null
    });
    this.#audit(context, reference.artifactId, "artifact.reference_update_acknowledged", { referenceId }, reference.pinnedVersion, updated.pinnedVersion);
    return updated;
  }

  indexForSession(session) {
    return buildArtifactContextIndex({ store: this.store, session });
  }

  // A lost reply may be retried after the temporary file has already been
  // consumed. Never return a historical receipt without checking live access.
  replayStageDatabase(input, result, descriptor) {
    const context = this.context(input);
    const id = result.artifactId ?? result.artifact.artifactId;
    const artifact = this.#readableArtifact(context, id);
    const number = result.version?.version ?? result.pinnedVersion ?? 1;
    const version = this.store.getArtifactVersion(id, number);
    const reference = result.referenceId && this.store.getArtifactAuthorizationRecords(id, result.referenceId, number)?.reference;
    if (!version?.storageKey || descriptor.byteLength !== version.byteLength ||
        (result.referenceId && (!reference || reference.revokedAt || reference.pinnedVersion !== number ||
          reference.sessionId !== context.sessionId))) {
      throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "The delivered version is no longer accessible.", 409);
    }
    const current = this.present(artifact);
    if (result.artifact) return { ...result, artifact: current, version: { ...version, contentHash: descriptor.contentHash },
      ...(reference && { reference }), idempotentReplay: true };
    return { ...result, ...current, idempotentReplay: true };
  }

  present(artifact) {
    if (!artifact) return null;
    return {
      ...artifact,
      versions: this.store.listArtifactVersions(artifact.artifactId),
      references: this.store.listArtifactReferences({ artifactId: artifact.artifactId, includeRevoked: true }),
      audit: this.store.listArtifactAudit(artifact.projectId, artifact.artifactId, 100)
    };
  }

  fileAccessDatabase(contextInput, artifactId, input, kind) {
    if (!["download", "export", "materialize", "promote", "localFile"].includes(kind)) throw new TypeError("Unknown file operation.");
    const context = ["localFile", "export"].includes(kind) ? this.#pinnedReadContext(contextInput) : this.context(contextInput);
    if (kind === "download" && (context.kind !== "local_user" || input.confirmed !== true)) throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Explicit user export required.", 403);
    if (kind === "export") {
      this.#assertManager(context);
      if (input.confirmed !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Export requires explicit confirmation.", 409);
    }
    let artifact, version, authorization = null;
    if (["localFile", "export"].includes(kind) || input.referenceId != null) {
      ({ artifact, version } = this.referenceAuthorizer.authorize(context, { artifactId, version: input.version,
        contentHash: input.contentHash, referenceId: input.referenceId }));
    } else {
      artifact = this.#readableArtifact(context, artifactId);
      version = this.store.getArtifactVersion(artifactId, input.version);
      if (!version) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "An exact immutable Artifact version is required.", 409);
    }
    if (kind === "download" && input.expectedRevision !== artifact.resourceVersion)
      throw artifactError("RESOURCE_REVISION_CONFLICT", "Refresh this resource before exporting.", 409);
    if (kind !== "localFile" && !version.storageKey) throw artifactError("ARTIFACT_MATERIALIZE_UNAVAILABLE", "Artifact has no stored content.", 409);
    if (["materialize", "promote"].includes(kind) && version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_EXPORT_LIMIT", "File operation is limited to 16 MiB.", 413);
    if (kind === "promote") authorization = authorizeArtifactPromotion({ store: this.store, sessionId: context.sessionId,
      currentTurnId: contextInput.turnExecutionId, eventId: input.eventId, sequence: input.sequence, path: input.path });
    const session = context.sessionId ? this.store.getSession(context.sessionId) : null;
    return { context: { ...context, revalidateUser: undefined }, artifact, version, authorization,
      cwd: session?.external?.cwd ?? null,
      projectRoots: kind === "export" ? [...this.store.listWorkspaces().filter(value => value.location?.transport !== "ssh")
        .map(value => value.canonicalRootPath ?? value.rootPath), session?.external?.cwd].filter(Boolean) : [],
      repositories: kind === "localFile" && !version.storageKey ? this.store.listGitRepositories().map(value => value.path) : [] };
  }

  commitFileAccessDatabase(context, id, input, kind, details) {
    const plan = this.fileAccessDatabase(context, id, input, kind);
    const actions = { download: "artifact.user_downloaded", export: "artifact.exported", materialize: "artifact.materialized", promote: "artifact.promoted_to_repository" };
    const action = actions[kind];
    if (!action) throw new TypeError("Unsupported file receipt.");
    let promotionId = null;
    if (kind === "promote") {
      promotionId = `artifact_promotion:${this.idFactory()}`;
      this.store.records.artifact.recordPromotion({
        promotionId,
        repositoryPath: details.repositoryPath,
        path: details.path,
        artifactId: id,
        version: plan.version.version,
        contentHash: details.contentHash,
        sessionId: plan.context.sessionId,
        result: JSON.stringify(plan.authorization),
        createdAt: this.clock()
      });
    }
    this.#audit(plan.context, id, action, { ...details, ...(promotionId ? { promotionId, authorization: plan.authorization } : {}) }, plan.version.version, plan.version.version);
    return { promotionId, auditAction: action };
  }

  async verifyIntegrity(artifactId) {
    const artifact = this.store.getArtifact(artifactId);
    if (!artifact) throw artifactError("ARTIFACT_NOT_FOUND", "Artifact not found.", 404);
    const results = [];
    for (const version of this.store.listArtifactVersions(artifactId)) {
      if (!version.storageKey) { results.push({ version: version.version, ok: true, repositoryTracked: true }); continue; }
      try {
        const buffer = await readFile(this.#safeStoragePath(version.storageKey));
        results.push({ version: version.version, ok: buffer.byteLength === version.byteLength });
      } catch (error) {
        results.push({ version: version.version, ok: false, error: error.code ?? error.message });
      }
    }
    return { artifactId, ok: results.every((item) => item.ok), versions: results };
  }

  // Called only behind the authenticated, exact-message resource route. This
  // is a read-only preview, not an export or an Agent ownership mutation.
  messageImageDatabase({ sessionId, logicalSessionId, projectId, bindingId, routingVersion,
    artifactId, version, referenceId, contentHash, messageCreatedAt, forSubmission }) {
    const unavailable = () => { throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Message image is unavailable.", 404); };
    let selected;
    if (referenceId != null) {
      if (!sessionId || !version || !contentHash) unavailable();
      try {
        const imageViewer = { sessionId, logicalSessionId, projectId, bindingId, routingVersion, forSubmission };
        const authorized = this.referenceAuthorizer.authorize({ imageViewer }, { artifactId, referenceId, version, contentHash });
        if (authorized.reference.versionPolicy !== "fixed") unavailable();
        selected = authorized.version;
      } catch { unavailable(); }
    } else {
      const session = this.store.getSession(sessionId);
      if (!session || session.deletedAt || session.shadowOwnerSessionId || session.sessionPurpose === "coordinationShadow"
          || (logicalSessionId && session.logicalSessionId !== logicalSessionId)
          || (projectId !== undefined && projectId !== session.projectId) || forSubmission) unavailable();
      if (session.sessionKind === "worker") {
        const worker = session.workerSessionId && this.store.getWorkerSession(session.workerSessionId);
        if (!worker || worker.legacy_session_id !== session.id || worker.project_id !== session.projectId
            || worker.role_id !== session.agentId || worker.deleted_at || worker.deletion_status) unavailable();
      }
      const context = { kind: session.sessionKind, sessionId: session.id, productSessionId: session.id,
        logicalSessionId: session.logicalSessionId, projectId: session.projectId, workerSessionId: session.workerSessionId };
      const artifact = this.store.getArtifact(artifactId);
      if (!artifact || artifact.status === "revoked" || artifact.projectId !== context.projectId) unavailable();
      if (version == null) {
        // A legacy link selects the version available when it was written.
        if (!messageCreatedAt || !Number.isFinite(Date.parse(messageCreatedAt)))
          throw artifactError("MESSAGE_IMAGE_VERSION_REQUIRED", "Image version is unavailable.", 404);
        version = this.store.records.artifact.versionAt(artifactId, messageCreatedAt)?.version;
      }
      if (!this.#canRead(context, artifact)) {
        const grant = this.#matchingReferences(context, artifact).find(ref =>
          ref.versionPolicy === "fixed" && ref.pinnedVersion === version);
        if (!grant) unavailable();
        try {
          selected = this.referenceAuthorizer.authorize({ imageViewer: { sessionId, logicalSessionId, projectId, bindingId, routingVersion } },
            { artifactId, referenceId: grant.referenceId, version, contentHash }).version;
        } catch { unavailable(); }
      } else selected = version == null ? null : this.store.getArtifactVersion(artifactId, version);
    }
    if (!selected?.storageKey || selected.byteLength <= 0 || selected.byteLength > 16 * 1024 * 1024
        || !["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/svg+xml"].includes(selected.mimeType)
        || (referenceId != null && selected.mimeType === "image/svg+xml")) unavailable();
    checkedArtifactHash(contentHash, selected.contentHash);
    return { version: selected };
  }

  async readMessageImage(input) {
    const { version } = this.messageImageDatabase(input);
    const path = this.#safeStoragePath(version.storageKey);
    const bytes = await readFile(path);
    const contentHash = verifyArtifactBytes(bytes, version.contentHash, input.contentHash);
    const current = this.messageImageDatabase({ ...input, version: version.version });
    if (current.version.storageKey !== version.storageKey || bytes.length !== version.byteLength)
      throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Image changed during read.", 409);
    const image = messageImageBytes(bytes, version.mimeType);
    return { ...image, fileName: "image." + (image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.split("/")[1]),
      artifactId: input.artifactId, version: version.version, referenceId: input.referenceId, contentHash, ...(input.forProvider && { path }) };
  }

  async downloadForUser(contextInput, artifactId, input = {}) {
    const { artifact, version } = this.fileAccessDatabase(contextInput, artifactId, input, "download");
    if ((this.userDownloads ?? 0) >= 2) throw artifactError("ARTIFACT_EXPORT_LIMIT", "Export limit exceeded.", 413);
    this.userDownloads = (this.userDownloads ?? 0) + 1;
    try {
      const result = await readDownloadChunk(this.#safeStoragePath(version.storageKey), { artifact, version }, input);
      if (result.nextOffset == null) this.commitFileAccessDatabase(contextInput, artifactId, input, "download",
        { contentHash: result.contentHash, byteLength: result.totalBytes });
      else this.fileAccessDatabase(contextInput, artifactId, input, "download");
      return result;
    } finally { this.userDownloads -= 1; }
  }

  async #assertExportOutsideProject(context, destinationPath) {
    const session = context.sessionId ? this.store.getSession(context.sessionId) : null;
    const projectRoots = [...this.store.listWorkspaces().filter(workspace => workspace.location?.transport !== "ssh").map(workspace => workspace.canonicalRootPath ?? workspace.rootPath), session?.external?.cwd];
    await assertArtifactExportOutsideProjects({ destinationPath, projectRoots });
  }

  async exportArtifact(contextInput, artifactId, input = {}) {
    const context = this.#pinnedReadContext(contextInput);
    this.#assertManager(context);
    if (input.confirmed !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Export requires explicit confirmation.", 409);
    const authorized = this.referenceAuthorizer.authorize(context, {
      artifactId,
      version: input.version,
      contentHash: input.contentHash,
      referenceId: input.referenceId
    });
    const { artifact, version } = authorized;
    if (!version?.storageKey) throw artifactError("ARTIFACT_EXPORT_UNAVAILABLE", "This Artifact has no private content to export.", 400);
    const destination = resolve(requiredText(input.destinationPath, "destinationPath"));
    await this.#assertExportOutsideProject(context, destination);
    const buffer = await readFile(this.#safeStoragePath(version.storageKey));
    const contentHash = verifyArtifactBytes(buffer, authorized.contentHash);
    await mkdir(dirname(destination), { recursive: true });
    await this.#assertExportOutsideProject(context, destination);
    try {
      await access(destination, constants.F_OK);
      if (input.confirmedOverwrite !== true) throw artifactError("ARTIFACT_EXPORT_EXISTS", "Export destination exists; overwrite requires explicit confirmation.", 409);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const temp = `${destination}.corptie-export-${this.idFactory()}.tmp`;
    await writeFile(temp, buffer, { mode: 0o600, flag: "wx" });
    const handle = await open(temp, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    try {
      this.referenceAuthorizer.authorize(this.#pinnedReadContext(contextInput), {
        artifactId, referenceId: input.referenceId, version: version.version, contentHash
      });
      await rename(temp, destination);
    } catch (error) { await unlink(temp).catch(() => {}); throw error; }
    this.#audit(context, artifact.artifactId, "artifact.exported", {
      destinationPath: destination, repositoryId: null, contentHash
    }, version.version, version.version);
    return { artifactId: artifact.artifactId, referenceId: input.referenceId, version: version.version, contentHash, destinationPath: destination, repositoryWrite: false };
  }

  async promoteToRepository(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const authorize = () => authorizeArtifactPromotion({ store: this.store, sessionId: context.sessionId,
      currentTurnId: contextInput.turnExecutionId, eventId: input.eventId, sequence: input.sequence,
      path: input.path });
    authorize();
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.store.getArtifactVersion(artifactId, input.version);
    if (!version?.storageKey) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Promotion requires an exact stored Artifact version/hash.", 409);
    }
    if (version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_PROMOTION_TOO_LARGE", "Promotion is limited to 16 MiB.", 413);
    const content = await readFile(this.#safeStoragePath(version.storageKey));
    const promotedHash = sha256(content);
    const current = this.context(contextInput);
    this.#readableArtifact(current, artifactId);
    const authorization = authorize();
    const session = this.store.getSession(current.sessionId);
    this.context(contextInput);
    this.#readableArtifact(current, artifactId);
    authorize();
    const destination = await publishArtifactRepositoryFile({ cwd: session?.external?.cwd, path: input.path, content });
    const promotionId = `artifact_promotion:${this.idFactory()}`;
    // Only a completed file publication earns commit evidence. A DB failure
    // leaves an unapproved file, never a permission to commit it.
    this.store.runInTransaction(() => {
      this.store.records.artifact.recordPromotion({
        promotionId,
        repositoryPath: destination.repositoryPath,
        path: destination.path,
        artifactId,
        version: version.version,
        contentHash: promotedHash,
        sessionId: current.sessionId,
        result: JSON.stringify(authorization),
        createdAt: this.clock()
      });
      this.#audit(current, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, ...destination, contentHash: promotedHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: promotedHash,
      ...destination, staged: false, committed: false, auditAction: "artifact.promoted_to_repository" };
  }

  existingPromotionPlanDatabase(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    if (context.kind !== "local_user") {
      throw artifactError("ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", "A direct local-user decision is required.", 403);
    }
    const path = requiredText(input.path, "path");
    if (!/\.md$/iu.test(path) || path.startsWith("/") || path.includes("\\") || /[\0\r\n]/u.test(path)
      || path.split("/").some((part) => !part || part === "." || part === ".." || [".git", ".corptie"].includes(part.toLowerCase()))) {
      throw artifactError("ARTIFACT_PATH_INVALID", "Unsafe repository target.", 400);
    }
    const decisionId = requiredText(input.decisionId, "decisionId");
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.store.getArtifactVersion(artifactId, input.version);
    if (!version?.storageKey) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Tracking approval requires an exact stored Artifact version/hash.", 409);
    }
    const stored = input.integrationJobId ? this.store.getWorktreeIntegrationJob(input.integrationJobId) : null;
    const job = stored ? { id: stored.id, status: stored.status, phase: stored.phase, repositoryId: stored.repositoryId,
      details: { commitPolicyBlocker: stored.details?.commitPolicyBlocker, plan: stored.details?.plan,
        graphExecution: stored.details?.graphExecution } } : null;
    return { context: { ...context, revalidateUser: undefined }, artifact, version, job,
      jobProof: sha256(Buffer.from(JSON.stringify(job))) };
  }

  commitExistingPromotionDatabase(contextInput, artifactId, input = {}) {
    const plan = this.existingPromotionPlanDatabase(contextInput, artifactId, input);
    if (plan.jobProof !== input.jobProof) throw artifactError("ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", "Reviewed integration changed during file verification.", 409);
    const { context, artifact, version } = plan, { repositoryPath, sourceRepositoryPath, path, decisionId } = input;
    const promotionId = `artifact_promotion:worktree:${sha256(Buffer.from(decisionId, "utf8"))}`;
    const existing = this.store.records.artifact.promotionById(promotionId);
    if (existing) {
      if (existing.repository_path !== repositoryPath || existing.target_path !== path
        || existing.artifact_id !== artifactId || existing.version !== version.version
        || existing.content_hash !== input.contentHash) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "This tracking decision was already used for different content.", 409);
      }
      return { promotionId, artifactId, version: version.version, contentHash: input.contentHash,
        repositoryPath, path, staged: false, committed: false, idempotentReplay: true };
    }
    const interactionId = `worktree-commit-policy:${decisionId}`;
    const authorization = {
      source: "worktree_commit_policy_panel",
      actorId: context.actorId,
      sessionId: "local-user:macos",
      turnId: interactionId,
      eventId: interactionId,
      path,
      action: "track",
      contentHash: input.contentHash,
      ...(sourceRepositoryPath !== repositoryPath ? { sourceRepositoryPath, integrationJobId: input.integrationJobId } : {})
    };
    this.store.runInTransaction(() => {
      this.store.records.artifact.recordPromotion({
        promotionId,
        repositoryPath,
        path,
        artifactId,
        version: version.version,
        contentHash: input.contentHash,
        sessionId: authorization.sessionId,
        result: JSON.stringify(authorization),
        createdAt: this.clock()
      });
      this.#audit(context, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, repositoryPath, path, contentHash: input.contentHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: input.contentHash,
      repositoryPath, path, staged: false, committed: false, idempotentReplay: false,
      auditAction: "artifact.promoted_to_repository" };
  }

  async promoteExistingRepositoryFileFromUserDecision(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    if (context.kind !== "local_user") {
      throw artifactError("ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", "A direct local-user decision is required.", 403);
    }
    const path = requiredText(input.path, "path");
    if (!/\.md$/iu.test(path) || path.startsWith("/") || path.includes("\\") || /[\0\r\n]/u.test(path)
      || path.split("/").some((part) => !part || part === "." || part === ".." || [".git", ".corptie"].includes(part.toLowerCase()))) {
      throw artifactError("ARTIFACT_PATH_INVALID", "Unsafe repository target.", 400);
    }
    const decisionId = requiredText(input.decisionId, "decisionId");
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.store.getArtifactVersion(artifactId, input.version);
    if (!version?.storageKey) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Tracking approval requires an exact stored Artifact version/hash.", 409);
    }
    const repositoryPath = await realpath(requiredText(input.repositoryPath, "repositoryPath"));
    const sourceRepositoryPath = input.sourceRepositoryPath ? await realpath(input.sourceRepositoryPath) : repositoryPath;
    if (sourceRepositoryPath !== repositoryPath) {
      const job = this.store.getWorktreeIntegrationJob(input.integrationJobId);
      const blocker = job?.details?.commitPolicyBlocker;
      const expectedDecision = blocker && `${job.id}:${blocker.id}:${blocker.version}:${path}:track`;
      const sourceItem = job?.details?.plan?.items.find(item => item.worktreeId === blocker?.worktreeId);
      const plannedSource = blocker?.decisionPath ?? sourceItem?.path;
      if (job?.status !== "paused" || job.phase !== "awaiting_commit_policy_resolution"
        || !plannedSource || await realpath(plannedSource) !== sourceRepositoryPath
        || !blocker.files.some(file => file.path === path && file.contentHash === input.contentHash)
        || decisionId !== `${expectedDecision}:target:${repositoryPath}`
        || !(await integrationTrackingTargets(job, sourceRepositoryPath)).includes(repositoryPath)) {
        throw artifactError("ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", "The reviewed integration does not authorize this exact target.", 403);
      }
      const [sourceIdentity, targetIdentity] = await Promise.all([inspectGitWorkspace(sourceRepositoryPath), inspectGitWorkspace(repositoryPath)]);
      if (sourceIdentity.repositoryId !== targetIdentity.repositoryId || sourceIdentity.repositoryId !== job.repositoryId) {
        throw artifactError("ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", "Tracking consent cannot cross repositories.", 403);
      }
    }
    const destination = resolve(repositoryPath, path);
    const relation = relative(repositoryPath, destination);
    if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
      throw artifactError("ARTIFACT_PATH_INVALID", "The Markdown file is outside the repository.", 400);
    }
    const actualPath = await realpath(resolve(sourceRepositoryPath, path));
    const actualRelation = relative(sourceRepositoryPath, actualPath);
    if (actualRelation === ".." || actualRelation.startsWith(`..${sep}`) || isAbsolute(actualRelation)) {
      throw artifactError("ARTIFACT_PATH_INVALID", "The Markdown file resolves outside the repository.", 400);
    }
    const [storedContent, repositoryContent] = await Promise.all([
      readFile(this.#safeStoragePath(version.storageKey)),
      readFile(actualPath)
    ]);
    if (sha256(storedContent) !== input.contentHash
      || sha256(repositoryContent) !== input.contentHash) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "The repository file no longer matches the approved Artifact version.", 409);
    }
    const promotionId = `artifact_promotion:worktree:${sha256(Buffer.from(decisionId, "utf8"))}`;
    const existing = this.store.records.artifact.promotionById(promotionId);
    if (existing) {
      if (existing.repository_path !== repositoryPath || existing.target_path !== path
        || existing.artifact_id !== artifactId || existing.version !== version.version
        || existing.content_hash !== input.contentHash) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "This tracking decision was already used for different content.", 409);
      }
      return { promotionId, artifactId, version: version.version, contentHash: input.contentHash,
        repositoryPath, path, staged: false, committed: false, idempotentReplay: true };
    }
    const interactionId = `worktree-commit-policy:${decisionId}`;
    const authorization = {
      source: "worktree_commit_policy_panel",
      actorId: context.actorId,
      sessionId: "local-user:macos",
      turnId: interactionId,
      eventId: interactionId,
      path,
      action: "track",
      contentHash: input.contentHash,
      ...(sourceRepositoryPath !== repositoryPath ? { sourceRepositoryPath, integrationJobId: input.integrationJobId } : {})
    };
    this.store.runInTransaction(() => {
      this.store.records.artifact.recordPromotion({
        promotionId,
        repositoryPath,
        path,
        artifactId,
        version: version.version,
        contentHash: input.contentHash,
        sessionId: authorization.sessionId,
        result: JSON.stringify(authorization),
        createdAt: this.clock()
      });
      this.#audit(context, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, repositoryPath, path, contentHash: input.contentHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: input.contentHash,
      repositoryPath, path, staged: false, committed: false, idempotentReplay: false,
      auditAction: "artifact.promoted_to_repository" };
  }

  verifyRepositoryPromotion({ repositoryPath, path, contentHash }) {
    const rows = this.store.records.artifact.promotionsForContent(repositoryPath, path, contentHash);
    return rows.some(row => {
      const artifact = this.store.getArtifact(row.artifact_id);
      const version = this.store.getArtifactVersion(row.artifact_id, row.version);
      return artifact?.status === "active" && Boolean(version)
        && (() => { const evidence = JSON.parse(row.authorization_json); return Boolean(evidence.eventId && evidence.sessionId && evidence.turnId && evidence.path === path); })();
    });
  }

  async materialize(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#readableArtifact(context, artifactId);
    const versionNumber = boundedInteger(input.version, 1, Number.MAX_SAFE_INTEGER, null, "version");
    const version = this.store.getArtifactVersion(artifactId, versionNumber);
    if (!version) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "An exact immutable Artifact version and SHA-256 are required.", 409);
    }
    if (!version.storageKey) throw artifactError("ARTIFACT_MATERIALIZE_UNAVAILABLE", "Artifact has no stored content.", 409);
    if (version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_MATERIALIZE_TOO_LARGE", "Materialization is limited to 16 MiB.", 413);
    const buffer = await readFile(this.#safeStoragePath(version.storageKey));
    const current = this.context(contextInput);
    this.#readableArtifact(current, artifactId);
    const session = current.sessionId ? this.store.getSession(current.sessionId) : null;
    const receipt = await materializeArtifactBytes({ cwd: session?.external?.cwd, relativePath: input.path, content: buffer });
    this.#audit(current, artifact.artifactId, "artifact.materialized", { ...receipt }, versionNumber, versionNumber);
    return { artifactId, version: versionNumber, ...receipt, auditAction: "artifact.materialized" };
  }

  async localFile(contextInput, artifactId, input = {}) {
    const context = this.#pinnedReadContext(contextInput);
    const authorized = this.referenceAuthorizer.authorize(context, {
      artifactId,
      version: input.version,
      contentHash: input.contentHash,
      referenceId: input.referenceId
    });
    const { artifact } = authorized;
    let { version } = authorized;
    if (version.storageKey) version = await this.#ensureStoredFilename(artifact, version);

    let path;
    if (version.storageKey) {
      path = this.#safeStoragePath(version.storageKey);
    } else {
      const locator = requiredText(artifact.repositoryLocator, "repositoryLocator");
      const candidates = isAbsolute(locator)
        ? [resolve(locator)]
        : this.store.listGitRepositories().map((repository) => {
            const root = resolve(repository.path);
            const candidate = resolve(root, locator);
            return candidate === root || candidate.startsWith(`${root}/`) ? candidate : null;
          }).filter(Boolean);
      path = await firstExistingFileCandidate(candidates);
      if (!path) {
        throw artifactError(
          "ARTIFACT_LOCAL_FILE_NOT_FOUND",
          "The Artifact's local file does not exist or its repository location is unavailable.",
          404
        );
      }
    }

    let info;
    try {
      info = await stat(path);
      if (!info.isFile()) {
        throw artifactError("ARTIFACT_LOCAL_FILE_NOT_FILE", "The Artifact's local path is not a regular file.", 400);
      }
      await access(path, constants.R_OK);
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM") {
        throw artifactError("ARTIFACT_LOCAL_FILE_PERMISSION_DENIED", "Corptie does not have permission to open this Artifact file.", 403);
      }
      if (error.code === "ENOENT") {
        throw artifactError("ARTIFACT_LOCAL_FILE_NOT_FOUND", "The Artifact's local file no longer exists.", 404);
      }
      throw error;
    }
    const contentHash = await verifyArtifactFile(path, authorized.contentHash);
    const current = this.referenceAuthorizer.authorize(this.#pinnedReadContext(contextInput), {
      artifactId, referenceId: input.referenceId, version: version.version, contentHash
    });
    if (current.authorizationRevision !== authorized.authorizationRevision || current.version.storageKey !== version.storageKey)
      throw artifactError("ARTIFACT_READ_CONCURRENT_UPDATE", "Artifact location changed.", 409);
    return {
      artifactId: artifact.artifactId, referenceId: input.referenceId, contentHash,
      version: version.version,
      path,
      suggestedFilename: artifactSuggestedFilename(artifact.title, version.mimeType),
      mimeType: version.mimeType
    };
  }

  backupScopeDatabase(contextInput, input = {}) {
    const context = this.context(contextInput); this.#assertManager(context);
    if (input.confirmed !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Backup/restore requires explicit confirmation.", 409);
    const session = context.sessionId ? this.store.getSession(context.sessionId) : null;
    return { context: { ...context, revalidateUser: undefined }, environment: this.store.settings().environment,
      projectRoots: [...this.store.listWorkspaces().filter(value => value.location?.transport !== "ssh")
        .map(value => value.canonicalRootPath ?? value.rootPath), session?.external?.cwd].filter(Boolean) };
  }

  assertBackupArtifact(context, artifact) {
    if (!this.#canManageArtifact(context, artifact))
      throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Session cannot back up or restore this Artifact.", 403);
  }

  restoreReferencesDatabase(context, entry) {
    if (!entry.references?.length) return;
    // Revocations survive a lost projection. Never expose a restored
    // reference between insertion and recording its revocation.
    this.store.runInTransaction(() => {
      for (const reference of entry.references) {
        if (this.store.getArtifactReference(reference.referenceId)) continue;
        if (reference.projectId !== context.projectId || reference.artifactId !== entry.artifact.artifactId) continue;
        const version = entry.versions.find(value => value.version === reference.pinnedVersion);
        if (!version || (reference.pinnedHash != null && reference.pinnedHash !== version.contentHash)) continue;
        if (reference.revokedAt) {
          if (reference.sessionId && !this.store.records.artifact.revokedTargetInProject(reference.sessionId, context.projectId)) continue;
        } else {
          if (!reference.sessionId) continue;
          const target = this.store.records.artifact.referenceTarget(reference.sessionId, { projection: true });
          if (!target || target.projectId !== context.projectId) continue;
        }
        const created = this.store.createArtifactReference({
          ...reference, actorId: context.actorId, authorizedAt: reference.authorizedAt ?? this.clock()
        });
        if (reference.revokedAt) this.store.updateArtifactReference(created.referenceId, {
          revokedAt: reference.revokedAt, revokedByActorId: reference.revokedByActorId ?? context.actorId,
          revocationReason: reference.revocationReason ?? "Restored revoked reference"
        });
      }
    });
  }

  restoreEntryAuthorityDatabase(contextInput, input, entry) {
    const { context } = this.backupScopeDatabase(contextInput, input), artifact = entry?.artifact;
    if (!artifact || artifact.projectId !== context.projectId || !Array.isArray(entry.versions) || entry.versions.length > 256) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Invalid backup entry.", 400);
    enumValue(artifact.visibility, VISIBILITIES, "ARTIFACT_VISIBILITY_INVALID");
    artifactScope(artifact.visibility, artifact.scope); this.#validateBinding(context.projectId, artifact.visibility, artifact);
    const current = this.store.getArtifact(artifact.artifactId);
    if (current && current.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact belongs to another Project.", 403);
    this.assertBackupArtifact(context, artifact);
    if (current) this.assertBackupArtifact(context, current);
    for (const version of entry.versions) {
      if (!Number.isSafeInteger(version.version) || version.version < 1 || (version.backupPath && !/^[a-f0-9]{64}$/.test(version.contentHash))
        || !Number.isSafeInteger(version.byteLength) || version.byteLength < 0) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Invalid immutable backup version.", 400);
      const existing = this.store.getArtifactVersion(artifact.artifactId, version.version);
      if (existing && (existing.byteLength !== version.byteLength)) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup conflicts with an immutable revision.", 409);
    }
    for (const reference of entry.references ?? []) {
      const target = reference.sessionId && this.store.getSession(reference.sessionId);
      if (target && (target.projectId ?? target.project_id ?? null) !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Reference belongs to another Project.", 403);
    }
    return { context, current };
  }

  recordBackupDatabase(contextInput, input, action, details) {
    const { context } = this.backupScopeDatabase(contextInput, input);
    if (!["artifact.backup_created", "artifact.backup_restored"].includes(action)) throw new TypeError("Invalid backup action.");
    this.store.appendArtifactAudit({ auditId: `artifact_audit:${this.idFactory()}`, artifactId: null, projectId: context.projectId,
      action, actorId: context.actorId, sessionId: context.sessionId, details, createdAt: this.clock() });
    return true;
  }

  async backupProject(contextInput, input = {}) {
    const context = this.context(contextInput);
    this.#assertManager(context);
    if (input.confirmed !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Backup requires explicit confirmation.", 409);
    const destination = resolve(requiredText(input.destinationPath, "destinationPath"));
    await this.#assertExportOutsideProject(context, destination);
    // A full backup must check even records excluded from the project browser.
    const artifacts = this.store.listArtifactsByProject(context.projectId, { includeRevoked: true, forBackup: true });
    for (const artifact of artifacts) this.assertBackupArtifact(context, artifact);
    await mkdir(destination, { recursive: false, mode: 0o700 });
    const manifest = {
      format: PROJECT_BACKUP_FORMAT, projectId: context.projectId,
      environment: this.store.settings().environment, createdAt: this.clock(), artifacts: [],
      storageDirectories: artifactStorageDirectorySnapshots(this.store, artifacts)
    };
    try {
      for (const artifact of artifacts) {
        const versions = this.store.listArtifactVersions(artifact.artifactId);
        const backupVersions = [];
        for (const version of versions) {
          let relativePath = null;
          if (version.storageKey) {
            const buffer = await readFile(this.#safeStoragePath(version.storageKey));
            version.contentHash = sha256(buffer);
            version.byteLength = buffer.length;
            relativePath = join("objects", artifact.artifactId.replaceAll(":", "_"), `v${version.version}.bin`);
            const output = resolve(destination, relativePath);
            await mkdir(dirname(output), { recursive: true, mode: 0o700 });
            await writeFile(output, buffer, { mode: 0o600, flag: "wx" });
          }
          backupVersions.push({ ...version, storageKey: null, backupPath: relativePath,
            storedFilename: version.storageKey ? basename(version.storageKey) : null });
        }
        manifest.artifacts.push({
          artifact, versions: backupVersions,
          references: this.store.listArtifactReferences({ artifactId: artifact.artifactId, includeRevoked: true })
        });
      }
      await writeFile(join(destination, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: "wx" });
      this.store.appendArtifactAudit({
        auditId: `artifact_audit:${this.idFactory()}`, artifactId: null, projectId: context.projectId,
        action: "artifact.backup_created", actorId: context.actorId, sessionId: context.sessionId,
        details: { destinationPath: destination, artifactCount: artifacts.length }, createdAt: this.clock()
      });
      return { destinationPath: destination, artifactCount: artifacts.length, format: manifest.format };
    } catch (error) {
      throw artifactError(error.code ?? "ARTIFACT_BACKUP_FAILED", `Artifact backup failed without reporting success: ${error.message}`, error.statusCode ?? 500);
    }
  }

  async restoreProject(contextInput, input = {}) {
    const context = this.context(contextInput);
    this.#assertManager(context);
    if (input.confirmed !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Restore requires explicit confirmation.", 409);
    const source = resolve(requiredText(input.sourcePath, "sourcePath"));
    const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
    if (manifest?.format !== PROJECT_BACKUP_FORMAT) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Unsupported Artifact backup format.", 400);
    if (manifest.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Backup belongs to another Project; restore will not widen access.", 403);
    const verified = [];
    for (const entry of manifest.artifacts ?? []) {
      if (entry.artifact?.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Backup contains a cross-Project Artifact.", 403);
      const existing = this.store.getArtifact(entry.artifact.artifactId);
      if (existing && existing.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Stable Artifact ID already belongs to another Project.", 403);
      enumValue(entry.artifact.visibility, VISIBILITIES, "ARTIFACT_VISIBILITY_INVALID");
      artifactScope(entry.artifact.visibility, entry.artifact.scope);
      this.#validateBinding(context.projectId, entry.artifact.visibility, entry.artifact);
      this.assertBackupArtifact(context, entry.artifact);
      if (existing) this.assertBackupArtifact(context, existing);
      for (const version of entry.versions ?? []) {
        if (!version.backupPath) continue;
        const path = resolve(source, version.backupPath);
        if (!path.startsWith(`${source}/`)) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Backup content path escaped its bundle.", 400);
        const buffer = await readFile(path);
        if (version.backupPath && (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash)) {
          throw artifactError("ARTIFACT_INTEGRITY_FAILED", `Restore integrity failed for ${entry.artifact.artifactId} v${version.version}.`, 409);
        }
        verified.push({ artifactId: entry.artifact.artifactId, version: version.version, buffer });
      }
    }
    restoreArtifactStorageDirectories(this.store, manifest.storageDirectories, (manifest.artifacts ?? []).map(entry => entry.artifact));
    let restoredArtifacts = 0;
    for (const entry of manifest.artifacts ?? []) {
      const artifact = entry.artifact;
      let current = this.store.getArtifact(artifact.artifactId);
      if (current && current.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Stable Artifact ID already belongs to another Project.", 403);
      if (current) this.assertBackupArtifact(context, current);
      if (!current) {
        this.store.createArtifactMetadata({
          artifactId: artifact.artifactId, projectId: context.projectId, title: artifact.title,
          summary: artifact.summary, visibility: artifact.visibility, scope: artifact.scope,
          kind: artifact.kind, categoryPath: artifact.categoryPath, tags: artifact.tags,
          aliases: artifact.aliases, keywords: artifact.keywords,
          boundSessionId: artifact.boundSessionId, repositoryLocator: artifact.repositoryLocator,
          sourceSessionId: artifact.sourceSessionId, sourceEventId: artifact.sourceEventId,
          actorId: context.actorId, createdAt: artifact.createdAt ?? this.clock()
        });
        restoredArtifacts += 1;
        current = this.store.getArtifact(artifact.artifactId);
      }
      // A backup lists newest first. Restore superseded revisions before their
      // successors so immutable-version foreign keys remain valid in a new Store.
      for (const version of [...(entry.versions ?? [])].sort((a, b) => a.version - b.version)) {
        const item = verified.find((candidate) => candidate.artifactId === artifact.artifactId && candidate.version === version.version);
        const existingVersion = this.store.getArtifactVersion(artifact.artifactId, version.version);
        if (existingVersion) {
          if (existingVersion.byteLength !== version.byteLength) {
            throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup conflicts with an existing immutable revision.", 409);
          }
          if (item && existingVersion.storageKey) {
            let intact = false;
            try {
              const currentBuffer = await readFile(this.#safeStoragePath(existingVersion.storageKey));
              intact = currentBuffer.byteLength === existingVersion.byteLength && sha256(currentBuffer) === version.contentHash;
            } catch {}
            if (!intact) await this.#restoreExistingContent(existingVersion, item.buffer);
          }
          continue;
        }
        let prepared = null;
        if (item) prepared = await this.#prepareContent(artifact.artifactId, version.version, item.buffer, version.storedFilename ?? artifact.title, version.mimeType);
        try {
          this.store.createArtifactVersion({
            artifactId: artifact.artifactId, version: version.version, contentHash: version.contentHash,
            byteLength: version.byteLength, mimeType: version.mimeType, storageKey: prepared?.storageKey ?? null,
            sourceSessionId: version.sourceSessionId, sourceEventId: version.sourceEventId,
            supersedesVersion: version.supersedesVersion, approvalStatus: version.approvalStatus,
            actorId: version.createdByActorId ?? context.actorId, createdAt: version.createdAt ?? this.clock()
          });
          if (prepared) this.store.updateArtifactContentOperation(prepared.operationId, "completed");
        } catch (error) {
          if (prepared) await this.#rollbackPrepared(prepared, error);
          throw error;
        }
      }
      this.store.updateArtifact(artifact.artifactId, {
        currentVersion: artifact.currentVersion, approvedVersion: artifact.approvedVersion,
        status: current.status === "revoked" ? current.status : artifact.status, updatedAt: this.clock()
      });
      this.restoreReferencesDatabase(context, entry);
    }
    this.store.appendArtifactAudit({
      auditId: `artifact_audit:${this.idFactory()}`, artifactId: null, projectId: context.projectId,
      action: "artifact.backup_restored", actorId: context.actorId, sessionId: context.sessionId,
      details: { sourcePath: source, restoredArtifacts }, createdAt: this.clock()
    });
    return { sourcePath: source, restoredArtifacts, verifiedContentObjects: verified.length };
  }

  async recoverContentOperations() {
    const recovered = [];
    for (const operation of this.store.listIncompleteArtifactContentOperations()) {
      try {
      const version = this.store.getArtifactVersion(operation.artifact_id, Number(operation.version));
      const storageKey = relative(this.contentRoot, operation.final_path);
      const finalPath = this.#safeStoragePath(storageKey);
      const tempPath = this.#safeStoragePath(relative(this.contentRoot, operation.temp_path));
      if (version?.storageKey === storageKey) {
        await access(finalPath);
        await unlink(tempPath).catch(() => {});
        this.store.updateArtifactContentOperation(operation.operation_id, "completed");
        recovered.push({ operationId: operation.operation_id, action: "completed_existing_metadata" });
        continue;
      }
      await unlink(tempPath).catch(() => {});
      const referenced = this.store.records.artifact.versionUsingPath(storageKey);
      if (!referenced) await unlink(finalPath).catch(() => {});
      this.store.updateArtifactContentOperation(operation.operation_id, "rolled_back", "ARTIFACT_RECOVERED_ORPHAN");
      recovered.push({ operationId: operation.operation_id, action: "rolled_back_orphan" });
      } catch (error) {
        // Retain unreadable or unsafe paths for inspection; one damaged object
        // must not prevent unrelated Artifacts or the backend from starting.
        recovered.push({ operationId: operation.operation_id, action: "recovery_failed", errorCode: error.code ?? "ARTIFACT_RECOVERY_FAILED" });
      }
    }
    return recovered;
  }

  async auditOrphanedContent({ includeHierarchy = true } = {}) {
    const objectsRoot = join(this.contentRoot, "objects");
    const detected = [];
    for (const prefix of await readdir(objectsRoot, { withFileTypes: true })) {
      if (!prefix.isDirectory() || !/^[a-f0-9]{2}$/.test(prefix.name)) continue;
      for (const entry of await readdir(join(objectsRoot, prefix.name), { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const storageKey = join("objects", prefix.name, entry.name);
        const referenced = this.store.records.artifact.versionUsingPath(storageKey);
        if (referenced) continue;
        const path = this.#safeStoragePath(storageKey);
        const info = await stat(path);
        this.store.appendArtifactStorageAudit({
          auditId: `artifact_storage_audit:${this.idFactory()}`,
          action: "orphan_content_detected",
          storageKey,
          byteLength: info.size,
          details: { retained: true, path },
          createdAt: this.clock()
        });
        detected.push({ action: "orphan_content_detected", storageKey, byteLength: info.size });
      }
    }
    const filesRoot = join(this.contentRoot, "files");
    for (const entry of await readdir(filesRoot, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      if (!entry.isFile()) continue;
      const storageKey = join("files", entry.name);
      if (this.store.records.artifact.retainedPath(storageKey, storageKey)) continue;
      const path = this.#safeStoragePath(storageKey);
      if (this.store.records.artifact.pendingPath(path)) continue;
      const { size } = await stat(path);
      this.store.appendArtifactStorageAudit({
        auditId: `artifact_storage_audit:${this.idFactory()}`, action: "orphan_content_detected",
        storageKey, byteLength: size,
        details: { retained: true, path }, createdAt: this.clock()
      });
      detected.push({ action: "orphan_content_detected", storageKey, byteLength: size });
    }
    if (includeHierarchy) {
      const walk = async (key, depth = 0) => {
        if (depth > 16) return;
        const entries = await readdir(this.#safeStoragePath(key), { withFileTypes: true }).catch(error => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const entry of entries) {
          const child = join(key, entry.name);
          if (entry.isDirectory()) { await walk(child, depth + 1); continue; }
          if (!entry.isFile()) continue; // Do not follow symlinks or remove unknown files.
          if (this.store.records.artifact.versionUsingPath(child)) continue;
          const path = this.#safeStoragePath(child);
          if (this.store.records.artifact.pendingPath(path)) continue;
          const { size } = await stat(path);
          this.store.appendArtifactStorageAudit({
            auditId: `artifact_storage_audit:${this.idFactory()}`, action: "orphan_content_detected",
            storageKey: child, byteLength: size,
            details: { retained: true, path }, createdAt: this.clock()
          });
          detected.push({ action: "orphan_content_detected", storageKey: child, byteLength: size });
        }
      };
      for (const key of ["projects", "sessions"]) await walk(key);
    }
    return detected;
  }

  async migrateStorageLayout({ limit = 100, after = null } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw artifactError("ARTIFACT_INVALID_INPUT", "Migration batch must contain 1 to 500 versions.", 400);
    if (after && (typeof after.artifactId !== "string" || !Number.isSafeInteger(after.version))) throw artifactError("ARTIFACT_INVALID_INPUT", "Invalid migration cursor.", 400);
    const results = [];
    const rows = this.store.records.artifact.storagePage(after, limit);
    for (const row of rows) {
      const artifact = this.store.getArtifact(row.artifact_id);
      const version = this.store.getArtifactVersion(row.artifact_id, Number(row.version));
      try {
        if (!artifact || !version?.storageKey) continue;
        const desired = resolveArtifactVersionStorageKey(this.store, artifact, version.version, basename(version.storageKey));
        if (dirname(desired) === dirname(version.storageKey)) continue;
        const key = `${artifact.artifactId}:${version.version}`;
        if (this.namingOperations.has(key)) { await this.namingOperations.get(key); continue; }
        const operation = this.#renameStoredVersion(artifact, version);
        this.namingOperations.set(key, operation);
        let named;
        try { named = await operation; } finally { this.namingOperations.delete(key); }
        if (named.storageKey !== version.storageKey) results.push({
          action: "filename_migrated", artifactId: row.artifact_id, version: named.version
        });
      } catch (error) {
        // A missing or externally changed file must not prevent the entire Store
        // from starting. Keep its original record and report the failed migration.
        results.push({ action: "filename_migration_failed", artifactId: row.artifact_id,
          version: Number(row.version), errorCode: error.code ?? "ARTIFACT_STORAGE_MIGRATION_FAILED" });
      }
    }
    const last = rows.at(-1);
    return { results, done: rows.length < limit,
      nextCursor: last ? { artifactId: last.artifact_id, version: Number(last.version) } : null };
  }

  async migrateStoredFilenames(options) {
    return (await this.migrateStorageLayout(options)).results;
  }

  async #ensureStoredFilename(artifact, version) {
    // Reading is location-neutral. Neither legacy keys nor title changes cause writes.
    return version;
  }

  async #prepareRenamedVersion(artifact, version, title) {
    const oldPath = this.#safeStoragePath(version.storageKey);
    const content = await readFile(oldPath);
    return this.#prepareContent(artifact.artifactId, version.version, content, title, version.mimeType, artifact);
  }

  async relocateRetiredArtifact(...args) { return this.#runDatabaseSteps(this.relocateRetiredDatabaseSteps(...args)); }

  *relocateRetiredDatabaseSteps(id, child) {
    const artifact = this.store.getArtifact(id);
    const location = { ...artifact, scope: "project", boundSessionId: null };
    const copies = [];
    try {
      for (const version of this.store.listArtifactVersions(id)) {
        if (!version.storageKey) continue;
        const target = resolveArtifactVersionStorageKey(this.store, location, version.version, basename(version.storageKey));
        if (dirname(target) !== dirname(version.storageKey)) copies.push({ version, prepared: yield { kind: "copy", args: [location, version, artifact.title] } });
      }
      yield { kind: "commit" };
      this.store.runInTransaction(() => {
        if (this.store.getArtifact(id)?.resourceVersion !== artifact.resourceVersion) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "文件在安置期间已更新。", 409);
        for (const {version, prepared} of copies) {
          this.store.relocateArtifactVersion(id, version.version, version.storageKey, prepared.storageKey);
          this.store.updateArtifactContentOperation(prepared.operationId, "completed");
          this.store.records.artifact.enqueueRetiredFile(version.storageKey, child, version.byteLength);
        }
        this.store.records.artifact.markRelocated(id, child);
      });
    } catch (error) {
      for (const { prepared } of copies) yield { kind: "rollback", prepared, error };
      throw error;
    }
  }

  async #renameStoredVersion(...args) { return this.#runDatabaseSteps(this.renameStoredVersionDatabaseSteps(...args)); }

  *migrateVersionDatabaseSteps(artifactId, versionNumber) {
    const artifact = this.store.getArtifact(artifactId), version = this.store.getArtifactVersion(artifactId, versionNumber);
    if (!artifact || !version?.storageKey) return { skipped: true };
    const desired = resolveArtifactVersionStorageKey(this.store, artifact, version.version, artifactSuggestedFilename(artifact.title, version.mimeType));
    if (dirname(version.storageKey) === dirname(desired)) return { skipped: true };
    return yield* this.renameStoredVersionDatabaseSteps(artifact, version);
  }

  *renameStoredVersionDatabaseSteps(artifact, version) {
    const prepared = yield { kind: "copy", args: [artifact, version, artifact.title] };
    try {
      yield { kind: "commit" };
      this.store.runInTransaction(() => {
        if (this.store.getArtifact(artifact.artifactId)?.resourceVersion !== artifact.resourceVersion) {
          throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed during storage migration.", 409);
        }
        this.store.relocateArtifactVersion(artifact.artifactId, version.version, version.storageKey, prepared.storageKey);
        this.store.updateArtifactContentOperation(prepared.operationId, "completed");
        this.store.appendArtifactStorageAudit({
          auditId: `artifact_storage_audit:${this.idFactory()}`, action: "content_filename_migrated",
          storageKey: prepared.storageKey, contentHash: version.contentHash, byteLength: version.byteLength,
          details: { artifactId: artifact.artifactId, version: version.version, previousStorageKey: version.storageKey },
          createdAt: this.clock()
        });
      });
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      throw error;
    }
    // Legacy objects can be shared by multiple versions. Retire them only after
    // the final reference has moved and the verified destination is committed.
    yield { kind: "retire", version, sourceWorkerSessionId: artifact.boundSessionId && this.store.getSession(artifact.boundSessionId)?.workerSessionId };
    return this.store.getArtifactVersion(artifact.artifactId, version.version);
  }

  async #retireStoredFile(storageKey) {
    if (!this.store.records.artifact.versionUsingPath(storageKey)) {
      await unlink(this.#safeStoragePath(storageKey)).catch(() => {});
    }
  }

  #assertManager(context) {
    if (!['projectChat', 'local_user', 'platform_admin'].includes(context.kind)) {
      throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Worker Sessions cannot manage Project Artifacts.", 403);
    }
  }

  #assertActiveWorkerBinding(context) {
    if (context.kind !== "worker") return;
    const owner = this.store.records.artifact.currentWorkerBinding(context.logicalSessionId);
    if (!owner || context.archived || context.delegatedOwner
        || owner.historicalSessionId !== context.sessionId || owner.bindingId !== context.providerBindingId
        || owner.routingVersion !== context.routingVersion || (owner.workerSessionId ?? null) !== context.workerSessionId
        || owner.ownershipRevision !== context.ownershipRevision
        || owner.projectId !== context.projectId || (owner.agentId && owner.agentId !== context.actorId)
        || (context.permissionRevision && sha256(Buffer.from(owner.permissionSnapshotJson ?? "")) !== context.permissionRevision)) {
      throw artifactError("ARTIFACT_SESSION_BINDING_INVALID", "The active attachment binding changed.", 409);
    }
    return { parent_logical_session_id: owner.parentWorkerSessionId };
  }

  #assertCanManageArtifact(context, artifact) {
    if (context.archived || context.delegatedOwner)
      throw artifactError("ARTIFACT_SESSION_FORBIDDEN", "Session is read-only.", 403);
    const closing=this.store.records.artifact.closingDelivery(artifact.boundSessionId);
    if(closing && context.kind!=="parent_task_deletion" && context.childDeliveryOperationId!==closing.operation_id) throw artifactError("CHILD_DELIVERY_IN_PROGRESS","子任务正在交付，暂不允许修改其 Artifact。",409);
    if (this.#canManageArtifact(context, artifact)) return;
    if (context.kind !== "worker") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Session cannot manage Project Artifacts.", 403);
    throw artifactError(
      "ARTIFACT_READ_ONLY",
      "Artifacts owned by another Session are read-only.",
      403
    );
  }

  #canManageArtifact(context, artifact) {
    if (context.archived || context.delegatedOwner || !ARTIFACT_SCOPES.has(artifact.scope)
        || artifact.scope === "session" && !artifact.boundSessionId
        || artifact.visibility && (!VISIBILITIES.has(artifact.visibility) || artifactScope(artifact.visibility) !== artifact.scope)) return false;
    if (context.kind === "child_delivery") {
      if (artifact.projectId !== context.projectId || !context.artifactIds.includes(artifact.artifactId)
          || artifact.scope !== "session" || context.readOnlyOutputIds.includes(artifact.artifactId)) return false;
      const owner = this.store.records.artifact.referenceTarget(artifact.boundSessionId, { projection: true });
      return !!owner && [context.childWorkerSessionId, context.workerSessionId].includes(owner.workerSessionId);
    }
    if (context.inspectorOwner && artifact.scope !== "project"
        && !(artifact.scope === "session" && artifact.boundSessionId === context.inspectorOwner.historicalSessionId)) return false;
    return canManageArtifact(context, artifact, this.store, worker => this.#assertActiveWorkerBinding(worker));
  }

  #assertCanManageReference(context, reference) {
    const owner = context.inspectorOwner;
    if (owner && (reference.revokedAt || reference.sessionId !== owner.historicalSessionId))
      throw artifactError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
    if (context.archived || context.delegatedOwner)
      throw artifactError("ARTIFACT_SESSION_FORBIDDEN", "Session is read-only.", 403);
    if (["local_user", "platform_admin"].includes(context.kind)) return;
    if (reference.sessionId && reference.sessionId === context.sessionId) return;
    const artifact = this.store.getArtifact(reference.artifactId);
    if (reference.sessionId && artifact && this.#canManageArtifact(context, artifact)
        && (artifact.scope === "session" || context.kind === "projectChat")) return;
    throw artifactError("ARTIFACT_REFERENCE_READ_ONLY", "Another Session's Artifact Reference is read-only.", 403);
  }

  #sameProjectArtifact(context, artifactIdValue, logicalSessionId = null) {
    const artifact = this.store.getArtifact(requiredText(artifactIdValue, "artifactId"), logicalSessionId);
    if (!artifact) throw artifactError("ARTIFACT_NOT_FOUND", "Artifact not found.", 404);
    if (artifact.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact belongs to another Project.", 403);
    return artifact;
  }

  #readableArtifact(context, artifactId) {
    const artifact = this.store.getArtifact(requiredText(artifactId, "artifactId"));
    if (!artifact || !this.#canRead(context, artifact)) {
      throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact was not found or is not authorized for this Session.", 404);
    }
    if (artifact.status === "revoked") throw artifactError("ARTIFACT_REVOKED", "Artifact access has been revoked.", 403);
    return artifact;
  }

  #canRead(context, artifact) {
    if (context.kind === "child_delivery") return this.#canAuthorizeReference(context, artifact);
    return hasArtifactAccess(context, artifact, this.store);
  }

  #canAuthorizeReference(context, artifact) {
    if (context.kind === "child_delivery") return this.#canManageArtifact(context, artifact) ||
      (artifact.projectId === context.projectId && artifact.status === "active" && context.readOnlyOutputIds.includes(artifact.artifactId));
    if (artifact.status === "revoked") return false;
    if (!["worker", "projectChat", "local_user", "platform_admin"].includes(context.kind)) return false;
    return this.#canRead(context, artifact);
  }

  #matchingReferences(context, artifact, rows = null) {
    const references = rows ?? this.store.listArtifactReferences({ artifactId: artifact.artifactId });
    return references.filter(ref => !ref.revokedAt && ref.projectId === artifact.projectId && ref.projectId === context.projectId
      && ref.sessionId && (ref.sessionId === context.sessionId || ref.sessionId === context.delegatedOwner));
  }

  #selectedVersion(context, artifact, requestedVersion, page = null) {
    let version = requestedVersion == null ? null : boundedInteger(requestedVersion, 1, artifact.currentVersion, null, "version");
    if (context.kind === "worker") {
      const references = page?.pins ?? this.#matchingReferences(context, artifact);
      const allowed = new Set(references.map((reference) => reference.pinnedVersion));
      version ??= references[0]?.pinnedVersion ?? artifact.approvedVersion ?? artifact.currentVersion;
      if (references.length > 0 && !allowed.has(version)) {
        throw artifactError("ARTIFACT_VERSION_FORBIDDEN", "Requested version is not pinned for this Worker Session.", 403);
      }
    } else {
      version ??= artifact.approvedVersion ?? artifact.currentVersion;
    }
    return page?.versions ? page.versions.find(row => row.version === version) : this.store.getArtifactVersion(artifact.artifactId, version);
  }

  #ensureProjectScopeReadReference(context, artifact, version) {
    if (!this.#canRead(context, artifact)) {
      throw artifactError("ARTIFACT_READ_FORBIDDEN", "Artifact is not readable by this Session.", 403);
    }
    const existing = this.store.listArtifactReferences({ artifactId: artifact.artifactId })
      .find((reference) => !reference.revokedAt && !reference.sessionId
        && reference.authorizedByActorId === "system:work-scope-read"
        && reference.pinnedVersion === version.version);
    if (existing) return existing;
    const referenceId = `artifact_reference:work-scope:${sha256(Buffer.from(`${artifact.artifactId}\0${version.version}`))}`;
    const input = {
      referenceId,
      artifactId: artifact.artifactId,
      projectId: artifact.projectId,
      sessionId: null,
      relation: "research_evidence",
      required: false,
      versionPolicy: "fixed",
      pinnedVersion: version.version,
      pinnedHash: version.contentHash,
      actorId: "system:work-scope-read",
      authorizedAt: this.clock()
    };
    try { return this.store.createArtifactReference(input); }
    catch (error) {
      const raced = this.store.getArtifactReference(referenceId);
      if (raced) return raced;
      throw error;
    }
  }

  #presentForContext(context, artifact, presented = null) {
    const manageable = this.#canManageArtifact(context, artifact);
    return {
      ...(presented ?? this.present(artifact)),
      access: {
        read: this.#canRead(context, artifact),
        write: manageable,
        delete: manageable,
        manageReferences: manageable
      }
    };
  }

  #indexArtifact(artifact) {
    if (!artifact) return;
    this.store.enqueueArtifactSearchDocument({
      artifactId: artifact.artifactId,
      projectId: artifact.projectId,
      title: artifact.title,
      summary: artifact.summary,
      kind: artifact.kind,
      categoryPath: artifact.categoryPath,
      tags: artifact.tags,
      aliases: artifact.aliases,
      keywords: artifact.keywords
    });
  }

  #validateBinding(projectId, visibility, input, logicalSessionId = null) {
    const boundSessionId = optionalText(input.boundSessionId);
    if (visibility === "session_private" && !boundSessionId)
      throw artifactError("ARTIFACT_SESSION_REQUIRED", "session_private requires boundSessionId.", 400);
    if (boundSessionId) {
      const owner = this.store.records.artifact.referenceTarget(boundSessionId, { projection: true });
      if (!owner) throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Session is unavailable.", 403);
      if (owner.projectId !== projectId || logicalSessionId && owner.logicalSessionId !== logicalSessionId)
        throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "An active Session in this Project is required.", 403);
    }
    return { boundSessionId };
  }

  #advanceLatestApprovedReferences(context, artifact, version, approvalStatus) {
    if (approvalStatus !== "approved") return [];
    const affected = [];
    for (const reference of this.store.listArtifactReferences({ artifactId: artifact.artifactId, latestApproval: true })) {
      this.store.updateArtifactReference(reference.referenceId, { pendingVersion: version });
      this.#audit(context, artifact.artifactId, "artifact.reference_update_pending", { referenceId: reference.referenceId, sessionId: reference.sessionId }, reference.pinnedVersion, version);
      affected.push({ referenceId: reference.referenceId, sessionId: reference.sessionId, action: "approval_required" });
    }
    return affected;
  }

  async #runDatabaseSteps(steps) {
    let result = steps.next();
    while (!result.done) {
      const step = result.value;
      if (step.kind === "rollback") {
        await this.#rollbackPrepared(step.prepared, step.error);
        result = steps.next();
      } else if (step.kind === "commit") {
        result = steps.next();
      } else if (step.kind === "retire") {
        await this.#retireStoredFile(step.version.storageKey); result = steps.next();
      } else if (step.kind === "copy") {
        let prepared;
        try { prepared = await this.#prepareRenamedVersion(...step.args); }
        catch (error) { result = steps.throw(error); continue; }
        result = steps.next(prepared);
      } else if (step.kind === "content") {
        let prepared;
        try { prepared = await this.#prepareContent(...step.args); }
        catch (error) { result = steps.throw(error); continue; }
        result = steps.next(prepared);
      } else throw new TypeError("Unknown Artifact file phase.");
    }
    return result.value;
  }

  async #prepareContent(artifactId, version, buffer, title, mimeType, ownership = null, pinCheck = null) {
    if (pinCheck && sha256(await readFile(this.#safeStoragePath(pinCheck.storageKey))) !== pinCheck.hash)
      throw artifactError('ARTIFACT_REFERENCE_PIN_CONFLICT', 'Pinned content hash changed.', 409);
    const artifact = ownership ?? this.store.getArtifact(artifactId);
    if (!artifact) throw artifactError("ARTIFACT_NOT_FOUND", "Artifact ownership is required before preparing content.", 404);
    const filename = artifactSuggestedFilename(title, mimeType);
    const extension = /\.tar\.(?:gz|bz2|xz|zst)$/iu.exec(filename)?.[0] ?? extname(filename);
    const stem = filename.slice(0, -extension.length);
    const desired = resolveArtifactVersionStorageKey(this.store, artifact, version, filename);
    for (let number = 1; number <= 1000; number += 1) {
      const storageKey = join(dirname(desired), number === 1 ? filename : `${stem}_${number}${extension}`);
      const finalPath = await ensureArtifactStorageParent(this.contentRoot, storageKey);
      // Reserve existing names even when a user has deleted their file.
      if (this.store.records.artifact.retainedPath(storageKey, storageKey)) continue;
      const operationId = `artifact_content_operation:${this.idFactory()}`;
      const tempPath = await ensureArtifactStorageParent(this.contentRoot, join("tmp", `${operationId.replaceAll(":", "-")}.tmp`));
      this.store.createArtifactContentOperation({ operationId, artifactId, version, tempPath, finalPath, createdAt: this.clock() });
      const prepared = { operationId, storageKey, finalPath, tempPath, createdFinal: false };
      try {
        await writeFile(tempPath, buffer, { mode: 0o600, flag: "wx" });
        const handle = await open(tempPath, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
        // link publishes the fully written file atomically and refuses to replace
        // existing files or symlinks, including concurrent same-name creations.
        try { await link(tempPath, finalPath); }
        catch (error) {
          if (error.code !== "EEXIST") throw error;
          await this.#rollbackPrepared(prepared, error);
          continue;
        }
        prepared.createdFinal = true;
        await unlink(tempPath);
        this.store.updateArtifactContentOperation(operationId, "file_committed");
        return prepared;
      } catch (error) {
        await this.#rollbackPrepared(prepared, error);
        throw error;
      }
    }
    throw artifactError("ARTIFACT_STORAGE_COLLISION", "Too many occupied paths in this Artifact version.", 409);
  }

  async #rollbackPrepared(prepared, error) {
    await unlink(prepared.tempPath).catch(() => {});
    if (prepared.createdFinal) {
      const referenced = this.store.records.artifact.versionUsingPath(prepared.storageKey);
      if (!referenced) await unlink(prepared.finalPath).catch(() => {});
    }
    this.store.updateArtifactContentOperation(prepared.operationId, "rolled_back", error?.code ?? "ARTIFACT_METADATA_COMMIT_FAILED");
  }

  async #restoreExistingContent(version, buffer) {
    const finalPath = await ensureArtifactStorageParent(this.contentRoot, version.storageKey);
    const operationId = `artifact_content_operation:${this.idFactory()}`;
    const tempPath = await ensureArtifactStorageParent(this.contentRoot, join("tmp", `${operationId.replaceAll(":", "-")}.restore.tmp`));
    this.store.createArtifactContentOperation({
      operationId, artifactId: version.artifactId, version: version.version,
      contentHash: version.contentHash, tempPath, finalPath, createdAt: this.clock()
    });
    try {
      this.#safeStoragePath(version.storageKey);
      await writeFile(tempPath, buffer, { mode: 0o600, flag: "wx" });
      const handle = await open(tempPath, "r+");
      try { await handle.sync(); } finally { await handle.close(); }
      await rename(tempPath, finalPath);
      this.store.updateArtifactContentOperation(operationId, "completed");
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      this.store.updateArtifactContentOperation(operationId, "rolled_back", error.code ?? "ARTIFACT_RESTORE_FAILED");
      throw error;
    }
  }

  #safeStoragePath(storageKey) {
    return safeArtifactStoragePath(this.contentRoot, storageKey);
  }

  #pinnedReadContext(contextInput) {
    const context = this.context(contextInput, { allowCoordinationRead: contextInput.coordinationRead === true });
    if (!["local_user", "platform_admin"].includes(context.kind)) return context;
    const imageViewer = context.kind === "local_user" ? contextInput.imageViewer : null;
    const logicalSessionId = contextInput.logicalSessionId ?? `${context.kind}:${context.actorId}`;
    return {
      ...context,
      ...(imageViewer && { imageViewer }),
      productSessionId: context.sessionId,
      logicalSessionId,
      providerBindingId: contextInput.providerBindingId ?? `${context.kind}:local`,
      authorizationRevision: sha256(Buffer.from([
        context.kind, context.actorId, context.projectId, context.sessionId ?? ""
      ].join("\0")))
    };
  }

  async #readPinnedPage(version, { offset, limit, format, contentHash }) {
    return readVerifiedArtifactPage({
      path: version.storageKey ? this.#safeStoragePath(version.storageKey) : null,
      version, offset, limit, format, contentHash
    });
  }

  #recordUsage(context, artifact, version, operation, byteOffset, byteLength) {
    if (!context.sessionId) return null;
    const usageId = `artifact_usage:${this.idFactory()}`;
    this.store.recordArtifactUsage({
      usageId, artifactId: artifact.artifactId,
      version: version.version, contentHash: version.contentHash, actorId: context.actorId,
      sessionId: context.sessionId, workerSessionId: context.workerSessionId, operation,
      byteOffset, byteLength, createdAt: this.clock()
    });
    return usageId;
  }

  #audit(context, artifactId, action, details, fromVersion = null, toVersion = null) {
    this.store.appendArtifactAudit({
      auditId: `artifact_audit:${this.idFactory()}`, artifactId, projectId: context.projectId,
      action, actorId: context.actorId, sessionId: context.sessionId, workerSessionId: context.workerSessionId,
      fromVersion, toVersion, details, createdAt: this.clock()
    });
  }
}

export async function readArtifactDocumentPages({ artifact, pin }, getPage, signal) {
  const { artifactId } = artifact;
  const chunks = [], receipts = [], startOffset = pin.offset;
  let page, bytesRead = 0, limit = MAX_READ_BYTES, available = MAX_READ_BYTES;
  do {
    signal?.throwIfAborted();
    try {
      page = await getPage({ ...pin, limit, format: "text", signal });
    } catch (error) {
      // A paid full page can be replayed even when the Turn cannot fund a
      // new one. Only a definite budget refusal permits a smaller fresh page.
      if (error.code !== "ARTIFACT_TURN_READ_BUDGET_EXCEEDED" || !page || limit <= available) throw error;
      if (available < 4) break;
      limit = available;
      continue;
    }
    chunks.push(page.content);
    receipts.push(page.readReceiptId);
    bytesRead += page.range.byteLength;
    pin.offset = page.range.nextOffset;
    pin.continuationReceiptId = page.readReceiptId;
    if (page.complete) break;
    const budget = page.turnBudget;
    available = budget.uniquePagesUsed >= budget.uniquePagesLimit ? 0
      : Math.min(MAX_READ_BYTES, budget.uniqueBytesLimit - budget.uniqueBytesUsed);
    // The requested width is part of the page key. Shrinking a replay to
    // the unspent balance would charge the same text again under a new key.
    limit = page.deduplicated && receipts.length < budget.uniquePagesUsed
      ? Math.min(MAX_READ_BYTES, budget.uniqueBytesLimit - bytesRead) : available;
  } while (limit >= 4);
  return { artifactId, title: artifact.title, version: pin.version, contentHash: pin.contentHash,
    mimeType: page.mimeType, content: chunks.join(""), encoding: "utf-8", totalBytes: page.totalBytes,
    range: { offset: startOffset, byteLength: bytesRead, nextOffset: pin.offset },
    complete: page.complete, truncated: !page.complete, nextCursor: page.complete ? null : JSON.stringify(pin),
    readReceiptIds: receipts, pendingUpdate: page.pendingUpdate, turnBudget: page.turnBudget,
    ...(!page.complete ? { readBlocked: { code: "ARTIFACT_TURN_READ_BUDGET_EXCEEDED",
      message: "Only this range was read. The existing Artifact Turn read budget is exhausted; do not retry in this Turn or claim the whole document was read." } } : {}) };
}

// Path-version storage has no digest column. For a multi-page pinned read
// retain only the digest and immutable file identity, never the body or grants.
const fileDigests = new Map();
async function verifiedDigest(handle, expected, wholePage = null) {
  if (wholePage) return verifyArtifactBytes(wholePage, expected);
  const identity = async () => {
    const info = await handle.stat({ bigint: true });
    return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
  };
  const key = await identity();
  let hash = fileDigests.get(key);
  if (!hash) {
    const digest = createHash("sha256");
    const block = Buffer.allocUnsafe(65536);
    for (let position = 0; ; ) {
      const { bytesRead } = await handle.read(block, 0, block.length, position);
      if (!bytesRead) break;
      digest.update(block.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (key !== await identity()) throw artifactError("ARTIFACT_READ_CONCURRENT_UPDATE", "Artifact changed during read.", 409);
    hash = digest.digest("hex");
    if (fileDigests.size >= 64) fileDigests.delete(fileDigests.keys().next().value);
    fileDigests.set(key, hash);
  }
  return checkedArtifactHash(expected, hash);
}

// Legacy project and Chat creation receipts predate content hashes. Validate
// version one on a replay without persisting another receipt or a second file.
export async function verifyCreationReplay(result, expected, pathForKey) {
  const version = result.versions?.find(row => row.version === 1);
  if (!version?.storageKey) throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "Original content unavailable.", 409);
  try { await verifyArtifactFile(pathForKey(version.storageKey), expected); }
  catch (error) {
    if (error.code === "ARTIFACT_VERSION_HASH_MISMATCH")
      throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "The request key already identifies different content.", 409);
    throw error;
  }
}

export async function verifyArtifactFile(path, expected) {
  if (expected == null) return;
  const handle = await open(path, "r");
  try { return await verifiedDigest(handle, expected); }
  finally { await handle.close(); }
}

// Bounded frames use the authenticated resource transport (including relays).
// Each read checks the whole-file digest against the immutable file identity.
export async function readDownloadChunk(path, { artifact, version }, input) {
  const { offset, contentHash, referenceId } = input;
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset && (!contentHash || offset >= version.byteLength)))
    throw artifactError("ARTIFACT_RANGE_INVALID", "Invalid download offset or missing version hash.", 416);
  const page = await readVerifiedArtifactPage({ path, version, contentHash, offset, limit: 768 * 1024, format: "download" });
  if (page.totalBytes !== version.byteLength) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "File size changed.", 409);
  return { schemaVersion: 2, artifactId: artifact.artifactId, version: version.version, referenceId,
    contentHash: page.contentHash, offset, totalBytes: page.totalBytes, nextOffset: page.nextOffset,
    mimeType: version.mimeType, dataBase64: page.content, fileName: artifactSuggestedFilename(artifact.title, version.mimeType) };
}

export async function readVerifiedArtifactPage({ path, version, offset, limit, format, contentHash }) {
  const expected = checkedArtifactHash(contentHash, version.contentHash);
  if (!version.storageKey) {
    if (expected) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "No stored content for this pin.", 409);
    return Object.freeze({ encoding: null, content: null, byteLength: 0, nextOffset: null });
  }
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    if (!info.isFile()) throw artifactError("ARTIFACT_LOCAL_FILE_NOT_FOUND", "Artifact path is not a file.", 404);
    if (offset > info.size) throw artifactError("ARTIFACT_RANGE_INVALID", "Artifact offset exceeds total bytes.", 416);
    const requested = Math.min(limit, info.size - offset);
    const verify = Boolean(expected || format === "download" || version.mimeType?.startsWith("image/"));
    const partial = offset !== 0 || requested !== info.size;
    const stamp = verify && partial ? await handle.stat({ bigint: true }) : null;
    const buffer = Buffer.allocUnsafe(requested);
    let length = 0;
    while (length < requested) {
      const { bytesRead } = await handle.read(buffer, length, requested - length, offset + length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const totalBytes = length < requested ? offset + length : info.size;
    if (verify) {
      if (length !== requested) throw artifactError("ARTIFACT_READ_CONCURRENT_UPDATE", "File was truncated.", 409);
      contentHash = await verifiedDigest(handle, expected, partial ? null : buffer);
      if (stamp) {
        const after = await handle.stat({ bigint: true });
        if (after.ctimeNs !== stamp.ctimeNs || after.mtimeNs !== stamp.mtimeNs || after.size !== stamp.size)
          throw artifactError("ARTIFACT_READ_CONCURRENT_UPDATE", "File changed during read.", 409);
      }
    }
    if (format === "text" && length && offset + length < totalBytes) {
      // Only a partial code point at the page boundary needs another page.
      let start = length - 1;
      while (start > 0 && length - start < 4 && (buffer[start] & 0xc0) === 0x80) start--;
      const lead = buffer[start];
      const width = lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
      if (start + width > length) {
        if (start === 0) throw artifactError("ARTIFACT_RANGE_INVALID", "Text page is too small for the next code point.", 416);
        length = start;
      }
    }
    return Object.freeze({
      encoding: format === "text" ? "utf-8" : "base64",
      content: buffer.toString(format === "text" ? "utf8" : "base64", 0, length),
      byteLength: length, totalBytes, ...(contentHash && { contentHash }),
      nextOffset: offset + length < totalBytes ? offset + length : null
    });
  } catch (error) {
    if (error.code === "ENOENT") throw artifactError("ARTIFACT_CONTENT_INTEGRITY_FAILED", "Artifact content object is missing.", 409);
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function attachmentAuthorityStamp(context, target = null) {
  if (target) return sha256(Buffer.from(JSON.stringify([context.actorId, context.projectId, target.logicalSessionId,
    target.historicalSessionId, target.routingVersion, target.ownershipRevision, target.workerSessionId, target.parentWorkerSessionId])));
  if (!context.logicalSessionId) return undefined;
  return sha256(Buffer.from(JSON.stringify([context.logicalSessionId, context.sessionId, context.projectId,
    context.actorId, context.providerBindingId, context.routingVersion, context.permissionRevision, context.workerSessionId,
    ...(context.kind === "worker" ? [context.ownershipRevision] : [])])));
}

function assertAttachmentAuthority(current, stamp, target = null) {
  if (attachmentAuthorityStamp(current, target) !== stamp)
    throw artifactError("ARTIFACT_SESSION_BINDING_INVALID", "The active attachment binding changed.", 409);
}

function sha256(buffer) { return isDatabaseArtifactContent(buffer) ? buffer.contentHash : createHash("sha256").update(buffer).digest("hex"); }
function isTextMime(value) {
  const mimeType = String(value ?? "").toLowerCase();
  return mimeType.startsWith("text/")
    || ["application/json", "application/xml", "application/yaml", "application/x-yaml"].includes(mimeType)
    || mimeType.endsWith("+json") || mimeType.endsWith("+xml");
}
async function firstExistingFileCandidate(candidates) {
  for (const candidate of candidates) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM") return candidate;
      if (error.code !== "ENOENT") throw error;
    }
  }
  return null;
}
export function artifactMimeTypeForFilename(filename) {
  return mimeTypes.lookup(filename) || "application/octet-stream";
}

export function artifactSuggestedFilename(title, mimeType) {
  const type = String(mimeType ?? "").split(";", 1)[0].trim().toLowerCase();
  const extensions = mimeTypes.extensions[type];
  let filename = basename((optionalText(title) ?? "Artifact").normalize("NFKC").replaceAll("\\", "/"))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/gu, "_")
    .replace(/\p{P}/gu, character => "._-".includes(character) ? character : "_")
    .replace(/^\.+|[. ]+$/gu, "");
  if (!filename) filename = "Artifact";
  const existing = extname(filename).slice(1).toLowerCase();
  const extension = existing && Buffer.byteLength(existing) <= 32 && (!extensions || type === "application/octet-stream" || extensions.includes(existing))
    ? extname(filename) : `.${extensions?.[0] ?? "bin"}`;
  let stem = filename.endsWith(extension) ? filename.slice(0, -extension.length) : filename;
  // Leave room for the extension and a numeric collision suffix on APFS/ext4.
  while (Buffer.byteLength(stem + extension, "utf8") > 200) stem = [...stem].slice(0, -1).join("");
  return `${stem || "Artifact"}${extension}`;
}

function contentBuffer(value) {
  if (isDatabaseArtifactContent(value)) return value;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value !== "string") throw artifactError("ARTIFACT_CONTENT_REQUIRED", "Artifact content is required.", 400);
  return Buffer.from(value, "utf8");
}
function optionalText(value) { const text = typeof value === "string" ? value.trim() : ""; return text || null; }
function artifactScope(visibility, explicitScope = null) {
  const derived = visibility === "session_private" ? "session" : "project";
  if (explicitScope != null && explicitScope !== derived) {
    throw artifactError("ARTIFACT_SCOPE_INVALID", "Artifact scope and visibility describe different ownership boundaries.", 400);
  }
  const scope = explicitScope ?? derived;
  if (!ARTIFACT_SCOPES.has(scope)) {
    throw artifactError("ARTIFACT_SCOPE_INVALID", `Unsupported Artifact scope: ${scope}`, 400);
  }
  return scope;
}
function normalizeArtifactTaxonomy(input = {}) {
  return {
    kind: normalizeTaxonomyValue(input.kind ?? "other", "kind"),
    categoryPath: normalizeCategoryPath(input.categoryPath ?? ""),
    tags: normalizedStringList(input.tags),
    aliases: normalizedStringList(input.aliases),
    keywords: normalizedStringList(input.keywords)
  };
}
function normalizeTaxonomyValue(value, field) {
  const text = requiredText(value, field).toLocaleLowerCase().replace(/[\s_]+/gu, "-");
  if (!/^[\p{L}\p{N}][\p{L}\p{N}.-]{0,63}$/u.test(text)) {
    throw artifactError("ARTIFACT_TAXONOMY_INVALID", `${field} must be a stable name up to 64 characters.`, 400);
  }
  return text;
}
function normalizeCategoryPath(value) {
  if (value == null || value === "") return "";
  const parts = String(value).split("/").map((part) => normalizeTaxonomyValue(part, "categoryPath"));
  if (parts.length > 8) throw artifactError("ARTIFACT_TAXONOMY_INVALID", "categoryPath supports at most 8 levels.", 400);
  return parts.join("/");
}
function normalizedStringList(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw artifactError("ARTIFACT_TAXONOMY_INVALID", "Taxonomy lists must be arrays.", 400);
  return [...new Set(value.map((entry) => requiredText(entry, "taxonomy item").toLocaleLowerCase()))].slice(0, 64);
}
function sameStringSet(left, right) {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}
function groupByArtifactId(items) {
  const groups = new Map();
  for (const item of items ?? []) {
    const group = groups.get(item.artifactId) ?? [];
    group.push(item);
    groups.set(item.artifactId, group);
  }
  return groups;
}
function requiredText(value, field) { const text = optionalText(value); if (!text) throw artifactError("ARTIFACT_INVALID_INPUT", `${field} is required.`, 400); return text; }
function enumValue(value, allowed, code) { const text = requiredText(value, "value"); if (!allowed.has(text)) throw artifactError(code, `Unsupported value: ${text}`, 400); return text; }
function canonicalId(value, prefix) { const id = requiredText(value, `${prefix}Id`); if (!id.startsWith(`${prefix}:`)) throw artifactError("ARTIFACT_INVALID_ID", `${prefix}Id must use the ${prefix}: namespace.`, 400); return id; }
function boundedInteger(value, min, max, fallback, field) {
  if (value == null && fallback != null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw artifactError("ARTIFACT_INVALID_INPUT", `${field} must be an integer from ${min} to ${max}.`, 400);
  return number;
}
export function artifactError(code, message, statusCode = 400) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }

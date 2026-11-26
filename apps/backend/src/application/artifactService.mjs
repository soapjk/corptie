import { PROJECT_BACKUP_FORMAT, readArtifactBackupManifest } from "./artifactBackupManifest.mjs";
import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import { isDatabaseArtifactContent } from "./artifactContentDescriptor.mjs";
import { ChildArtifactCleanup } from "./childArtifactCleanup.mjs";
import { indexDocumentPins, storeArtifactPins, notifyArtifactRetention } from "./artifactRetention.mjs";
import { messageImageBytes } from "./messageImageBytes.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, link, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import mimeTypes from "mime-types";
import { resolvePlatformAdminSession } from "../utils/platformAssistantIdentity.mjs";
import { ArtifactReferenceAuthorizer, SessionAuthorizationResolver, artifactError as pinnedReadError, safeHashEqual } from "./artifactAuthorization.mjs";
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
  "project_private", "task_private", "session_private", "repository_tracked"
]);
export const ARTIFACT_RELATIONS = Object.freeze([
  "implementation_spec", "security_requirement", "test_plan", "research_evidence",
  "handoff", "acceptance_evidence"
]);
const VISIBILITIES = new Set(ARTIFACT_VISIBILITIES);
const RELATIONS = new Set(ARTIFACT_RELATIONS);
const VERSION_POLICIES = new Set(["fixed", "latest_approved"]);
const ARTIFACT_SCOPES = new Set(["project", "task", "session"]);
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
      let body = "";
      const versionNumber = artifact.approvedVersion ?? artifact.currentVersion;
      const version = versionNumber ? this.store.getArtifactVersion(artifact.artifactId, versionNumber) : null;
      if (version?.storageKey && isTextMime(version.mimeType)) {
        try { body = (await readFile(this.#safeStoragePath(version.storageKey))).toString("utf8"); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      const latest = this.store.getArtifact(artifact.artifactId);
      if (!latest || (latest.approvedVersion ?? latest.currentVersion) !== versionNumber) continue;
      this.#indexArtifact(latest, body);
      indexedArtifacts += 1;
    }
    return { indexedArtifacts };
  }

  async useDataRoot(layout) {
    if (!layout?.artifactsDirectory) throw new TypeError("ArtifactService requires a data root layout.");
    this.contentRoot = layout.artifactsDirectory;
    await mkdir(join(this.contentRoot, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.contentRoot, "tmp"), { recursive: true, mode: 0o700 });
    const integrity = [];
    for (const version of this.store.selectAll(
      "SELECT artifact_id, version, storage_key, content_hash, byte_length FROM artifact_versions WHERE storage_key IS NOT NULL"
    )) {
      const content = await readFile(this.#safeStoragePath(version.storage_key));
      if (sha256(content) !== version.content_hash || content.byteLength !== Number(version.byte_length)) {
        throw artifactError(
          "ARTIFACT_INTEGRITY_FAILED",
          `Artifact content failed verification after data root migration: ${version.artifact_id} v${version.version}.`,
          409
        );
      }
      integrity.push({ artifactId: version.artifact_id, version: Number(version.version) });
    }
    return { verifiedArtifacts: integrity.length };
  }

  context(input = {}, { allowCoordinationRead = false } = {}) {
    if (input.kind === "child_delivery") {
      if (typeof input.revalidateUser !== "function") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Delivery authority is required.", 403);
      const operation = input.revalidateUser();
      if (operation?.operationId !== input.childDeliveryOperationId || !isSessionDelivery(operation.actor)) throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Delivery authority changed.", 403);
      return { kind: "child_delivery", actorId: operation.actor.id, sessionId: operation.actor.id,
        projectId: operation.projectId, taskId: operation.parentTaskId, childTaskId: operation.taskId,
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
        taskId: null
      };
    }
    if (input.kind === "local_user") {
      input.revalidateUser?.();
      const projectId = input.projectId == null ? null : requiredText(input.projectId, "projectId");
      if (projectId && !this.store.getProject(projectId)) throw artifactError("ARTIFACT_PROJECT_NOT_FOUND", "Project not found.", 404);
      return { kind: "local_user", actorId: input.actorId ?? "local-user", projectId, sessionId: null, taskId: null, revalidateUser: input.revalidateUser,
        childDeliveryOperationId:input.childDeliveryOperationId };
    }
    const resolved = this.sessionAuthorizationResolver.resolve({
      invocationContext: input.invocationContext,
      actorId: input.actorId,
      sessionId: input.sessionId,
      authenticatedLogicalSessionId: input.logicalSessionId,
      providerBindingId: input.providerBindingId,
      allowCoordinationRead,
      expectedSessionKind: input.expectedSessionKind
    });
    const actorId = resolved.agentId;
    const sessionId = resolved.productSessionId;
    const projectId = resolved.projectId;
    const taskId = resolved.taskId;
    if (input.projectId && input.projectId !== projectId) {
      throw artifactError("ARTIFACT_PROJECT_FORBIDDEN", "Claimed Project does not match the Session binding.", 403);
    }
    if (input.taskId && input.taskId !== taskId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Claimed Task does not match the Session binding.", 403);
    }
    return {
      kind: resolved.sessionKind, actorId, projectId, sessionId, productSessionId: sessionId, taskId,
      logicalSessionId: resolved.logicalSessionId,
      providerBindingId: resolved.providerBindingId,
      authorizationRevision: resolved.authorizationRevision
    };
  }

  list(contextInput, options = {}) {
    const context = this.context(contextInput);
    const relatedTaskIds = this.#relatedTaskIds(context);
    const listOptions = {
      includeRevoked: options.includeRevoked === true,
      limit: options.limit ?? null,
      offset: options.offset ?? 0
    };
    const artifacts = options.currentProjectOnly === true
      ? this.store.listArtifactsByProject(context.projectId, listOptions)
      : this.store.listArtifacts(listOptions);
    return artifacts.filter((artifact) => artifact.status === "revoked"
      ? options.includeRevoked === true && this.#canManageArtifact(context, artifact)
      : this.#canRead(context, artifact, relatedTaskIds))
      .map((artifact) => this.#presentForContext(context, artifact));
  }

  listForTask(contextInput, taskIdValue, options = {}) {
    const context = this.context(contextInput);
    const taskId = requiredText(taskIdValue, "taskId");
    if (context.kind === "parent_task_deletion" && context.taskId !== taskId) throw artifactError("TASK_DELETE_FORBIDDEN", "删除作业不拥有此 Task。", 403);
    const task = this.store.getTask(taskId);
    if (!task) throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Task not found.", 404);
    if (task.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Task belongs to another Project.", 403);
    }
    const artifacts = this.store.listArtifactsReferencedByTask(taskId, {
      includeRevokedReferences: options.includeRevokedReferences === true,
      limit: options.limit ?? null,
      offset: options.offset ?? 0
    });
    const artifactIds = artifacts.map((artifact) => artifact.artifactId);
    const versionsByArtifact = groupByArtifactId(this.store.listArtifactVersionsByArtifactIds(artifactIds));
    const referencesByArtifact = groupByArtifactId(this.store.listArtifactReferencesByArtifactIds(artifactIds, {
      taskId, includeRevoked: options.includeRevokedReferences === true
    }));
    const auditByArtifact = groupByArtifactId(this.store.listArtifactAuditByArtifactIds(artifactIds));
    const results = [];
    for (const artifact of artifacts) {
      if (!this.#canRead(context, artifact)) continue;
      const manageable = this.#canManageArtifact(context, artifact);
      const scopedReferences = referencesByArtifact.get(artifact.artifactId) ?? [];
      if (scopedReferences.length === 0) continue;
      const canPublishAndRepin = artifact.status === "active"
        && artifact.visibility === "task_private"
        && artifact.boundTaskId === taskId
        && scopedReferences.some((reference) => reference.versionPolicy === "fixed" && !reference.revokedAt)
        && (context.kind !== "worker" || context.taskId === taskId);
      const canPublishShared = artifact.status === "active" && artifact.scope === "project"
        && manageable;
      results.push({
        ...artifact,
        versions: versionsByArtifact.get(artifact.artifactId) ?? [],
        references: scopedReferences,
        audit: auditByArtifact.get(artifact.artifactId) ?? [],
        access: { read: true, write: manageable, delete: manageable, manageReferences: manageable },
        availableActions: ["read", ...(canPublishAndRepin ? ["publish_and_repin"] : []),
          ...(canPublishShared ? ["publish"] : [])]
      });
    }
    return results;
  }

  listForSession(contextInput, sessionId, taskId, { limit = 21, offset = 0 } = {}) {
    const context = this.context(contextInput);
    return this.store.resourceArtifactPage({ sourceSessionId: sessionId, taskId, limit, offset })
      .filter(row => this.#canRead(context, row)).map(row => this.#presentForContext(context, row));
  }

  prepareReadDatabase(contextInput, artifactId, options = {}) {
    const context = this.#pinnedReadContext(contextInput);
    if (options.version == null) throw artifactError("ARTIFACT_INVALID_INPUT", "version is required.", 400);
    const requestedVersion = boundedInteger(options.version, 1, Number.MAX_SAFE_INTEGER, null, "version");
    const requestedHash = requiredText(options.contentHash, "contentHash");
    if (!/^[a-f0-9]{64}$/.test(requestedHash)) throw artifactError("ARTIFACT_HASH_INVALID", "contentHash must be a lowercase SHA-256 digest.", 400);
    let referenceId = optionalText(options.referenceId);
    if (!referenceId) {
      const readable = this.#readableArtifact(context, artifactId);
      const version = this.store.getArtifactVersion(artifactId, requestedVersion);
      if (!version || !safeHashEqual(version.contentHash, requestedHash)) {
        throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested content hash does not match the immutable Artifact version.", 409);
      }
      referenceId = this.#ensureProjectScopeReadReference(context, readable, version).referenceId;
    }
    const authorized = this.referenceAuthorizer.authorize(context, {
      artifactId, version: requestedVersion, contentHash: requestedHash,
      referenceId
    });
    const offset = boundedInteger(options.offset, 0, Number.MAX_SAFE_INTEGER, 0, "offset");
    const limit = boundedInteger(options.limit, 1, MAX_READ_BYTES, ARTIFACT_READ_DEFAULT_LIMITS.defaultPageBytes, "limit");
    const format = options.format ?? (isTextMime(authorized.version.mimeType) ? "text" : "base64");
    if (!["text", "base64"].includes(format)) throw artifactError("ARTIFACT_INVALID_INPUT", "format must be text or base64.", 400);
    if (format === "text" && !isTextMime(authorized.version.mimeType)) {
      throw artifactError("ARTIFACT_TEXT_ENCODING_INVALID", "Text format is unavailable for this MIME type.", 415);
    }
    if (offset > authorized.version.byteLength) throw artifactError("ARTIFACT_RANGE_INVALID", "Artifact offset exceeds total bytes.", 416);
    const turnExecutionId = requiredText(options.turnExecutionId ?? contextInput.turnExecutionId, "turnExecutionId");
    const priorPage = contextInput.coordinationRead === true && options.continuationReceiptId
      ? this.store.getArtifactReadReceipt(options.continuationReceiptId) : null;
    const authorizedContinuation = priorPage && priorPage.logicalSessionId === context.logicalSessionId
      && priorPage.providerBindingId === context.providerBindingId && priorPage.artifactId === artifactId
      && priorPage.version === requestedVersion && priorPage.contentHash === requestedHash
      && priorPage.referenceId === authorized.reference.referenceId && priorPage.format === "text"
      && priorPage.byteOffset + priorPage.byteLength === offset;
    if (format === "text" && !this.store.hasArtifactTextReadBoundary({
      logicalSessionId: context.logicalSessionId,
      providerBindingId: context.providerBindingId,
      turnExecutionId,
      artifactId,
      version: requestedVersion,
      contentHash: requestedHash,
      referenceId: authorized.reference.referenceId,
      authorizationRevision: authorized.authorizationRevision,
      offset
    }) && !authorizedContinuation) throw artifactError("ARTIFACT_RANGE_INVALID", "Text offset must continue an authorized page from this exact Turn and Reference.", 416);
    const anticipatedBytes = Math.min(limit, Math.max(0, authorized.version.byteLength - offset));
    return { context: { ...context, revalidateUser: undefined }, authorized,
      input: { logicalSessionId: context.logicalSessionId, providerBindingId: context.providerBindingId,
        turnExecutionId, artifactId, version: requestedVersion, contentHash: requestedHash,
        offset, limit, format, referenceId, authorizationRevision: authorized.authorizationRevision, anticipatedBytes },
      userRead: context.kind === "local_user" && options.userRead === true };
  }

  async get(contextInput, artifactId, options = {}) {
    const context = this.#pinnedReadContext(contextInput);
    if (options.version == null) throw artifactError("ARTIFACT_INVALID_INPUT", "version is required.", 400);
    const requestedVersion = boundedInteger(options.version, 1, Number.MAX_SAFE_INTEGER, null, "version");
    const requestedHash = requiredText(options.contentHash, "contentHash");
    if (!/^[a-f0-9]{64}$/.test(requestedHash)) throw artifactError("ARTIFACT_HASH_INVALID", "contentHash must be a lowercase SHA-256 digest.", 400);
    let referenceId = optionalText(options.referenceId);
    if (!referenceId) {
      const readable = this.#readableArtifact(context, artifactId);
      const version = this.store.getArtifactVersion(artifactId, requestedVersion);
      if (!version || !safeHashEqual(version.contentHash, requestedHash)) {
        throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested content hash does not match the immutable Artifact version.", 409);
      }
      referenceId = this.#ensureProjectScopeReadReference(context, readable, version).referenceId;
    }
    const authorized = this.referenceAuthorizer.authorize(context, {
      artifactId, version: requestedVersion, contentHash: requestedHash,
      referenceId
    });
    const offset = boundedInteger(options.offset, 0, Number.MAX_SAFE_INTEGER, 0, "offset");
    const limit = boundedInteger(options.limit, 1, MAX_READ_BYTES, ARTIFACT_READ_DEFAULT_LIMITS.defaultPageBytes, "limit");
    const format = options.format ?? (isTextMime(authorized.version.mimeType) ? "text" : "base64");
    if (!["text", "base64"].includes(format)) throw artifactError("ARTIFACT_INVALID_INPUT", "format must be text or base64.", 400);
    if (format === "text" && !isTextMime(authorized.version.mimeType)) {
      throw artifactError("ARTIFACT_TEXT_ENCODING_INVALID", "Text format is unavailable for this MIME type.", 415);
    }
    if (offset > authorized.version.byteLength) throw artifactError("ARTIFACT_RANGE_INVALID", "Artifact offset exceeds total bytes.", 416);
    const turnExecutionId = requiredText(options.turnExecutionId ?? contextInput.turnExecutionId, "turnExecutionId");
    const priorPage = contextInput.coordinationRead === true && options.continuationReceiptId
      ? this.store.getArtifactReadReceipt(options.continuationReceiptId) : null;
    const authorizedContinuation = priorPage && priorPage.logicalSessionId === context.logicalSessionId
      && priorPage.providerBindingId === context.providerBindingId && priorPage.artifactId === artifactId
      && priorPage.version === requestedVersion && priorPage.contentHash === requestedHash
      && priorPage.referenceId === authorized.reference.referenceId && priorPage.format === "text"
      && priorPage.byteOffset + priorPage.byteLength === offset;
    if (format === "text" && !this.store.hasArtifactTextReadBoundary({
      logicalSessionId: context.logicalSessionId,
      providerBindingId: context.providerBindingId,
      turnExecutionId,
      artifactId,
      version: requestedVersion,
      contentHash: requestedHash,
      referenceId: authorized.reference.referenceId,
      authorizationRevision: authorized.authorizationRevision,
      offset
    }) && !authorizedContinuation) throw artifactError("ARTIFACT_RANGE_INVALID", "Text offset must continue an authorized page from this exact Turn and Reference.", 416);
    const anticipatedBytes = Math.min(limit, Math.max(0, authorized.version.byteLength - offset));
    const reauthorize = async () => {
      const currentContext = this.#pinnedReadContext(contextInput);
      const current = this.referenceAuthorizer.authorize(currentContext, {
        artifactId, version: requestedVersion, contentHash: requestedHash,
        referenceId
      });
      if (current.authorizationRevision !== authorized.authorizationRevision
        || currentContext.providerBindingId !== context.providerBindingId) {
        throw pinnedReadError("ARTIFACT_READ_CONCURRENT_UPDATE", "Artifact authorization changed during the page read.", 409);
      }
      return current;
    };
    // Human catalog reading has its own bounded window; never enlarges Agent
    // Turn budgets or allows a tool caller to opt out of those limits.
    const coordinator = context.kind === "local_user" && options.userRead === true
      ? (this.userReadCoordinator ??= new ArtifactReadCoordinator({ store: this.store,
        limits: { maxUniqueBytesPerTurn: 2 * 1024 * 1024, maxUniquePagesPerTurn: 32 } })) : this.readCoordinator;
    const page = await coordinator.read({
      logicalSessionId: context.logicalSessionId,
      providerBindingId: context.providerBindingId,
      turnExecutionId,
      artifactId,
      version: requestedVersion,
      contentHash: requestedHash,
      offset,
      limit,
      format,
      referenceId,
      authorizationRevision: authorized.authorizationRevision,
      anticipatedBytes,
      signal: options.signal ?? contextInput.signal,
      reauthorize,
      load: () => this.#readPinnedPage(authorized.version, { offset, limit, format }),
      recordUsage: (_receipt, loadedPage) => this.#recordUsage(
        context, authorized.artifact, authorized.version, "get", offset, loadedPage.byteLength
      )
    });
    const pendingUpdate = page.authorization.reference.pendingVersion == null ? null : {
      version: page.authorization.reference.pendingVersion,
      contentHash: page.authorization.reference.pendingHash
    };
    return Object.freeze({
      artifactId,
      version: requestedVersion,
      contentHash: requestedHash,
      mimeType: authorized.version.mimeType,
      totalBytes: authorized.version.byteLength,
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
    const reference = identity.startsWith("artifact_reference:") ? this.store.getArtifactReference(identity) : null;
    if (identity.startsWith("artifact_reference:") && (!reference || reference.revokedAt)) {
      throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact Reference is missing or revoked; search for an active Artifact locator.", 404);
    }
    const artifactId = reference?.artifactId ?? (identity.startsWith("artifact:") ? identity : `artifact:${identity}`);
    const artifact = this.#readableArtifact(context, artifactId);
    let pin;
    if (cursor) {
      try { pin = JSON.parse(cursor); } catch { /* validated below */ }
      if (!pin || pin.artifactId !== artifactId || !Number.isSafeInteger(pin.offset) || pin.offset < 0
        || !Number.isSafeInteger(pin.version) || pin.version < 1 || !/^[a-f0-9]{64}$/.test(pin.contentHash ?? "")
        || typeof pin.continuationReceiptId !== "string"
        || pin.referenceId !== (reference?.referenceId ?? null)) {
        throw artifactError("ARTIFACT_RANGE_INVALID", "Use the document's returned nextCursor with the same targetId.", 400);
      }
    } else {
      const requestedVersion = params.has("version") ? Number(params.get("version")) : reference?.pinnedVersion;
      const selected = this.#selectedVersion(context, artifact, requestedVersion);
      if (!selected) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested Artifact version does not exist.", 409);
      pin = { artifactId, version: selected.version,
        contentHash: params.get("hash") ?? reference?.pinnedHash ?? selected.contentHash,
        referenceId: reference?.referenceId ?? null, offset: 0 };
    }
    // A caller cannot change an explicitly supplied link/Reference pin by
    // forging a continuation. Page authorization still revalidates every read.
    if (params.has("version") && Number(params.get("version")) !== pin.version
      || params.has("hash") && params.get("hash") !== pin.contentHash
      || reference && (reference.pinnedVersion !== pin.version || reference.pinnedHash !== pin.contentHash)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Document continuation does not match its immutable locator.", 409);
    }
    return { artifact, pin };
  }

  async readDocument(contextInput, target, { cursor = null, signal } = {}) {
    const input = { ...contextInput, coordinationRead: true, signal };
    const context = this.context(input, { allowCoordinationRead: true });
    const raw = requiredText(target, "targetId");
    const [identity, query = ""] = raw.split("?");
    const params = new URLSearchParams(query);
    const reference = identity.startsWith("artifact_reference:") ? this.store.getArtifactReference(identity) : null;
    if (identity.startsWith("artifact_reference:") && (!reference || reference.revokedAt)) {
      throw artifactError("ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "Artifact Reference is missing or revoked; search for an active Artifact locator.", 404);
    }
    const artifactId = reference?.artifactId ?? (identity.startsWith("artifact:") ? identity : `artifact:${identity}`);
    const artifact = this.#readableArtifact(context, artifactId);
    let pin;
    if (cursor) {
      try { pin = JSON.parse(cursor); } catch { /* validated below */ }
      if (!pin || pin.artifactId !== artifactId || !Number.isSafeInteger(pin.offset) || pin.offset < 0
        || !Number.isSafeInteger(pin.version) || pin.version < 1 || !/^[a-f0-9]{64}$/.test(pin.contentHash ?? "")
        || typeof pin.continuationReceiptId !== "string"
        || pin.referenceId !== (reference?.referenceId ?? null)) {
        throw artifactError("ARTIFACT_RANGE_INVALID", "Use the document's returned nextCursor with the same targetId.", 400);
      }
    } else {
      const requestedVersion = params.has("version") ? Number(params.get("version")) : reference?.pinnedVersion;
      const selected = this.#selectedVersion(context, artifact, requestedVersion);
      if (!selected) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Requested Artifact version does not exist.", 409);
      pin = { artifactId, version: selected.version,
        contentHash: params.get("hash") ?? reference?.pinnedHash ?? selected.contentHash,
        referenceId: reference?.referenceId ?? null, offset: 0 };
    }
    // A caller cannot change an explicitly supplied link/Reference pin by
    // forging a continuation. Page authorization still revalidates every read.
    if (params.has("version") && Number(params.get("version")) !== pin.version
      || params.has("hash") && params.get("hash") !== pin.contentHash
      || reference && (reference.pinnedVersion !== pin.version || reference.pinnedHash !== pin.contentHash)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Document continuation does not match its immutable locator.", 409);
    }
    const chunks = [], receipts = [], startOffset = pin.offset;
    let page, limit = MAX_READ_BYTES;
    do {
      signal?.throwIfAborted();
      page = await this.get(input, artifactId, { ...pin, limit, format: "text", signal });
      chunks.push(page.content); receipts.push(page.readReceiptId);
      pin.offset = page.range.nextOffset;
      pin.continuationReceiptId = page.readReceiptId;
      if (page.complete) break;
      const remaining = page.turnBudget.uniqueBytesLimit - page.turnBudget.uniqueBytesUsed;
      if (remaining < 4 || page.turnBudget.uniquePagesUsed >= page.turnBudget.uniquePagesLimit) break;
      limit = Math.min(MAX_READ_BYTES, remaining);
    } while (true);
    return { artifactId, title: artifact.title, version: pin.version, contentHash: pin.contentHash,
      mimeType: page.mimeType, content: chunks.join(""), encoding: "utf-8", totalBytes: page.totalBytes,
      range: { offset: startOffset, byteLength: chunks.reduce((n, c) => n + Buffer.byteLength(c), 0), nextOffset: pin.offset },
      complete: page.complete, truncated: !page.complete, nextCursor: page.complete ? null : JSON.stringify(pin),
      readReceiptIds: receipts, pendingUpdate: page.pendingUpdate, turnBudget: page.turnBudget,
      ...(!page.complete ? { readBlocked: { code: "ARTIFACT_TURN_READ_BUDGET_EXCEEDED",
        message: "Only this range was read. The existing Artifact Turn read budget is exhausted; do not retry in this Turn or claim the whole document was read." } } : {}) };
  }

  evidenceDatabase(contextInput, artifactId, options = {}) {
    const context = this.context(contextInput);
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.#selectedVersion(context, artifact, options.version);
    if (!version?.storageKey) throw artifactError("ARTIFACT_PINNED_READ_UNAVAILABLE", "Pinned Artifact content is unavailable.", 404);
    const reference = this.store.listArtifactReferences({ artifactId, includeRevoked: context.kind !== "worker" })
      .find(item => item.relation === "implementation_spec" && item.versionPolicy === "fixed" && item.pinnedVersion === version.version && !item.revokedAt);
    return { context: { ...context, revalidateUser: undefined }, artifact, version, reference };
  }

  recordReadDatabase(plan, byteLength) {
    return this.#recordUsage(plan.context, plan.authorized?.artifact ?? plan.artifact,
      plan.authorized?.version ?? plan.version, "get", plan.input?.offset ?? 0, byteLength);
  }

  async readPinnedEvidence(contextInput, artifactId, options = {}) {
    const context = this.context(contextInput);
    const artifact = this.#readableArtifact(context, artifactId);
    const selected = this.#selectedVersion(context, artifact, options.version);
    if (!selected?.storageKey) throw artifactError("ARTIFACT_PINNED_READ_UNAVAILABLE", "Pinned Artifact content is unavailable.", 404);
    const buffer = await readFile(this.#safeStoragePath(selected.storageKey));
    if (buffer.byteLength !== selected.byteLength || sha256(buffer) !== selected.contentHash) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Artifact content failed hash or length verification.", 409);
    const readReceiptId = this.#recordUsage(context, artifact, selected, "get", 0, buffer.byteLength);
    if (!readReceiptId) throw artifactError("ARTIFACT_READ_RECEIPT_UNAVAILABLE", "Pinned Artifact reads require a Session-scoped read receipt.", 409);
    const references = this.store.listArtifactReferences({ artifactId: artifact.artifactId, includeRevoked: context.kind !== "worker" });
    const reference = references.find((item) => item.relation === "implementation_spec" && item.versionPolicy === "fixed" && item.pinnedVersion === selected.version && !item.revokedAt);
    return {
      artifactId: artifact.artifactId, version: selected.version, contentHash: selected.contentHash,
      approvalStatus: selected.approvalStatus, relation: reference?.relation ?? null,
      versionPolicy: reference?.versionPolicy ?? null, complete: true,
      content: buffer.toString("utf8"), readReceiptId, byteLength: buffer.byteLength
    };
  }

  async search(contextInput, queryValue, options = {}) {
    const context = this.context(contextInput);
    const relatedTaskIds = this.#relatedTaskIds(context);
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
      if (!this.#canRead(context, artifact, relatedTaskIds)) continue;
      if (requestedScope && artifact.scope !== requestedScope) continue;
      if (requestedKinds.length > 0 && !requestedKinds.includes(artifact.kind)) continue;
      if (categoryPrefix && artifact.categoryPath !== categoryPrefix
        && !artifact.categoryPath.startsWith(`${categoryPrefix}/`)) continue;
      if (requestedTags.length > 0 && !requestedTags.every((tag) => artifact.tags.includes(tag))) continue;
      const version = this.#selectedVersion(context, artifact, null, relatedTaskIds);
      if (version) {
        results.push({
          artifact: this.#presentForContext(context, artifact),
          version,
          referenceId: this.#matchingReferences(context, artifact, relatedTaskIds)[0]?.referenceId ?? null,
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
    const relatedTaskIds = this.#relatedTaskIds(context);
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
      if (!this.#canRead(context, artifact, relatedTaskIds)) continue;
      if (requestedScope && artifact.scope !== requestedScope) continue;
      if (requestedKinds.length > 0 && !requestedKinds.includes(artifact.kind)) continue;
      if (categoryPrefix && artifact.categoryPath !== categoryPrefix
        && !artifact.categoryPath.startsWith(`${categoryPrefix}/`)) continue;
      if (requestedTags.length > 0 && !requestedTags.every((tag) => artifact.tags.includes(tag))) continue;
      const version = this.#selectedVersion(context, artifact, null, relatedTaskIds);
      if (version) {
        results.push({
          artifact: this.#presentForContext(context, artifact),
          version,
          referenceId: this.#matchingReferences(context, artifact, relatedTaskIds)[0]?.referenceId ?? null,
          relevance: match.score,
          excerpt: null
        });
        this.#recordUsage(context, artifact, version, "search", 0, 0);
      }
      if (results.length >= limit) break;
    }
    return { query: queryValue, count: results.length, results };
  }

  async create(contextInput, input = {}) {
    const context = this.context(contextInput);
    const key = input.idempotencyKey ?? input.artifactId;
    if (!key) return this.#create(contextInput, input);
    this.createFlights ??= new Map();
    const scope = `${context.sessionId ?? context.actorId}:${key}`;
    if (this.createFlights.size >= 32 && !this.createFlights.has(scope)) throw artifactError("ARTIFACT_CREATE_BUSY", "Too many concurrent creations.", 429);
    const previous = this.createFlights.get(scope) ?? Promise.resolve();
    const flight = previous.catch(() => {}).then(() => this.#create(contextInput, input));
    this.createFlights.set(scope, flight);
    try { return await flight; } finally { if (this.createFlights.get(scope) === flight) this.createFlights.delete(scope); }
  }

  async #create(...args) { return this.#runDatabaseSteps(this.createDatabaseSteps(...args)); }

  *createDatabaseSteps(contextInput, input = {}) {
    const context = this.context(contextInput);
    if (context.kind === "assistantChat") {
      if ((input.scope && input.scope !== "session")
        || (input.visibility && input.visibility !== "session_private")
        || input.boundTaskId || (input.boundSessionId && input.boundSessionId !== context.sessionId)) {
        throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Chat Sessions may create only their own Session Artifacts.", 403);
      }
      input = { ...input, scope: "session", visibility: "session_private", boundSessionId: context.sessionId };
    }
    const requestedScope = input.scope
      ?? (input.visibility ? artifactScope(input.visibility) : (context.kind === "worker" ? "task" : "project"));
    if (context.kind === "worker" && requestedScope !== "project") return yield* this.createWorkerDatabaseSteps(context, input);
    if (context.kind === "worker") this.#assertActiveWorkerBinding(context);
    else if (context.kind !== "assistantChat") this.#assertManager(context);
    const visibility = enumValue(
      input.visibility ?? (requestedScope === "project" ? "project_private" : "task_private"),
      VISIBILITIES,
      "ARTIFACT_VISIBILITY_INVALID"
    );
    const scope = artifactScope(visibility, input.scope);
    if (context.kind === "worker" && scope !== "project") {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Worker may create only Project-public or current-Task Artifacts.", 403);
    }
    const binding = this.#validateBinding(context.projectId, visibility, input);
    if (!context.projectId && visibility !== "session_private") throw artifactError("ARTIFACT_SCOPE_INVALID", "Project ownership is required for non-Session resources.", 400);
    this.#assertCanManageArtifact(context, { projectId: context.projectId, scope, ...binding });
    if (scope === "project" && (binding.boundTaskId || binding.boundSessionId)) {
      throw artifactError("ARTIFACT_SCOPE_INVALID", "Project-scoped Artifacts cannot be privately bound to a Task or Session.", 400);
    }
    const taxonomy = normalizeArtifactTaxonomy(input);
    const workerIdempotencyKey = ["worker", "assistantChat"].includes(context.kind) ? requiredText(input.idempotencyKey, "idempotencyKey") : null;
    const artifactId = input.artifactId
      ? canonicalId(input.artifactId, "artifact")
      : workerIdempotencyKey
        ? `artifact:worker-work:${sha256(Buffer.from(`${context.sessionId}\0${workerIdempotencyKey}`))}`
        : `artifact:${this.idFactory()}`;
    const existingArtifact = this.store.getArtifact(artifactId);
    if (existingArtifact) {
      const expectedHash = visibility === "repository_tracked"
        ? sha256(Buffer.from(requiredText(input.repositoryLocator, "repositoryLocator")))
        : sha256(contentBuffer(input.content));
      const existingVersion = this.store.getArtifactVersion(
        existingArtifact.artifactId,
        existingArtifact.currentVersion
      );
      if (existingArtifact.projectId !== context.projectId
        || existingArtifact.title !== requiredText(input.title, "title")
        || existingArtifact.summary !== (optionalText(input.summary) ?? "")
        || existingArtifact.scope !== scope
        || existingArtifact.kind !== taxonomy.kind
        || existingArtifact.categoryPath !== taxonomy.categoryPath
        || !sameStringSet(existingArtifact.tags, taxonomy.tags)
        || !sameStringSet(existingArtifact.aliases, taxonomy.aliases)
        || !sameStringSet(existingArtifact.keywords, taxonomy.keywords)
        || !existingVersion || !safeHashEqual(existingVersion.contentHash, expectedHash)) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "idempotencyKey is already associated with different Project Artifact input.", 409);
      }
      return { ...this.present(existingArtifact), idempotentReplay: true };
    }
    const createdAt = this.clock();
    const actorId = context.kind === "worker" ? context.sessionId : context.actorId;
    if (visibility === "repository_tracked") {
      if (input.confirmedRepositoryTracked !== true) throw artifactError("ARTIFACT_CONFIRMATION_REQUIRED", "Repository-tracked Artifact creation requires explicit confirmation.", 409);
      if (input.content != null) throw artifactError("ARTIFACT_REPOSITORY_CONTENT_FORBIDDEN", "Repository-tracked content is not copied into private storage.", 400);
      this.store.runInTransaction(() => {
        const locator = requiredText(input.repositoryLocator, "repositoryLocator");
        const locatorHash = createHash("sha256").update(locator).digest("hex");
        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title: requiredText(input.title, "title"),
          summary: optionalText(input.summary) ?? "", visibility, scope, ...taxonomy, ...binding,
          repositoryLocator: locator,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          actorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, contentHash: locatorHash, byteLength: 0,
          mimeType: "application/vnd.corptie.repository-reference", storageKey: null,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          supersedesVersion: null, approvalStatus: "approved", actorId, createdAt
        });
        this.store.updateArtifact(artifactId, { currentVersion: 1, approvedVersion: 1, updatedAt: createdAt });
        this.#audit(context, artifactId, "artifact.created", { visibility, repositoryLocator: locator }, null, 1);
        this.#defaultCreateReference(contextInput, artifactId, input);
      });
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created, "");
      return this.present(created);
    }
    const buffer = contentBuffer(input.content);
    const prepared = yield { kind: "content", args: [artifactId, 1, buffer, input.title, input.mimeType ?? "text/markdown", {
      artifactId, projectId: context.projectId, scope, title: input.title, ...binding
    }] };
    try {
      this.store.runInTransaction(() => {
        const currentContext=this.context(contextInput);
        this.#validateBinding(currentContext.projectId,visibility,input);
        this.#assertCanManageArtifact(currentContext,{projectId:currentContext.projectId,scope,...binding});
        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title: requiredText(input.title, "title"),
          summary: optionalText(input.summary) ?? "", visibility, scope, ...taxonomy, ...binding,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          actorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, contentHash: prepared.hash, byteLength: buffer.byteLength,
          mimeType: optionalText(input.mimeType) ?? "text/markdown", storageKey: prepared.storageKey,
          sourceSessionId: context.sessionId, sourceEventId: optionalText(input.sourceEventId),
          supersedesVersion: null, approvalStatus: input.approvalStatus === "draft" ? "draft" : "approved",
          actorId, createdAt
        });
        this.store.updateArtifact(artifactId, {
          currentVersion: 1, approvedVersion: input.approvalStatus === "draft" ? null : 1, updatedAt: createdAt
        });
        this.#audit(context, artifactId, "artifact.created", { visibility, contentHash: prepared.hash }, null, 1);
        this.#defaultCreateReference(contextInput, artifactId, input);
        const sourceTask = binding.boundTaskId ?? (binding.boundSessionId && this.store.getSession(
          this.store.getLogicalSession(binding.boundSessionId)?.legacySessionId ?? binding.boundSessionId)?.taskId);
        if (sourceTask && this.store.getTask(sourceTask)?.parent_task_id) this.store.db.run(
          "INSERT INTO child_artifact_lifecycle(artifact_id,origin_task_id,source_class) VALUES(?,?,'original')", [artifactId, sourceTask]);
        indexDocumentPins(this.store, artifactId, 1, context.projectId, input.mimeType ?? "text/markdown", buffer, input.attachments);
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created, isTextMime(optionalText(input.mimeType) ?? "text/markdown") ? buffer.toString("utf8") : "");
      return this.present(created);
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      throw error;
    }
  }

  #defaultCreateReference(contextInput, artifactId, input) {
    const context = this.context(contextInput);
    if (input.associateWithSource === false || !context.sessionId || !["worker", "projectChat", "assistantChat"].includes(context.kind)) return;
    this.createReference(contextInput, artifactId, {
      ...(context.taskId ? { taskId: context.taskId } : { sessionId: context.sessionId }),
      version: 1, relation: input.relation ?? "implementation_spec", required: false, versionPolicy: "fixed"
    });
  }

  async #createWorkerArtifact(...args) { return this.#runDatabaseSteps(this.createWorkerDatabaseSteps(...args)); }

  *createWorkerDatabaseSteps(context, input) {
    this.#assertCanManageArtifact(context, { projectId: context.projectId, scope:"task", boundTaskId: context.taskId });
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 200) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_KEY_INVALID", "idempotencyKey must not exceed 200 characters.", 400);
    }
    if (input.visibility != null && input.visibility !== "task_private") {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Worker Artifact visibility is fixed to task_private.", 403);
    }
    if (input.boundTaskId != null && input.boundTaskId !== context.taskId) {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Worker Artifact binding is fixed to the current Task.", 403);
    }
    if (input.boundSessionId != null || input.repositoryLocator != null || input.confirmedRepositoryTracked != null) {
      throw artifactError("ARTIFACT_WORKER_SCOPE_FORBIDDEN", "Workers cannot choose Session, Repository, or visibility scope for an Artifact.", 403);
    }

    // Revalidate the authoritative binding immediately before the write. The
    // caller's Project/Task metadata is never used to choose these values.
    const task = this.store.getTask(context.taskId);
    if (!task || task.project_id !== context.projectId
      || task.current_session_id !== context.sessionId
      || task.deletion_status === "deleting") {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Worker Session no longer has an active authoritative Task binding.", 403);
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

    const existing = this.store.getArtifactWorkerCreateOperation(context.sessionId, idempotencyKey);
    if (existing) return this.#workerCreateReplay(context, existing, requestFingerprint);

    const artifactId = `artifact:${this.idFactory()}`;
    const referenceId = `artifact_reference:${this.idFactory()}`;
    const createdAt = this.clock();
    const workerActorId = context.sessionId;
    const workerAuditContext = { ...context, actorId: workerActorId };
    const prepared = yield { kind: "content", args: [artifactId, 1, buffer, title, mimeType, {
      artifactId, projectId: context.projectId, scope: "task", boundTaskId: context.taskId, title
    }] };
    try {
      this.store.runInTransaction(() => {
        // The Task can be completed/unbound while content is prepared. Check
        // once more under the same write transaction as every persisted record.
        const currentTask = this.store.getTask(context.taskId);
        if (!currentTask || currentTask.project_id !== context.projectId
          || currentTask.current_session_id !== context.sessionId
          || currentTask.deletion_status === "deleting") {
          throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Worker Session no longer has an active authoritative Task binding.", 403);
        }
        this.#assertCanManageArtifact(context,{projectId:context.projectId,scope:"task",boundTaskId:context.taskId});
        this.store.createArtifactMetadata({
          artifactId, projectId: context.projectId, title, summary,
          visibility: "task_private", scope: "task", ...taxonomy,
          boundTaskId: context.taskId,
          boundSessionId: null, sourceSessionId: context.sessionId,
          sourceEventId: null, actorId: workerActorId, createdAt
        });
        this.store.createArtifactVersion({
          artifactId, version: 1, contentHash: prepared.hash, byteLength: buffer.byteLength,
          mimeType, storageKey: prepared.storageKey, sourceSessionId: context.sessionId,
          sourceEventId: null, supersedesVersion: null, approvalStatus,
          actorId: workerActorId, createdAt
        });
        this.store.updateArtifact(artifactId, {
          currentVersion: 1, approvedVersion: approvalStatus === "approved" ? 1 : null, updatedAt: createdAt
        });
        this.store.createArtifactReference({
          referenceId, artifactId, projectId: context.projectId,
          taskId: context.taskId, sessionId: null, relation, required,
          versionPolicy, pinnedVersion: 1, pinnedHash: prepared.hash,
          actorId: workerActorId, authorizedAt: createdAt
        });
        if (currentTask.parent_task_id) this.store.db.run(
          "INSERT INTO child_artifact_lifecycle(artifact_id,origin_task_id) VALUES(?,?)", [artifactId, context.taskId]);
        indexDocumentPins(this.store, artifactId, 1, context.projectId, mimeType, buffer, input.attachments);
        this.#audit(workerAuditContext, artifactId, "artifact.created", {
          visibility: "task_private", contentHash: prepared.hash, source: "worker"
        }, null, 1);
        this.#audit(workerAuditContext, artifactId, "artifact.reference_created", {
          referenceId, taskId: context.taskId, relation, required,
          versionPolicy, pinnedVersion: 1, pinnedHash: prepared.hash, source: "worker"
        }, null, 1);
        this.#audit(workerAuditContext, artifactId, "artifact.worker_created_and_referenced", {
          referenceId, idempotencyKey, relation, required, versionPolicy,
          pinnedVersion: 1, pinnedHash: prepared.hash
        }, null, 1);
        this.store.createArtifactWorkerCreateOperation({
          sessionId: context.sessionId, projectId: context.projectId,
          taskId: context.taskId, idempotencyKey, requestFingerprint,
          artifactId, referenceId, createdAt
        });
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const created = this.store.getArtifact(artifactId);
      this.#indexArtifact(created, isTextMime(mimeType) ? buffer.toString("utf8") : "");
      return { ...this.present(created), idempotentReplay: false };
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      const raced = this.store.getArtifactWorkerCreateOperation(context.sessionId, idempotencyKey);
      if (raced) return this.#workerCreateReplay(context, raced, requestFingerprint);
      throw error;
    }
  }

  #workerCreateReplay(context, operation, requestFingerprint) {
    if (operation.request_fingerprint !== requestFingerprint) {
      throw artifactError(
        "ARTIFACT_IDEMPOTENCY_CONFLICT",
        "idempotencyKey is already associated with different Worker Artifact input.",
        409
      );
    }
    if (operation.project_id !== context.projectId || operation.task_id !== context.taskId) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_SCOPE_INVALID", "Stored Worker Artifact operation does not match the current authoritative binding.", 409);
    }
    const artifact = this.store.getArtifact(operation.artifact_id);
    const reference = this.store.getArtifactReference(operation.reference_id);
    if (!artifact || !reference
      || artifact.projectId !== context.projectId
      || artifact.visibility !== "task_private"
      || artifact.boundTaskId !== context.taskId
      || reference.artifactId !== artifact.artifactId
      || reference.projectId !== context.projectId
      || reference.taskId !== context.taskId
      || reference.sessionId != null
      || reference.revokedAt != null) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_STATE_INVALID", "Stored Worker Artifact operation is incomplete or outside its authoritative scope.", 409);
    }
    return { ...this.present(artifact), idempotentReplay: true };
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

  patchPlanDatabase(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const key = requiredText(input.idempotencyKey, "idempotencyKey");
    if (key.length > 200) throw artifactError("ARTIFACT_INVALID_INPUT", "idempotencyKey is too long.", 400);
    const sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const requestHash = requiredText(input.requestHash, "requestHash");
    const replay = () => {
      const row = this.store.selectOne("SELECT * FROM artifact_patch_operations WHERE session_id=? AND idempotency_key=?", [sessionId, key]);
      if (!row) return null;
      if (row.request_hash !== requestHash) throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "Patch key was used with different input.", 409);
      return { ...JSON.parse(row.receipt_json), idempotentReplay: true };
    };
    const prior = replay();
    if (prior) return { replay: prior };
    const base = this.store.getArtifactVersion(artifactId, input.version);
    if (artifact.currentVersion !== input.version || !base || !safeHashEqual(base.contentHash, input.contentHash)) {
      throw artifactError("ARTIFACT_PATCH_CONFLICT", "Patch base version/hash is not current.", 409);
    }
    const checkReference = () => {
      if (!input.referenceId) return;
      const ref = this.store.getArtifactReference(input.referenceId);
      if (!ref || ref.revokedAt || ref.artifactId !== artifactId
        || ref.pinnedVersion !== input.version || !safeHashEqual(ref.pinnedHash, input.contentHash)) {
        throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Patch Reference does not match its base.", 409);
      }
    };
    checkReference();
    if (!isTextMime(base.mimeType) || base.byteLength > 4 * 1024 * 1024) {
      throw artifactError("ARTIFACT_PATCH_UNSUPPORTED", "Patch requires a text Artifact no larger than 4 MiB.", 400);
    }
    return { artifact, base, requestHash, sessionId, key };
  }

  commitPatchDatabase(contextInput, artifactId, input, versionNumber, hash) {
    const context = this.context(contextInput), sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    if (input.referenceId && !(context.kind === "worker" && this.store.getArtifact(artifactId)?.scope === "task")) {
      const ref = this.store.getArtifactReference(input.referenceId);
      if (!ref || ref.revokedAt || ref.artifactId !== artifactId || ref.pinnedVersion !== input.version || ref.pinnedHash !== input.contentHash) {
        throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Patch Reference changed.", 409);
      }
    }
    const receipt = { artifactId, version: versionNumber, contentHash: hash,
      auditAction: "artifact.patched", idempotencyKey: input.idempotencyKey, idempotentReplay: false };
    this.store.db.run("INSERT INTO artifact_patch_operations VALUES (?, ?, ?, ?, ?, ?)",
      [sessionId, input.idempotencyKey, input.requestHash, artifactId, JSON.stringify(receipt), this.clock()]);
    this.#audit(context, artifactId, "artifact.patched", { idempotencyKey: input.idempotencyKey,
      baseHash: input.contentHash, contentHash: hash, editCount: input.editCount }, input.version, versionNumber);
    return receipt;
  }

  async patch(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const key = requiredText(input.idempotencyKey, "idempotencyKey");
    if (key.length > 200) throw artifactError("ARTIFACT_INVALID_INPUT", "idempotencyKey is too long.", 400);
    const sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const requestHash = sha256(Buffer.from(JSON.stringify({ artifactId, ...input })));
    const replay = () => {
      const row = this.store.selectOne("SELECT * FROM artifact_patch_operations WHERE session_id=? AND idempotency_key=?", [sessionId, key]);
      if (!row) return null;
      if (row.request_hash !== requestHash) throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "Patch key was used with different input.", 409);
      return { ...JSON.parse(row.receipt_json), idempotentReplay: true };
    };
    const prior = replay();
    if (prior) return prior;
    const base = this.store.getArtifactVersion(artifactId, input.version);
    if (artifact.currentVersion !== input.version || !base || !safeHashEqual(base.contentHash, input.contentHash)) {
      throw artifactError("ARTIFACT_PATCH_CONFLICT", "Patch base version/hash is not current.", 409);
    }
    const checkReference = () => {
      if (!input.referenceId) return;
      const ref = this.store.getArtifactReference(input.referenceId);
      if (!ref || ref.revokedAt || ref.artifactId !== artifactId
        || ref.pinnedVersion !== input.version || !safeHashEqual(ref.pinnedHash, input.contentHash)) {
        throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Patch Reference does not match its base.", 409);
      }
    };
    checkReference();
    if (!isTextMime(base.mimeType) || base.byteLength > 4 * 1024 * 1024) {
      throw artifactError("ARTIFACT_PATCH_UNSUPPORTED", "Patch requires a text Artifact no larger than 4 MiB.", 400);
    }
    if (!Array.isArray(input.edits) || !input.edits.length || input.edits.length > 100) {
      throw artifactError("ARTIFACT_INVALID_INPUT", "Provide 1 to 100 exact text edits.", 400);
    }
    const buffer = await readFile(this.#safeStoragePath(base.storageKey));
    if (!safeHashEqual(sha256(buffer), base.contentHash)) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Stored base failed verification.", 409);
    let content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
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
    const commitPatch = (versionNumber, hash) => {
      // Private publication already validates then atomically advances its pin.
      if (!(context.kind === "worker" && artifact.scope === "task")) checkReference();
      receipt = { artifactId, version: versionNumber, contentHash: hash,
        auditAction: "artifact.patched", idempotencyKey: key, idempotentReplay: false };
      this.store.db.run("INSERT INTO artifact_patch_operations VALUES (?, ?, ?, ?, ?, ?)",
        [sessionId, key, requestHash, artifactId, JSON.stringify(receipt), this.clock()]);
      this.#audit(context, artifactId, "artifact.patched", { idempotencyKey: key,
        baseHash: base.contentHash, contentHash: hash, editCount: input.edits.length }, input.version, versionNumber);
    };
    try {
      await this.publishVersion(contextInput, artifactId, {
        content, mimeType: base.mimeType, expectedResourceVersion: artifact.resourceVersion,
        expectedPinnedVersion: input.version, expectedPinnedHash: input.contentHash,
        referenceId: input.referenceId, idempotencyKey: `patch:${sha256(Buffer.from(sessionId + key))}`
      }, commitPatch);
      return receipt;
    } catch (error) {
      const raced = replay();
      if (raced) return raced;
      throw error;
    }
  }

  async publishVersion(...args) { return this.#runDatabaseSteps(this.publishVersionDatabaseSteps(...args)); }

  *publishVersionDatabaseSteps(contextInput, artifactId, input = {}, onPublished = null) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    if (context.kind === "worker" && artifact.scope === "task") {
      return yield* this.publishAndRepinDatabaseSteps(contextInput, artifactId, input, onPublished);
    }
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.visibility === "repository_tracked") throw artifactError("ARTIFACT_REPOSITORY_CONTENT_FORBIDDEN", "Repository-tracked Artifacts do not store private versions.", 400);
    if (artifact.status === "revoked") throw artifactError("ARTIFACT_REVOKED", "Revoked Artifact is immutable.", 409);
    const versionNumber = artifact.currentVersion + 1;
    const buffer = contentBuffer(input.content);
    const prepared = yield { kind: "content", args: [artifact.artifactId, versionNumber, buffer, artifact.title, input.mimeType ?? "text/markdown"] };
    const createdAt = this.clock();
    const approvalStatus = input.approvalStatus === "draft" ? "draft" : "approved";
    try {
      let affected = [];
      this.store.runInTransaction(() => {
        const current = this.#sameProjectArtifact(this.context(contextInput), artifactId);
        this.#assertCanManageArtifact(this.context(contextInput), current);
        if (current.currentVersion !== artifact.currentVersion
          || current.resourceVersion !== artifact.resourceVersion
          || (input.expectedResourceVersion != null && current.resourceVersion !== input.expectedResourceVersion)) {
          throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed before publish commit.", 409);
        }
        this.store.createArtifactVersion({
          artifactId: artifact.artifactId, version: versionNumber, contentHash: prepared.hash,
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
        affected = this.#advanceLatestApprovedReferences(context, artifact, versionNumber, prepared.hash, approvalStatus);
        this.#audit(context, artifact.artifactId, "artifact.version_published", {
          contentHash: prepared.hash, approvalStatus, affectedReferences: affected
        }, artifact.currentVersion, versionNumber);
        indexDocumentPins(this.store, artifact.artifactId, versionNumber, context.projectId, input.mimeType ?? "text/markdown", buffer, input.attachments);
        onPublished?.(versionNumber, prepared.hash);
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const updated = this.store.getArtifact(artifact.artifactId);
      const indexedBody = isTextMime(optionalText(input.mimeType) ?? "text/markdown") ? buffer.toString("utf8") : "";
      this.#indexArtifact(updated, indexedBody);
      return { artifact: this.present(updated), version: this.store.getArtifactVersion(artifact.artifactId, versionNumber), affected };
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      throw error;
    }
  }

  async publishAndRepin(...args) { return this.#runDatabaseSteps(this.publishAndRepinDatabaseSteps(...args)); }

  *publishAndRepinDatabaseSteps(contextInput, artifactId, input = {}, onPublished = null) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    const taskId = context.kind === "worker"
      ? context.taskId
      : requiredText(input.taskId, "taskId");
    if (context.kind === "worker") this.#assertActiveWorkerBinding(context);
    else this.#assertManager(context);
    if (artifact.visibility !== "task_private" || artifact.scope !== "task"
      || artifact.boundTaskId !== taskId) {
      throw artifactError(
        "ARTIFACT_PRIVATE_PUBLISH_FORBIDDEN",
        "Restricted publish requires a private Artifact owned by the current Task.",
        403
      );
    }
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
    const expectedPinnedHash = requiredText(input.expectedPinnedHash, "expectedPinnedHash");
    if (!/^[a-f0-9]{64}$/.test(expectedPinnedHash)) {
      throw artifactError("ARTIFACT_HASH_INVALID", "expectedPinnedHash must be a lowercase SHA-256 digest.", 400);
    }
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 200) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_KEY_INVALID", "idempotencyKey must not exceed 200 characters.", 400);
    }
    const actorScopeId = context.sessionId ?? `local-actor:${context.actorId}`;
    const buffer = contentBuffer(input.content);
    const mimeType = optionalText(input.mimeType) ?? "text/markdown";
    const summary = input.summary == null ? artifact.summary : String(input.summary).trim();
    const approvalStatus = input.approvalStatus == null
      ? "approved"
      : enumValue(input.approvalStatus, new Set(["draft", "approved"]), "ARTIFACT_APPROVAL_STATUS_INVALID");
    const contentHash = sha256(buffer);
    const requestFingerprint = sha256(Buffer.from(JSON.stringify({
      artifactId: artifact.artifactId, taskId, expectedResourceVersion,
      expectedPinnedVersion, expectedPinnedHash, contentHash, mimeType, summary, approvalStatus,
      referenceId: optionalText(input.referenceId), ...(input.attachments?.length ? { attachments: input.attachments } : {})
    }), "utf8"));
    const replay = this.store.getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey);
    if (replay) return this.#publishAndRepinReplay(context, replay, requestFingerprint);

    if (artifact.resourceVersion !== expectedResourceVersion) {
      throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact resource version changed before publish.", 409);
    }
    const candidates = this.store.listArtifactReferences({ artifactId: artifact.artifactId })
      .filter((reference) => reference.taskId === taskId
        && reference.versionPolicy === "fixed"
        && reference.pinnedVersion === expectedPinnedVersion
        && safeHashEqual(reference.pinnedHash, expectedPinnedHash)
        && (!input.referenceId || reference.referenceId === input.referenceId));
    if (candidates.length === 0) {
      throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Current Task has no active fixed Reference with the expected pin.", 409);
    }
    if (candidates.length > 1) {
      throw artifactError("ARTIFACT_REFERENCE_AMBIGUOUS", "referenceId is required when multiple fixed References share the expected pin.", 409);
    }
    const reference = candidates[0];
    const versionNumber = artifact.currentVersion + 1;
    const prepared = yield { kind: "content", args: [artifact.artifactId, versionNumber, buffer, artifact.title, mimeType] };
    const createdAt = this.clock();
    const actorContext = context.kind === "worker" ? { ...context, actorId: context.sessionId } : context;
    try {
      this.store.runInTransaction(() => {
        const currentArtifact = this.store.getArtifact(artifact.artifactId);
        const currentReference = this.store.getArtifactReference(reference.referenceId);
        if (!currentArtifact || currentArtifact.resourceVersion !== expectedResourceVersion
          || currentArtifact.currentVersion !== artifact.currentVersion) {
          throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact changed while the version was being prepared.", 409);
        }
        if (!currentReference || currentReference.revokedAt
          || currentReference.resourceVersion !== reference.resourceVersion
          || currentReference.pinnedVersion !== expectedPinnedVersion
          || !safeHashEqual(currentReference.pinnedHash, expectedPinnedHash)) {
          throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Artifact Reference pin changed while the version was being prepared.", 409);
        }
        if (context.kind === "worker") this.#assertActiveWorkerBinding(context);
        this.store.createArtifactVersion({
          artifactId: artifact.artifactId, version: versionNumber,
          contentHash: prepared.hash, byteLength: buffer.byteLength, mimeType,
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
          pinnedVersion: versionNumber, pinnedHash: prepared.hash,
          pendingVersion: null, pendingHash: null
        });
        this.#audit(actorContext, artifact.artifactId, "artifact.private_version_published", {
          referenceId: reference.referenceId, idempotencyKey, contentHash: prepared.hash,
          previousPinnedVersion: expectedPinnedVersion, previousPinnedHash: expectedPinnedHash
        }, artifact.currentVersion, versionNumber);
        this.#audit(actorContext, artifact.artifactId, "artifact.reference_repinned", {
          referenceId: reference.referenceId,
          fromVersion: expectedPinnedVersion, fromHash: expectedPinnedHash,
          toVersion: versionNumber, toHash: prepared.hash
        }, expectedPinnedVersion, versionNumber);
        this.store.createArtifactWorkerPublishOperation({
          actorScopeId, projectId: context.projectId, taskId,
          idempotencyKey, requestFingerprint, artifactId: artifact.artifactId,
          referenceId: reference.referenceId, version: versionNumber,
          contentHash: prepared.hash, operationStatus: "completed", createdAt
        });
        indexDocumentPins(this.store, artifact.artifactId, versionNumber, context.projectId, mimeType, buffer, input.attachments);
        onPublished?.(versionNumber, prepared.hash);
      });
      this.store.updateArtifactContentOperation(prepared.operationId, "completed");
      const updated = this.store.getArtifact(artifact.artifactId);
      this.#indexArtifact(updated, isTextMime(mimeType) ? buffer.toString("utf8") : "");
      return this.#publishAndRepinResult(updated, reference.referenceId, versionNumber, "completed", false);
    } catch (error) {
      yield { kind: "rollback", prepared, error };
      const raced = this.store.getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey);
      if (raced) return this.#publishAndRepinReplay(context, raced, requestFingerprint);
      throw error;
    }
  }

  #publishAndRepinReplay(context, operation, requestFingerprint) {
    if (operation.request_fingerprint !== requestFingerprint
      || operation.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "idempotencyKey is associated with different publish input.", 409);
    }
    const artifact = this.store.getArtifact(operation.artifact_id);
    const reference = this.store.getArtifactReference(operation.reference_id);
    const version = this.store.getArtifactVersion(operation.artifact_id, Number(operation.version));
    if (!artifact || !reference || !version
      || reference.pinnedVersion !== Number(operation.version)
      || !safeHashEqual(reference.pinnedHash, operation.content_hash)
      || !safeHashEqual(version.contentHash, operation.content_hash)) {
      throw artifactError("ARTIFACT_PUBLISH_NEEDS_REPAIR", "Stored publish operation requires repair before retry.", 409);
    }
    return this.#publishAndRepinResult(
      artifact, reference.referenceId, version.version,
      operation.operation_status ?? "completed", true
    );
  }

  #publishAndRepinResult(artifact, referenceId, versionNumber, operationStatus, idempotentReplay) {
    const reference = this.store.getArtifactReference(referenceId);
    const version = this.store.getArtifactVersion(artifact.artifactId, versionNumber);
    return {
      artifact: this.present(artifact), version, reference,
      artifactId: artifact.artifactId, contentHash: version.contentHash,
      byteLength: version.byteLength, resourceVersion: artifact.resourceVersion,
      referenceId: reference.referenceId, pinnedVersion: reference.pinnedVersion,
      pinnedHash: reference.pinnedHash, operationStatus, idempotentReplay
    };
  }

  createReference(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#readableArtifact(context, artifactId);
    const taskId = optionalText(input.taskId);
    const sessionId = optionalText(input.sessionId);
    if (Boolean(taskId) === Boolean(sessionId)) throw artifactError("ARTIFACT_REFERENCE_TARGET_REQUIRED", "Exactly one of taskId or sessionId is required.", 400);
    if (context.kind === "worker"
      && ((taskId && taskId !== context.taskId) || (sessionId && sessionId !== context.sessionId))) {
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Worker may create References only for its current Task or Session.", 403);
    }
    if (context.kind === "assistantChat" && (taskId || sessionId !== context.sessionId)) {
      throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Chat Sessions may create References only for themselves.", 403);
    }
    if (context.kind === "child_delivery" && (taskId !== context.taskId || sessionId)) throw artifactError("ARTIFACT_REFERENCE_TARGET_FORBIDDEN", "Delivery references belong to the parent Task.", 403);
    if (!["worker", "assistantChat", "child_delivery"].includes(context.kind)) this.#assertManager(context);
    const task = taskId ? this.store.getTask(taskId) : null;
    if (taskId && (!task || task.project_id !== context.projectId)) {
      throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact references cannot cross Project boundaries.", 403);
    }
    const session = sessionId ? this.store.getSession(sessionId) : null;
    if (sessionId && (!session || (session.projectId ?? session.project_id ?? null) !== (context.projectId ?? null))) {
      throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact references cannot target another Project's Session.", 403);
    }
    const relation = enumValue(input.relation, RELATIONS, "ARTIFACT_RELATION_INVALID");
    const versionPolicy = enumValue(input.versionPolicy ?? "fixed", VERSION_POLICIES, "ARTIFACT_VERSION_POLICY_INVALID");
    const pinnedVersion = input.version == null ? artifact.approvedVersion ?? artifact.currentVersion : boundedInteger(input.version, 1, artifact.currentVersion, null, "version");
    const version = this.store.getArtifactVersion(artifact.artifactId, pinnedVersion);
    if (!version && artifact.visibility !== "repository_tracked") throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "Artifact version not found.", 404);
    const pinnedHash = version?.contentHash;
    if (input.reuseExisting === true) {
      const existing = this.store.listArtifactReferences({ artifactId: artifact.artifactId }).find(value =>
        value.taskId === taskId && value.sessionId === sessionId && value.pinnedVersion === pinnedVersion
        && value.pinnedHash === pinnedHash && value.relation === relation && value.versionPolicy === versionPolicy);
      if (existing) return existing;
    }
    const authorizedAt = this.clock();
    const reference = this.store.runInTransaction(() => {
      const created = this.store.createArtifactReference({
        referenceId: `artifact_reference:${this.idFactory()}`, artifactId: artifact.artifactId,
        projectId: context.projectId, taskId, sessionId, relation,
        required: input.required === true, versionPolicy, pinnedVersion,
        pinnedHash, actorId: context.actorId, authorizedAt
      });
      this.#audit(context, artifact.artifactId, "artifact.reference_created", { referenceId: created.referenceId, relation, versionPolicy, required: created.required, pinnedHash }, null, pinnedVersion);
      return created;
    });
    return reference;
  }

  prepareTaskCreationReference(contextInput, artifactId, input = {}) {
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

  createPreparedTaskReference(prepared, taskId) {
    if (prepared?.authorizationInput) {
      const current = this.prepareTaskCreationReference(prepared.authorizationInput, prepared.artifactId, {
        relation: prepared.relation, required: prepared.required, versionPolicy: prepared.versionPolicy, version: prepared.pinnedVersion
      });
      if (current.projectId !== prepared.projectId || current.pinnedHash !== prepared.pinnedHash) {
        throw artifactError("ARTIFACT_REFERENCE_CHANGED", "Artifact authorization changed while preparing the Task.", 409);
      }
      prepared = current;
    }
    const task = this.store.getTask(requiredText(taskId, "taskId"));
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
    const artifact = this.#sameProjectArtifact(prepared.context, prepared.artifactId);
    const version = this.store.getArtifactVersion(artifact.artifactId, prepared.pinnedVersion);
    if (!version || version.contentHash !== prepared.pinnedHash) {
      throw artifactError("ARTIFACT_VERSION_NOT_FOUND", "The selected Artifact version is no longer available.", 409);
    }
    const authorizedAt = this.clock();
    const reference = this.store.createArtifactReference({
      referenceId: `artifact_reference:${this.idFactory()}`,
      artifactId: artifact.artifactId,
      projectId: prepared.projectId,
      taskId: task.id,
      sessionId: null,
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
      taskId: task.id,
      relation: reference.relation,
      required: reference.required,
      versionPolicy: reference.versionPolicy,
      pinnedHash: reference.pinnedHash,
      source: "task_creation"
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
    notifyArtifactRetention(this.store.db);
    return revoked;
  }

  setVersionKept(contextInput, id, version, hash, kept, expectedRevision) {
    const updated = this.store.runInTransaction(() => {
      const context = this.context(contextInput);
      if (context.kind !== "local_user") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "需要用户操作。", 403);
      const row = this.#sameProjectArtifact(context, id);
      const stored = Number.isSafeInteger(version) && this.store.getArtifactVersion(id, version);
      if (!stored || stored.contentHash !== hash || row.status === "revoked") {
        throw artifactError("RESOURCE_VERSION_NOT_FOUND", "找不到对应的固定版本。", 404);
      }
      const key = [id, version];
      const already = Boolean(this.store.selectOne("SELECT 1 FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=? AND version=?", key));
      if (already === kept) return false;
      if (row.resourceVersion !== expectedRevision) throw artifactError("RESOURCE_REVISION_CONFLICT", "资源已更新。", 409);
      if (kept) storeArtifactPins(this.store.db, "keep", "user", "", row.projectId, [{ artifactId: id, version, contentHash: hash }]);
      else this.store.db.run("DELETE FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=? AND version=?", key);
      this.store.updateArtifact(id, { updatedAt: this.clock() });
      return true;
    });
    if (updated && !kept) notifyArtifactRetention(this.store.db);
  }

  commitChildDeliveryDatabase(operation, pin, context) {
    const current = this.#sameProjectArtifact(this.context(context), pin.artifactId);
    if (!pin.referenceOnly && (current.scope !== "task" || current.boundTaskId !== operation.parentTaskId)) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Delivery ownership is not committed.", 409);
    const selected = pin.deliveryVersions ?? [{ version: pin.currentVersion, contentHash: pin.versions?.find(value => value.version === pin.currentVersion)?.contentHash }];
    const references = this.store.listArtifactReferences({ artifactId: pin.artifactId });
    for (const { version } of selected) {
      const stored = this.store.getArtifactVersion(pin.artifactId, version);
      if (!stored) throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "Delivery version is unavailable.", 409);
      if (!references.some(ref => ref.taskId === operation.parentTaskId && !ref.revokedAt && ref.relation === "handoff"
        && ref.versionPolicy === "fixed" && ref.pinnedVersion === version && ref.pinnedHash === stored.contentHash)) {
        this.createReference(context, pin.artifactId, { taskId: operation.parentTaskId, relation: "handoff", versionPolicy: "fixed", version });
      }
      if (pin.disposition === "deliver") storeArtifactPins(this.store.db, "delivery", operation.parentTaskId,
        operation.taskId, operation.projectId, [{ artifactId: pin.artifactId, version, contentHash: stored.contentHash }]);
    }
    return { artifactId: pin.artifactId, resourceVersion: current.resourceVersion };
  }

  async transferChildDeliveryArtifact(operation,pin,revalidate) {
    revalidate();
    if(!operation.snapshot.artifacts.some(item=>item.artifactId===pin.artifactId)
      || operation.snapshot.parentTaskId!==operation.parentTaskId) throw artifactError("ARTIFACT_WRITE_FORBIDDEN","Artifact is outside the accepted delivery.",403);
    const context={kind:isSessionDelivery(operation.actor) ? "child_delivery" : "local_user",actorId:operation.actor.id,projectId:operation.projectId,
      revalidateUser:revalidate,childDeliveryOperationId:operation.operationId};
    const selected = pin.deliveryVersions ?? [{ version: pin.currentVersion,
      contentHash: pin.versions?.find(version => version.version === pin.currentVersion)?.contentHash }];
    for (const { version, contentHash } of selected) {
      const stored = this.store.getArtifactVersion(pin.artifactId, version);
      if (!stored || (contentHash && stored.contentHash !== contentHash)) {
        throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `无法读取「${pin.title}」的 v${version}。`, 409);
      }
      if (pin.disposition === "deliver" && stored.storageKey) {
        const file = await stat(this.#safeStoragePath(stored.storageKey)).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!file?.isFile() || file.size !== stored.byteLength) throw artifactError("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `「${pin.title}」v${version} 正文不完整，已保留子任务。`, 409);
      }
    }
    revalidate();
    const receipt = pin.referenceOnly ? this.#sameProjectArtifact(this.context(context), pin.artifactId)
      : await this.transferOwnership(context,pin.artifactId,{scope:"task",taskId:operation.parentTaskId,
          expectedResourceVersion:pin.resourceVersion,idempotencyKey:`child-delivery:${operation.operationId}:${pin.artifactId}`});
    this.store.runInTransaction(() => {
      revalidate();
      const references = this.store.listArtifactReferences({ artifactId: pin.artifactId });
      for (const { version } of selected) {
        const stored = this.store.getArtifactVersion(pin.artifactId, version);
        if (!references.some(ref => ref.taskId === operation.parentTaskId && !ref.revokedAt
          && ref.relation === "handoff" && ref.versionPolicy === "fixed"
          && ref.pinnedVersion === version && ref.pinnedHash === stored.contentHash)) {
          this.createReference(context,pin.artifactId,{taskId:operation.parentTaskId,relation:"handoff",versionPolicy:"fixed",version});
        }
        if (pin.disposition === "deliver") storeArtifactPins(this.store.db, "delivery", operation.parentTaskId,
          operation.taskId, operation.projectId, [{ artifactId: pin.artifactId, version, contentHash: stored.contentHash }]);
      }
    });
    return {artifactId:pin.artifactId,resourceVersion:receipt.resourceVersion};
  }

  async transferOwnership(...args) { return this.#runDatabaseSteps(this.transferOwnershipDatabaseSteps(...args)); }

  *transferOwnershipDatabaseSteps(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const sessionId = context.sessionId ?? `local-actor:${context.actorId}`;
    const key = requiredText(input.idempotencyKey, "idempotencyKey");
    const requestHash = sha256(Buffer.from(JSON.stringify({ artifactId, ...input })));
    const artifact = this.#sameProjectArtifact(context, artifactId);
    const prior = this.store.selectOne("SELECT * FROM artifact_ownership_operations WHERE session_id=? AND idempotency_key=?", [sessionId, key]);
    if (prior) {
      if (prior.request_hash !== requestHash) throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "Ownership operation key changed.", 409);
      return { ...JSON.parse(prior.receipt_json), idempotentReplay: true };
    }
    this.#assertCanManageArtifact(context, artifact);
    if (artifact.status !== "active" || artifact.visibility === "repository_tracked") throw artifactError("ARTIFACT_OWNERSHIP_FORBIDDEN", "Only active stored Artifacts may change ownership.", 409);
    if (artifact.resourceVersion !== input.expectedResourceVersion) throw artifactError("ARTIFACT_RESOURCE_VERSION_CONFLICT", "Artifact ownership revision changed.", 409);
    const scope = enumValue(input.scope, ARTIFACT_SCOPES, "ARTIFACT_SCOPE_INVALID");
    const next = { ...artifact, scope, boundTaskId: null, boundSessionId: null,
      visibility: scope === "project" ? "project_private" : scope === "task" ? "task_private" : "session_private" };
    if (scope === "task") next.boundTaskId = requiredText(input.taskId ?? context.taskId, "taskId");
    if (scope === "session") next.boundSessionId = requiredText(input.sessionId ?? context.sessionId, "sessionId");
    this.#validateBinding(context.projectId, next.visibility, next);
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
        this.#validateBinding(currentContext.projectId, next.visibility, next);
        this.#assertCanManageArtifact(currentContext, next);
        for (const { version, prepared } of moved) {
          this.store.relocateArtifactVersion(artifactId, version.version, version.storageKey, prepared.storageKey);
          this.store.updateArtifactContentOperation(prepared.operationId, "completed");
        }
        const updated = this.store.updateArtifact(artifactId, { scope, visibility: next.visibility,
          boundTaskId: next.boundTaskId, boundSessionId: next.boundSessionId, updatedAt: this.clock() });
        if (scope === "task" && context.kind === "worker") this.createReference(contextInput, artifactId, {
          taskId: next.boundTaskId, relation: "implementation_spec", versionPolicy: "fixed", version: updated.currentVersion
        });
        this.#indexArtifact(updated);
        this.#audit(currentContext, artifactId, "artifact.ownership_changed", {
          idempotencyKey: key, from: { scope: artifact.scope, taskId: artifact.boundTaskId, sessionId: artifact.boundSessionId },
          to: { scope, taskId: next.boundTaskId, sessionId: next.boundSessionId }
        });
        receipt = { artifactId, scope, projectId: updated.projectId, taskId: updated.boundTaskId,
          sessionId: updated.boundSessionId, resourceVersion: updated.resourceVersion,
          auditAction: "artifact.ownership_changed", idempotencyKey: key, idempotentReplay: false };
        this.store.db.run("INSERT INTO artifact_ownership_operations VALUES (?, ?, ?, ?)", [sessionId, key, requestHash, JSON.stringify(receipt)]);
      });
    } catch (error) {
      for (const { prepared } of moved) yield { kind: "rollback", prepared, error };
      throw error;
    }
    for (const { version } of moved) yield { kind: "retire", version, sourceTaskId: artifact.boundTaskId };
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
        expectedResourceVersion: artifact.resourceVersion, scope: artifactScope(visibility),
        taskId: artifact.boundTaskId, sessionId: artifact.boundSessionId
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
    const updated = this.store.updateArtifact(artifact.artifactId, { status: "superseded", updatedAt: this.clock() });
    this.#indexArtifact(updated);
    this.#audit(context, artifact.artifactId, "artifact.superseded", {});
    return this.present(updated);
  }

  revokeArtifact(contextInput, artifactId, reason) {
    const context = this.context(contextInput);
    const artifact = this.#sameProjectArtifact(context, artifactId);
    this.#assertCanManageArtifact(context, artifact);
    const updated = this.store.updateArtifact(artifact.artifactId, { status: "revoked", updatedAt: this.clock() });
    this.#indexArtifact(updated);
    notifyArtifactRetention(this.store.db);
    this.#audit(context, artifact.artifactId, "artifact.revoked", { reason: requiredText(reason, "reason") });
    return this.present(updated);
  }

  #parentDeletionContext(input) {
      const operation = this.store.getTaskDeletionOperation(input.operationId);
      const task = this.store.getTask(operation?.taskId);
      const logical = this.store.getLogicalSession(input.actorId);
      const session = logical && this.store.getSession(logical.legacySessionId);
      let ancestor = task;
      const visited = new Set();
      while (ancestor?.parent_task_id && ancestor.parent_task_id !== session?.taskId && !visited.has(ancestor.id)) {
        visited.add(ancestor.id); ancestor = this.store.getTask(ancestor.parent_task_id);
      }
      if (operation?.state !== "running" || task?.deletion_status !== "deleting"
        || operation.input.actor?.type !== "parent_session" || operation.input.actor.id !== logical?.logicalSessionId
        || logical?.activeBinding?.state !== "active" || logical.archived || session?.archived || session?.deletedAt
        || ancestor?.parent_task_id !== session?.taskId || task.project_id !== session?.projectId) {
        throw artifactError("TASK_DELETE_FORBIDDEN", "Artifact 删除必须绑定当前父会话的删除作业。", 403);
      }
      return { kind: "parent_task_deletion", actorId: logical.logicalSessionId, sessionId: session.id, taskId: task.id, projectId: task.project_id,
        operationId: operation.operationId, artifactIds: operation.input.target?.artifactIds ?? [] };
  }

  taskDisposalPlanDatabase(contextInput, taskIdValue, disposition) {
    const context = this.context(contextInput);
    const taskId = requiredText(taskIdValue, "taskId");
    if (context.kind === "parent_task_deletion" && context.taskId !== taskId) throw artifactError("TASK_DELETE_FORBIDDEN", "删除作业不拥有此 Task。", 403);
    const task = this.store.getTask(taskId);
    if (!task || task.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Task not found for Artifact disposal.", 404);
    }
    if (!["delete", "project", "retain"].includes(disposition)) {
      throw artifactError("TASK_ARTIFACT_DISPOSITION_INVALID", `Unsupported Artifact disposition: ${disposition}`, 400);
    }
    const artifacts = this.store.listTaskDeletionBlockingAssociations(taskId).artifacts
      .map((item) => this.store.getArtifact(item.artifactId))
      .filter(Boolean);
    return { taskId, disposition, artifacts };
  }

  commitTaskDisposalDatabase(contextInput, taskId, disposition) {
    const plan = this.taskDisposalPlanDatabase(contextInput, taskId, disposition), context = this.context(contextInput);
    if (disposition === "project") throw new TypeError("Ownership relocation requires its file phases.");
    if (disposition === "delete") for (const artifact of plan.artifacts) {
      const updated = this.store.updateArtifact(artifact.artifactId, { status: "revoked", boundTaskId: null, boundSessionId: null, updatedAt: this.clock() });
      this.#indexArtifact(updated); this.#audit(context, artifact.artifactId, "artifact.revoked", { reason: "task_deleted", taskId });
    }
    return { disposition, artifactIds: plan.artifacts.map(value => value.artifactId) };
  }

  async disposeBoundArtifactsForTaskDeletion(contextInput, taskIdValue, disposition) {
    const context = this.context(contextInput);
    const taskId = requiredText(taskIdValue, "taskId");
    if (context.kind === "parent_task_deletion" && context.taskId !== taskId) throw artifactError("TASK_DELETE_FORBIDDEN", "删除作业不拥有此 Task。", 403);
    const task = this.store.getTask(taskId);
    if (!task || task.project_id !== context.projectId) {
      throw artifactError("ARTIFACT_TASK_NOT_FOUND", "Task not found for Artifact disposal.", 404);
    }
    if (!["delete", "project", "retain"].includes(disposition)) {
      throw artifactError("TASK_ARTIFACT_DISPOSITION_INVALID", `Unsupported Artifact disposition: ${disposition}`, 400);
    }
    const artifacts = this.store.listTaskDeletionBlockingAssociations(taskId).artifacts
      .map((item) => this.store.getArtifact(item.artifactId))
      .filter(Boolean);
    if (disposition === "retain") {
      return { disposition, artifactIds: artifacts.map((artifact) => artifact.artifactId) };
    }
    const updated = [];
    for (const artifact of artifacts) {
      const patch = disposition === "delete"
        ? { status: "revoked", boundTaskId: null, boundSessionId: null, updatedAt: this.clock() }
        : {
            visibility: "project_private", scope: "project",
            boundTaskId: null, boundSessionId: null, updatedAt: this.clock()
          };
      if (disposition === "project") await this.transferOwnership(contextInput, artifact.artifactId, {
        scope: "project", expectedResourceVersion: artifact.resourceVersion,
        idempotencyKey: `task-deletion:${taskId}:${artifact.artifactId}:${artifact.resourceVersion}`
      });
      const next = disposition === "project" ? this.store.getArtifact(artifact.artifactId)
        : this.store.updateArtifact(artifact.artifactId, patch);
      this.#indexArtifact(next);
      this.#audit(context, artifact.artifactId,
        disposition === "delete" ? "artifact.revoked" : "artifact.moved_to_project",
        { reason: "task_deleted", taskId });
      updated.push(artifact.artifactId);
    }
    return { disposition, artifactIds: updated };
  }

  acknowledgePendingReference(contextInput, referenceId) {
    const context = this.context(contextInput);
    const reference = this.store.getArtifactReference(requiredText(referenceId, "referenceId"));
    if (!reference || reference.projectId !== context.projectId) throw artifactError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
    this.#assertCanManageReference(context, reference);
    if (!reference.pendingVersion) return reference;
    const updated = this.store.updateArtifactReference(reference.referenceId, {
      pinnedVersion: reference.pendingVersion, pinnedHash: reference.pendingHash,
      pendingVersion: null, pendingHash: null
    });
    this.#audit(context, reference.artifactId, "artifact.reference_update_acknowledged", { referenceId }, reference.pinnedVersion, updated.pinnedVersion);
    return updated;
  }

  indexForSession(session) {
    return buildArtifactContextIndex({ store: this.store, session });
  }

  present(artifact) {
    if (!artifact) return null;
    return {
      ...artifact,
      versions: this.store.listArtifactVersions(artifact.artifactId),
      references: this.store.listArtifactReferences({ artifactId: artifact.artifactId, includeRevoked: true }),
      audit: this.store.listArtifactAudit(artifact.projectId, artifact.artifactId).slice(0, 100)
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
    if (["localFile", "export"].includes(kind)) {
      ({ artifact, version } = this.referenceAuthorizer.authorize(context, { artifactId, version: input.version,
        contentHash: input.contentHash, referenceId: input.referenceId }));
    } else {
      artifact = this.#readableArtifact(context, artifactId);
      version = this.store.getArtifactVersion(artifactId, input.version);
      if (!version || !safeHashEqual(version.contentHash, input.contentHash)) throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "An exact immutable Artifact version is required.", 409);
    }
    if (kind !== "localFile" && !version.storageKey) throw artifactError("ARTIFACT_MATERIALIZE_UNAVAILABLE", "Artifact has no stored content.", 409);
    if (["download", "materialize", "promote"].includes(kind) && version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_EXPORT_LIMIT", "File operation is limited to 16 MiB.", 413);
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
    if (details.contentHash !== plan.version.contentHash || details.byteLength !== plan.version.byteLength) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "File proof changed.", 409);
    const actions = { download: "artifact.user_downloaded", export: "artifact.exported", materialize: "artifact.materialized", promote: "artifact.promoted_to_repository" };
    const action = actions[kind];
    if (!action) throw new TypeError("Unsupported file receipt.");
    let promotionId = null;
    if (kind === "promote") {
      promotionId = `artifact_promotion:${this.idFactory()}`;
      this.store.db.run("INSERT INTO artifact_repository_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [promotionId, details.repositoryPath, details.path, id, plan.version.version, plan.version.contentHash,
          plan.context.sessionId, JSON.stringify(plan.authorization), this.clock()]);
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
        results.push({ version: version.version, ok: buffer.byteLength === version.byteLength && sha256(buffer) === version.contentHash });
      } catch (error) {
        results.push({ version: version.version, ok: false, error: error.code ?? error.message });
      }
    }
    return { artifactId, ok: results.every((item) => item.ok), versions: results };
  }

  // Called only behind the authenticated, exact-message resource route. This
  // is a read-only preview, not an export or an Agent ownership mutation.
  messageImageDatabase({ sessionId, artifactId, version, contentHash, messageCreatedAt }) {
    const authorize = () => {
      const artifact = this.store.getArtifact(artifactId);
      const currentSession = this.store.getSession(sessionId);
      if (!artifact || artifact.status === "revoked" || !currentSession || currentSession.deletedAt
          || (artifact.projectId ? artifact.projectId !== currentSession.projectId
            : ![currentSession.id, currentSession.logicalSessionId].filter(Boolean).includes(artifact.boundSessionId))) {
        throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Message image is unavailable.", 404);
      }
      return artifact;
    };
    authorize();
    if (version == null) {
      // Legacy unversioned links bind to the immutable version available when
      // that reply was written, never to a later published image.
      if (!messageCreatedAt || !Number.isFinite(Date.parse(messageCreatedAt))) {
        throw artifactError("MESSAGE_IMAGE_VERSION_REQUIRED", "Image version is unavailable.", 404);
      }
      version = this.store.selectOne(
        "SELECT version FROM artifact_versions WHERE artifact_id=? AND created_at<=? ORDER BY version DESC LIMIT 1",
        [artifactId, messageCreatedAt])?.version;
    }
    const selected = version == null ? null : this.store.getArtifactVersion(artifactId, version);
    if (!selected?.storageKey || (contentHash != null && selected.contentHash !== contentHash)
        || selected.byteLength <= 0 || selected.byteLength > 16 * 1024 * 1024
        || !["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/svg+xml"].includes(selected.mimeType)) {
      throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Message image is unavailable.", 404);
    }
    return { version: selected };
  }

  async readMessageImage({ sessionId, artifactId, version, contentHash, messageCreatedAt }) {
    const authorize = () => {
      const artifact = this.store.getArtifact(artifactId);
      const currentSession = this.store.getSession(sessionId);
      if (!artifact || artifact.status === "revoked" || !currentSession || currentSession.deletedAt
          || (artifact.projectId ? artifact.projectId !== currentSession.projectId
            : ![currentSession.id, currentSession.logicalSessionId].filter(Boolean).includes(artifact.boundSessionId))) {
        throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Message image is unavailable.", 404);
      }
      return artifact;
    };
    authorize();
    if (version == null) {
      // Legacy unversioned links bind to the immutable version available when
      // that reply was written, never to a later published image.
      if (!messageCreatedAt || !Number.isFinite(Date.parse(messageCreatedAt))) {
        throw artifactError("MESSAGE_IMAGE_VERSION_REQUIRED", "Image version is unavailable.", 404);
      }
      version = this.store.selectOne(
        "SELECT version FROM artifact_versions WHERE artifact_id=? AND created_at<=? ORDER BY version DESC LIMIT 1",
        [artifactId, messageCreatedAt])?.version;
    }
    const selected = version == null ? null : this.store.getArtifactVersion(artifactId, version);
    if (!selected?.storageKey || (contentHash != null && selected.contentHash !== contentHash)
        || selected.byteLength <= 0 || selected.byteLength > 16 * 1024 * 1024
        || !["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/svg+xml"].includes(selected.mimeType)) {
      throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Message image is unavailable.", 404);
    }
    // Reuse the existing bounded immutable-content integrity reader.
    const page = await this.#readPinnedPage(selected, { offset: 0, limit: selected.byteLength, format: "base64" });
    authorize();
    if (page.nextOffset != null) throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Image is incomplete.", 409);
    const image = messageImageBytes(Buffer.from(page.content, "base64"), selected.mimeType);
    return { ...image, fileName: `image.${image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.split("/")[1]}`,
      artifactId, version: selected.version, contentHash: selected.contentHash };
  }

  async downloadForUser(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    if (context.kind !== "local_user" || input.confirmed !== true) throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Explicit user export required.", 403);
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.store.getArtifactVersion(artifactId, input.version);
    if (!version?.storageKey || !safeHashEqual(version.contentHash, input.contentHash ?? "")) throw artifactError("ARTIFACT_EXPORT_UNAVAILABLE", "No matching stored version.", 409);
    if (version.byteLength > 16 * 1024 * 1024 || (this.userDownloads ?? 0) >= 2) throw artifactError("ARTIFACT_EXPORT_LIMIT", "Export limit exceeded.", 413);
    this.userDownloads = (this.userDownloads ?? 0) + 1;
    try {
      const bytes = await readFile(this.#safeStoragePath(version.storageKey));
      this.#readableArtifact(this.context(contextInput), artifactId);
      if (bytes.length !== version.byteLength || !safeHashEqual(sha256(bytes), version.contentHash)) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Export integrity failed.", 409);
      this.#audit(context, artifactId, "artifact.user_downloaded", { version: version.version, contentHash: version.contentHash, byteLength: bytes.length }, version.version, version.version);
      return { schemaVersion: 1, mimeType: version.mimeType, dataBase64: bytes.toString("base64"), fileName: artifactSuggestedFilename(artifact.title, version.mimeType) };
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
    if (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash) {
      throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Artifact export failed integrity verification.", 409);
    }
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
    await rename(temp, destination);
    this.#audit(context, artifact.artifactId, "artifact.exported", {
      destinationPath: destination, repositoryId: null, contentHash: version.contentHash
    }, version.version, version.version);
    return { artifactId: artifact.artifactId, version: version.version, contentHash: version.contentHash, destinationPath: destination, repositoryWrite: false };
  }

  async promoteToRepository(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const authorize = () => authorizeArtifactPromotion({ store: this.store, sessionId: context.sessionId,
      currentTurnId: contextInput.turnExecutionId, eventId: input.eventId, sequence: input.sequence,
      path: input.path });
    authorize();
    const artifact = this.#readableArtifact(context, artifactId);
    const version = this.store.getArtifactVersion(artifactId, input.version);
    if (!version?.storageKey || !/^[a-f0-9]{64}$/.test(input.contentHash ?? "") || !safeHashEqual(version.contentHash, input.contentHash)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "Promotion requires an exact stored Artifact version/hash.", 409);
    }
    if (version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_PROMOTION_TOO_LARGE", "Promotion is limited to 16 MiB.", 413);
    const content = await readFile(this.#safeStoragePath(version.storageKey));
    if (content.length !== version.byteLength || sha256(content) !== version.contentHash) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Promotion content failed SHA-256 verification.", 409);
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
      this.store.db.run("INSERT INTO artifact_repository_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [promotionId, destination.repositoryPath, destination.path, artifactId, version.version,
          version.contentHash, current.sessionId, JSON.stringify(authorization), this.clock()]);
      this.#audit(current, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, ...destination, contentHash: version.contentHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: version.contentHash,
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
    if (!version?.storageKey || !/^[a-f0-9]{64}$/u.test(input.contentHash ?? "")
      || !safeHashEqual(version.contentHash, input.contentHash)) {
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
    const existing = this.store.selectOne(
      "SELECT * FROM artifact_repository_promotions WHERE promotion_id=?",
      [promotionId]
    );
    if (existing) {
      if (existing.repository_path !== repositoryPath || existing.target_path !== path
        || existing.artifact_id !== artifactId || existing.version !== version.version
        || existing.content_hash !== version.contentHash) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "This tracking decision was already used for different content.", 409);
      }
      return { promotionId, artifactId, version: version.version, contentHash: version.contentHash,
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
      contentHash: version.contentHash,
      ...(sourceRepositoryPath !== repositoryPath ? { sourceRepositoryPath, integrationJobId: input.integrationJobId } : {})
    };
    this.store.runInTransaction(() => {
      this.store.db.run("INSERT INTO artifact_repository_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [promotionId, repositoryPath, path, artifactId, version.version, version.contentHash,
          authorization.sessionId, JSON.stringify(authorization), this.clock()]);
      this.#audit(context, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, repositoryPath, path, contentHash: version.contentHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: version.contentHash,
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
    if (!version?.storageKey || !/^[a-f0-9]{64}$/u.test(input.contentHash ?? "")
      || !safeHashEqual(version.contentHash, input.contentHash)) {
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
    if (storedContent.byteLength !== version.byteLength || sha256(storedContent) !== version.contentHash
      || sha256(repositoryContent) !== version.contentHash) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "The repository file no longer matches the approved Artifact version.", 409);
    }
    const promotionId = `artifact_promotion:worktree:${sha256(Buffer.from(decisionId, "utf8"))}`;
    const existing = this.store.selectOne(
      "SELECT * FROM artifact_repository_promotions WHERE promotion_id=?",
      [promotionId]
    );
    if (existing) {
      if (existing.repository_path !== repositoryPath || existing.target_path !== path
        || existing.artifact_id !== artifactId || existing.version !== version.version
        || existing.content_hash !== version.contentHash) {
        throw artifactError("ARTIFACT_IDEMPOTENCY_CONFLICT", "This tracking decision was already used for different content.", 409);
      }
      return { promotionId, artifactId, version: version.version, contentHash: version.contentHash,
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
      contentHash: version.contentHash,
      ...(sourceRepositoryPath !== repositoryPath ? { sourceRepositoryPath, integrationJobId: input.integrationJobId } : {})
    };
    this.store.runInTransaction(() => {
      this.store.db.run("INSERT INTO artifact_repository_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [promotionId, repositoryPath, path, artifactId, version.version, version.contentHash,
          authorization.sessionId, JSON.stringify(authorization), this.clock()]);
      this.#audit(context, artifact.artifactId, "artifact.promoted_to_repository", {
        promotionId, repositoryPath, path, contentHash: version.contentHash, authorization
      }, version.version, version.version);
    });
    return { promotionId, artifactId, version: version.version, contentHash: version.contentHash,
      repositoryPath, path, staged: false, committed: false, idempotentReplay: false,
      auditAction: "artifact.promoted_to_repository" };
  }

  verifyRepositoryPromotion({ repositoryPath, path, contentHash }) {
    const rows = this.store.selectAll("SELECT * FROM artifact_repository_promotions WHERE repository_path=? AND target_path=? AND content_hash=?", [repositoryPath, path, contentHash]);
    return rows.some(row => {
      const artifact = this.store.getArtifact(row.artifact_id);
      const version = this.store.getArtifactVersion(row.artifact_id, row.version);
      return artifact?.status === "active" && version?.contentHash === contentHash
        && (() => { const evidence = JSON.parse(row.authorization_json); return Boolean(evidence.eventId && evidence.sessionId && evidence.turnId && evidence.path === path); })();
    });
  }

  async materialize(contextInput, artifactId, input = {}) {
    const context = this.context(contextInput);
    const artifact = this.#readableArtifact(context, artifactId);
    const versionNumber = boundedInteger(input.version, 1, Number.MAX_SAFE_INTEGER, null, "version");
    const hash = requiredText(input.contentHash, "contentHash");
    const version = this.store.getArtifactVersion(artifactId, versionNumber);
    if (!version || !/^[a-f0-9]{64}$/.test(hash) || !safeHashEqual(version.contentHash, hash)) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "An exact immutable Artifact version and SHA-256 are required.", 409);
    }
    if (!version.storageKey) throw artifactError("ARTIFACT_MATERIALIZE_UNAVAILABLE", "Artifact has no stored content.", 409);
    if (version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_MATERIALIZE_TOO_LARGE", "Materialization is limited to 16 MiB.", 413);
    const buffer = await readFile(this.#safeStoragePath(version.storageKey));
    if (buffer.length !== version.byteLength || sha256(buffer) !== hash) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Stored content does not match the fixed version.", 409);
    const current = this.context(contextInput);
    this.#readableArtifact(current, artifactId);
    const session = current.sessionId ? this.store.getSession(current.sessionId) : null;
    const receipt = await materializeArtifactBytes({ cwd: session?.external?.cwd, relativePath: input.path, content: buffer });
    this.#audit(current, artifact.artifactId, "artifact.materialized", { ...receipt, contentHash: hash }, versionNumber, versionNumber);
    return { artifactId, version: versionNumber, contentHash: hash, ...receipt, auditAction: "artifact.materialized" };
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
    if (version.storageKey && Number(info.size) !== Number(version.byteLength)) {
      throw artifactError("ARTIFACT_INTEGRITY_FAILED", "The Artifact file size no longer matches its recorded version.", 409);
    }

    return {
      artifactId: artifact.artifactId,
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

  restoreEntryAuthorityDatabase(contextInput, input, entry) {
    const { context } = this.backupScopeDatabase(contextInput, input), artifact = entry?.artifact;
    if (!artifact || artifact.projectId !== context.projectId || !Array.isArray(entry.versions) || entry.versions.length > 256) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Invalid backup entry.", 400);
    enumValue(artifact.visibility, VISIBILITIES, "ARTIFACT_VISIBILITY_INVALID");
    artifactScope(artifact.visibility, artifact.scope); this.#validateBinding(context.projectId, artifact.visibility, artifact);
    const current = this.store.getArtifact(artifact.artifactId);
    if (current && current.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Artifact belongs to another Project.", 403);
    for (const version of entry.versions) {
      if (!Number.isSafeInteger(version.version) || version.version < 1 || !/^[a-f0-9]{64}$/.test(version.contentHash)
        || !Number.isSafeInteger(version.byteLength) || version.byteLength < 0) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Invalid immutable backup version.", 400);
      const existing = this.store.getArtifactVersion(artifact.artifactId, version.version);
      if (existing && (existing.contentHash !== version.contentHash || existing.byteLength !== version.byteLength)) throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup conflicts with an immutable revision.", 409);
    }
    for (const reference of entry.references ?? []) {
      const target = reference.taskId ? this.store.getTask(reference.taskId) : this.store.getSession(reference.sessionId);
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
    await mkdir(destination, { recursive: false, mode: 0o700 });
    const artifacts = this.store.listArtifactsByProject(context.projectId, { includeRevoked: true });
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
            if (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash) {
              throw artifactError("ARTIFACT_INTEGRITY_FAILED", `Backup integrity failed for ${artifact.artifactId} v${version.version}.`, 409);
            }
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
    const manifest = readArtifactBackupManifest(await readFile(join(source, "manifest.json"), "utf8"));
    if (manifest?.format !== PROJECT_BACKUP_FORMAT) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Unsupported Artifact backup format.", 400);
    if (manifest.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Backup belongs to another Project; restore will not widen access.", 403);
    const verified = [];
    for (const entry of manifest.artifacts ?? []) {
      if (entry.artifact?.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Backup contains a cross-Project Artifact.", 403);
      const existing = this.store.getArtifact(entry.artifact.artifactId);
      if (existing && existing.projectId !== context.projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Stable Artifact ID already belongs to another Project.", 403);
      this.#validateBinding(context.projectId, entry.artifact.visibility, entry.artifact);
      for (const version of entry.versions ?? []) {
        if (!version.backupPath) continue;
        const path = resolve(source, version.backupPath);
        if (!path.startsWith(`${source}/`)) throw artifactError("ARTIFACT_BACKUP_FORMAT_INVALID", "Backup content path escaped its bundle.", 400);
        const buffer = await readFile(path);
        if (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash) {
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
      if (!current) {
        this.store.createArtifactMetadata({
          artifactId: artifact.artifactId, projectId: context.projectId, title: artifact.title,
          summary: artifact.summary, visibility: artifact.visibility, scope: artifact.scope,
          kind: artifact.kind, categoryPath: artifact.categoryPath, tags: artifact.tags,
          aliases: artifact.aliases, keywords: artifact.keywords, boundTaskId: artifact.boundTaskId,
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
          if (existingVersion.contentHash !== version.contentHash || existingVersion.byteLength !== version.byteLength) {
            throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup conflicts with an existing immutable revision.", 409);
          }
          if (item && existingVersion.storageKey) {
            let intact = false;
            try {
              const currentBuffer = await readFile(this.#safeStoragePath(existingVersion.storageKey));
              intact = currentBuffer.byteLength === existingVersion.byteLength && sha256(currentBuffer) === existingVersion.contentHash;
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
        status: artifact.status, updatedAt: this.clock()
      });
      for (const reference of entry.references ?? []) {
        if (this.store.getArtifactReference(reference.referenceId)) continue;
        if (reference.taskId && !this.store.getTask(reference.taskId)) continue;
        if (reference.sessionId && !this.store.getSession(reference.sessionId)) continue;
        const created = this.store.createArtifactReference({
          referenceId: reference.referenceId, artifactId: artifact.artifactId, projectId: context.projectId,
          taskId: reference.taskId, sessionId: reference.sessionId, relation: reference.relation,
          required: reference.required, versionPolicy: reference.versionPolicy,
          pinnedVersion: reference.pinnedVersion, pinnedHash: reference.pinnedHash,
          actorId: context.actorId, authorizedAt: reference.authorizedAt ?? this.clock()
        });
        if (reference.revokedAt) this.store.updateArtifactReference(created.referenceId, {
          revokedAt: reference.revokedAt, revokedByActorId: reference.revokedByActorId ?? context.actorId,
          revocationReason: reference.revocationReason ?? "Restored revoked reference"
        });
      }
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
        const buffer = await readFile(finalPath);
        if (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash) {
          recovered.push({ operationId: operation.operation_id, action: "integrity_failed", errorCode: "ARTIFACT_INTEGRITY_FAILED" });
          continue;
        }
        await unlink(tempPath).catch(() => {});
        this.store.updateArtifactContentOperation(operation.operation_id, "completed");
        recovered.push({ operationId: operation.operation_id, action: "completed_existing_metadata" });
        continue;
      }
      await unlink(tempPath).catch(() => {});
      const referenced = this.store.selectOne(`SELECT 1 FROM artifact_versions WHERE storage_key = ?`, [storageKey]);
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
        const referenced = this.store.selectOne(`SELECT 1 FROM artifact_versions WHERE storage_key = ?`, [storageKey]);
        if (referenced) continue;
        const path = this.#safeStoragePath(storageKey);
        const info = await stat(path);
        this.store.appendArtifactStorageAudit({
          auditId: `artifact_storage_audit:${this.idFactory()}`,
          action: "orphan_content_detected",
          storageKey,
          contentHash: entry.name,
          byteLength: info.size,
          details: { retained: true, path },
          createdAt: this.clock()
        });
        detected.push({ action: "orphan_content_detected", storageKey, contentHash: entry.name, byteLength: info.size });
      }
    }
    const filesRoot = join(this.contentRoot, "files");
    for (const entry of await readdir(filesRoot, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      if (!entry.isFile()) continue;
      const storageKey = join("files", entry.name);
      if (this.store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? UNION ALL SELECT 1 FROM child_artifact_cleanup_files WHERE storage_key=? LIMIT 1", [storageKey, storageKey])) continue;
      const path = this.#safeStoragePath(storageKey);
      if (this.store.selectOne("SELECT 1 FROM artifact_content_operations WHERE final_path = ? AND status IN ('prepared', 'file_committed')", [path])) continue;
      const buffer = await readFile(path);
      const contentHash = sha256(buffer);
      this.store.appendArtifactStorageAudit({
        auditId: `artifact_storage_audit:${this.idFactory()}`, action: "orphan_content_detected",
        storageKey, contentHash, byteLength: buffer.length,
        details: { retained: true, path }, createdAt: this.clock()
      });
      detected.push({ action: "orphan_content_detected", storageKey, contentHash, byteLength: buffer.length });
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
          if (this.store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key = ?", [child])) continue;
          const path = this.#safeStoragePath(child);
          if (this.store.selectOne("SELECT 1 FROM artifact_content_operations WHERE final_path = ? AND status IN ('prepared', 'file_committed')", [path])) continue;
          const buffer = await readFile(path);
          const contentHash = sha256(buffer);
          this.store.appendArtifactStorageAudit({
            auditId: `artifact_storage_audit:${this.idFactory()}`, action: "orphan_content_detected",
            storageKey: child, contentHash, byteLength: buffer.length,
            details: { retained: true, path }, createdAt: this.clock()
          });
          detected.push({ action: "orphan_content_detected", storageKey: child, contentHash, byteLength: buffer.length });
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
    const rows = this.store.selectAll(
      `SELECT artifact_id, version FROM artifact_versions WHERE storage_key IS NOT NULL
       ${after ? "AND (artifact_id > ? OR (artifact_id = ? AND version > ?))" : ""}
       ORDER BY artifact_id, version LIMIT ?`,
      [...(after ? [after.artifactId, after.artifactId, after.version] : []), limit]
    );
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
    if (content.byteLength !== version.byteLength || sha256(content) !== version.contentHash) {
      throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Artifact filename migration failed content verification.", 409);
    }
    const prepared = await this.#prepareContent(artifact.artifactId, version.version, content, title, version.mimeType, artifact);
    try {
      const destination = await readFile(this.#safeStoragePath(prepared.storageKey));
      if (destination.byteLength !== version.byteLength || sha256(destination) !== version.contentHash) {
        throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Destination content failed migration verification.", 409);
      }
      return prepared;
    } catch (error) { await this.#rollbackPrepared(prepared, error); throw error; }
  }

  async relocateRetiredArtifact(...args) { return this.#runDatabaseSteps(this.relocateRetiredDatabaseSteps(...args)); }

  *relocateRetiredDatabaseSteps(id, child) {
    const artifact = this.store.getArtifact(id);
    const location = { ...artifact, scope: "project", boundTaskId: null, boundSessionId: null };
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
          this.store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes) VALUES(?,?,?)", [version.storageKey, child, version.byteLength]);
        }
        this.store.db.run("UPDATE child_artifact_lifecycle SET relocated=1 WHERE artifact_id=? AND retired_task_id=?", [id, child]);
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
    yield { kind: "retire", version, sourceTaskId: artifact.boundTaskId };
    return this.store.getArtifactVersion(artifact.artifactId, version.version);
  }

  async #retireStoredFile(storageKey) {
    if (!this.store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key = ?", [storageKey])) {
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
    const task = this.store.getTask(context.taskId);
    if (!task || task.project_id !== context.projectId
      || task.current_session_id !== context.sessionId
      || task.deletion_status === "deleting") {
      throw artifactError("ARTIFACT_TASK_FORBIDDEN", "Worker Session no longer has an active authoritative Task binding.", 403);
    }
  }

  #assertCanManageArtifact(context, artifact) {
    const closing=this.store.selectOne(`SELECT operation_id FROM child_task_delivery_operations
      WHERE state IN ('queued','running','waiting') AND (child_task_id=? OR EXISTS
        (SELECT 1 FROM sessions s WHERE s.task_id=child_task_id AND s.id=?)) LIMIT 1`,[artifact.boundTaskId ?? null,artifact.boundSessionId ?? null]);
    if(closing && context.kind!=="parent_task_deletion" && context.childDeliveryOperationId!==closing.operation_id) throw artifactError("CHILD_DELIVERY_IN_PROGRESS","子任务正在交付，暂不允许修改其 Artifact。",409);
    if (this.#canManageArtifact(context, artifact)) return;
    if (context.kind !== "worker") throw artifactError("ARTIFACT_WRITE_FORBIDDEN", "Session cannot manage Project Artifacts.", 403);
    throw artifactError(
      "ARTIFACT_READ_ONLY",
      "Artifacts owned by another Task are read-only for this Project Session.",
      403
    );
  }

  #canManageArtifact(context, artifact) {
    if (context.kind === "child_delivery") return artifact.projectId === context.projectId && context.artifactIds.includes(artifact.artifactId)
      && (artifact.scope === "task" && [context.childTaskId, context.taskId].includes(artifact.boundTaskId)
        || artifact.scope === "session" && this.store.getSession(artifact.boundSessionId)?.taskId === context.childTaskId);
    if (context.kind === "assistantChat") return artifact.scope === "session" && artifact.boundSessionId === context.sessionId;
    if (artifact.projectId !== context.projectId) return false;
    if (context.kind === "parent_task_deletion") return context.artifactIds.includes(artifact.artifactId);
    if (["local_user", "platform_admin"].includes(context.kind)) return true;
    if (context.kind === "projectChat") return artifact.scope === "project";
    if (context.kind !== "worker") return false;
    this.#assertActiveWorkerBinding(context);
    return artifact.scope === "project"
      || (artifact.scope === "task" && artifact.boundTaskId === context.taskId);
  }

  #assertCanManageReference(context, reference) {
    if (context.kind === "child_delivery" && context.artifactIds.includes(reference.artifactId) && reference.taskId === context.taskId) return;
    if (["local_user", "platform_admin"].includes(context.kind)) return;
    if (context.kind === "projectChat" && reference.projectId === context.projectId) return;
    if (context.kind === "assistantChat" && reference.sessionId === context.sessionId) return;
    if (context.kind === "worker"
      && ((reference.taskId && reference.taskId === context.taskId)
        || (reference.sessionId && reference.sessionId === context.sessionId))) return;
    throw artifactError("ARTIFACT_REFERENCE_READ_ONLY", "Another Task's Artifact Reference is read-only.", 403);
  }

  #sameProjectArtifact(context, artifactIdValue) {
    const artifact = this.store.getArtifact(requiredText(artifactIdValue, "artifactId"));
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

  #canRead(context, artifact, relatedTaskIds = null) {
    if (context.kind === "child_delivery") return this.#canManageArtifact(context, artifact) ||
      (artifact.projectId === context.projectId && artifact.status === "active" && context.readOnlyOutputIds.includes(artifact.artifactId));
    return artifact.status !== "revoked"
      && ["assistantChat", "projectChat", "worker", "local_user", "platform_admin"].includes(context.kind);
  }

  #canAuthorizeReference(context, artifact) {
    if (context.kind === "child_delivery") return this.#canManageArtifact(context, artifact) ||
      (artifact.projectId === context.projectId && artifact.status === "active" && context.readOnlyOutputIds.includes(artifact.artifactId));
    if (artifact.status === "revoked") return false;
    if (["projectChat", "local_user", "platform_admin"].includes(context.kind)) return true;
    if (context.kind !== "worker") return false;
    return this.#canRead(context, artifact);
  }

  #matchingReferences(context, artifact, relatedTaskIds = null) {
    const references = this.store.listArtifactReferences({ artifactId: artifact.artifactId });
    return references.filter((reference) =>
      (reference.taskId && reference.taskId === context.taskId)
      || (reference.sessionId && reference.sessionId === context.sessionId)
    );
  }

  #tasksRelated(firstTaskId, secondTaskId) {
    if (firstTaskId === secondTaskId) return true;
    const first = this.store.getTask(firstTaskId);
    const second = this.store.getTask(secondTaskId);
    if (!first || !second || first.project_id !== second.project_id) return false;
    return this.store.listTaskDependencies(firstTaskId)
      .some((edge) => edge.target_task_id === secondTaskId)
      || this.store.listTaskDependents(firstTaskId)
        .some((edge) => edge.task_id === secondTaskId);
  }

  #relatedTaskIds(context) {
    if (context.kind !== "worker" || !context.taskId) return null;
    const related = new Set([context.taskId]);
    const current = this.store.getTask(context.taskId);
    if (!current) return related;
    for (const edge of this.store.listTaskDependencies(context.taskId)) related.add(edge.target_task_id);
    for (const edge of this.store.listTaskDependents(context.taskId)) related.add(edge.task_id);
    return related;
  }

  #selectedVersion(context, artifact, requestedVersion, relatedTaskIds = null) {
    let version = requestedVersion == null ? null : boundedInteger(requestedVersion, 1, artifact.currentVersion, null, "version");
    if (context.kind === "worker") {
      const references = this.#matchingReferences(context, artifact, relatedTaskIds);
      const allowed = new Set(references.map((reference) => reference.pinnedVersion));
      version ??= references[0]?.pinnedVersion ?? artifact.approvedVersion ?? artifact.currentVersion;
      if (references.length > 0 && !allowed.has(version)) {
        throw artifactError("ARTIFACT_VERSION_FORBIDDEN", "Requested version is not pinned for this Worker Session.", 403);
      }
    } else {
      version ??= artifact.approvedVersion ?? artifact.currentVersion;
    }
    return this.store.getArtifactVersion(artifact.artifactId, version);
  }

  #ensureProjectScopeReadReference(context, artifact, version) {
    if (!this.#canRead(context, artifact)) {
      throw artifactError("ARTIFACT_READ_FORBIDDEN", "Artifact is not readable by this Session.", 403);
    }
    const existing = this.store.listArtifactReferences({ artifactId: artifact.artifactId })
      .find((reference) => !reference.revokedAt
        && reference.authorizedByActorId === "system:work-scope-read"
        && reference.pinnedVersion === version.version
        && safeHashEqual(reference.pinnedHash, version.contentHash));
    if (existing) return existing;
    const referenceId = `artifact_reference:work-scope:${sha256(Buffer.from(`${artifact.artifactId}\0${version.version}\0${version.contentHash}`))}`;
    const input = {
      referenceId,
      artifactId: artifact.artifactId,
      projectId: artifact.projectId,
      taskId: null,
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

  #presentForContext(context, artifact) {
    const manageable = this.#canManageArtifact(context, artifact);
    return {
      ...this.present(artifact),
      access: {
        read: this.#canRead(context, artifact),
        write: manageable,
        delete: manageable,
        manageReferences: manageable
      }
    };
  }

  #indexArtifact(artifact, body = undefined) {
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
      keywords: artifact.keywords,
      body
    });
  }

  #validateBinding(projectId, visibility, input) {
    const boundTaskId = optionalText(input.boundTaskId);
    const boundSessionId = optionalText(input.boundSessionId);
    if (visibility === "task_private" && !boundTaskId) throw artifactError("ARTIFACT_TASK_REQUIRED", "task_private requires boundTaskId.", 400);
    if (visibility === "session_private" && !boundSessionId) throw artifactError("ARTIFACT_SESSION_REQUIRED", "session_private requires boundSessionId.", 400);
    if (boundTaskId) {
      const task = this.store.getTask(boundTaskId);
      if (!task || task.project_id !== projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Bound Task must belong to the current Project.", 403);
      if (task.deletion_status === "deleting") {
        throw artifactError(
          "TASK_DELETION_IN_PROGRESS",
          "Cannot bind an Artifact while the Task is being deleted.",
          409
        );
      }
    }
    if (boundSessionId) {
      const session = this.store.getSession(boundSessionId);
      if (!session || (session.projectId ?? session.project_id ?? null) !== projectId) throw artifactError("ARTIFACT_CROSS_PROJECT_FORBIDDEN", "Bound Session must belong to the current Project.", 403);
    }
    return { boundTaskId, boundSessionId };
  }

  #advanceLatestApprovedReferences(context, artifact, version, hash, approvalStatus) {
    if (approvalStatus !== "approved") return [];
    const affected = [];
    for (const reference of this.store.listArtifactReferences({ artifactId: artifact.artifactId })) {
      if (reference.versionPolicy !== "latest_approved") continue;
      const task = reference.taskId ? this.store.getTask(reference.taskId) : null;
      const started = Boolean(task?.current_session_id) || ["starting", "running"].includes(task?.execution_status)
        || ["in_progress", "doing", "running"].includes(task?.status);
      if (started) {
        this.store.updateArtifactReference(reference.referenceId, { pendingVersion: version, pendingHash: hash });
        this.#audit(context, artifact.artifactId, "artifact.reference_update_pending", { referenceId: reference.referenceId, taskId: reference.taskId }, reference.pinnedVersion, version);
        affected.push({ referenceId: reference.referenceId, taskId: reference.taskId, action: "approval_required" });
      } else {
        this.store.updateArtifactReference(reference.referenceId, { pinnedVersion: version, pinnedHash: hash, pendingVersion: null, pendingHash: null });
        this.#audit(context, artifact.artifactId, "artifact.reference_advanced", { referenceId: reference.referenceId, taskId: reference.taskId }, reference.pinnedVersion, version);
        affected.push({ referenceId: reference.referenceId, taskId: reference.taskId, action: "advanced" });
      }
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

  async #prepareContent(artifactId, version, buffer, title, mimeType, ownership = null) {
    const hash = sha256(buffer);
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
      if (this.store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? UNION ALL SELECT 1 FROM child_artifact_cleanup_files WHERE storage_key=? LIMIT 1", [storageKey, storageKey])) continue;
      const operationId = `artifact_content_operation:${this.idFactory()}`;
      const tempPath = await ensureArtifactStorageParent(this.contentRoot, join("tmp", `${operationId.replaceAll(":", "-")}.tmp`));
      this.store.createArtifactContentOperation({ operationId, artifactId, version, contentHash: hash, tempPath, finalPath, createdAt: this.clock() });
      const prepared = { operationId, hash, storageKey, finalPath, tempPath, createdFinal: false };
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
      const referenced = this.store.selectOne(`SELECT 1 FROM artifact_versions WHERE storage_key = ?`, [prepared.storageKey]);
      if (!referenced) await unlink(prepared.finalPath).catch(() => {});
    }
    this.store.updateArtifactContentOperation(prepared.operationId, "rolled_back", error?.code ?? "ARTIFACT_METADATA_COMMIT_FAILED");
  }

  async #restoreExistingContent(version, buffer) {
    if (buffer.byteLength !== version.byteLength || sha256(buffer) !== version.contentHash) {
      throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup bytes do not match the existing immutable revision.", 409);
    }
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
    const logicalSessionId = contextInput.logicalSessionId ?? `${context.kind}:${context.actorId}`;
    return {
      ...context,
      productSessionId: context.sessionId,
      logicalSessionId,
      providerBindingId: contextInput.providerBindingId ?? `${context.kind}:local`,
      authorizationRevision: sha256(Buffer.from([
        context.kind, context.actorId, context.projectId, context.sessionId ?? ""
      ].join("\0")))
    };
  }

  async #readPinnedPage(version, { offset, limit, format }) {
    return readVerifiedArtifactPage({
      path: version.storageKey ? this.#safeStoragePath(version.storageKey) : null,
      version, offset, limit, format
    });
  }

  #recordUsage(context, artifact, version, operation, byteOffset, byteLength) {
    if (!context.sessionId) return null;
    const usageId = `artifact_usage:${this.idFactory()}`;
    this.store.recordArtifactUsage({
      usageId, artifactId: artifact.artifactId,
      version: version.version, contentHash: version.contentHash, actorId: context.actorId,
      sessionId: context.sessionId, taskId: context.taskId, operation,
      byteOffset, byteLength, createdAt: this.clock()
    });
    return usageId;
  }

  #audit(context, artifactId, action, details, fromVersion = null, toVersion = null) {
    this.store.appendArtifactAudit({
      auditId: `artifact_audit:${this.idFactory()}`, artifactId, projectId: context.projectId,
      action, actorId: context.actorId, sessionId: context.sessionId, taskId: context.taskId,
      fromVersion, toVersion, details, createdAt: this.clock()
    });
  }
}

export async function readVerifiedArtifactPage({ path, version, offset, limit, format }) {
  if (!version.storageKey) {
    return Object.freeze({ encoding: null, content: null, byteLength: 0, nextOffset: null });
  }
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size !== version.byteLength) {
      throw artifactError("ARTIFACT_CONTENT_INTEGRITY_FAILED", "Artifact content length failed verification.", 409);
    }
    const hash = createHash("sha256");
    const decoder = isTextMime(version.mimeType) ? new TextDecoder("utf-8", { fatal: true }) : null;
    const verificationBuffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, version.byteLength)));
    let position = 0;
    while (position < version.byteLength) {
      const expected = Math.min(verificationBuffer.byteLength, version.byteLength - position);
      const { bytesRead } = await handle.read(verificationBuffer, 0, expected, position);
      if (bytesRead <= 0) throw artifactError("ARTIFACT_CONTENT_INTEGRITY_FAILED", "Artifact content ended before its recorded length.", 409);
      const chunk = verificationBuffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (decoder) {
        try { decoder.decode(chunk, { stream: position + bytesRead < version.byteLength }); }
        catch { throw artifactError("ARTIFACT_TEXT_ENCODING_INVALID", "Artifact text is not valid UTF-8.", 415); }
      }
      position += bytesRead;
    }
    if (!safeHashEqual(hash.digest("hex"), version.contentHash)) {
      throw artifactError("ARTIFACT_CONTENT_INTEGRITY_FAILED", "Artifact content hash failed verification.", 409);
    }
    const requestedBytes = Math.min(limit, Math.max(0, version.byteLength - offset));
    const pageBuffer = Buffer.allocUnsafe(Math.max(1, requestedBytes));
    const { bytesRead } = requestedBytes > 0
      ? await handle.read(pageBuffer, 0, requestedBytes, offset)
      : { bytesRead: 0 };
    let raw = pageBuffer.subarray(0, bytesRead);
    if (format === "text" && raw.byteLength > 0) {
      let completeLength = raw.byteLength;
      while (completeLength > 0) {
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, completeLength));
          break;
        } catch {
          completeLength -= 1;
        }
      }
      if (completeLength === 0) {
        throw artifactError("ARTIFACT_RANGE_INVALID", "The requested text page is too small for the next UTF-8 code point.", 416);
      }
      raw = raw.subarray(0, completeLength);
    }
    const nextOffset = offset + raw.byteLength < version.byteLength ? offset + raw.byteLength : null;
    return Object.freeze({
      encoding: format === "text" ? "utf-8" : "base64",
      content: format === "text"
        ? new TextDecoder("utf-8", { fatal: true }).decode(raw)
        : raw.toString("base64"),
      byteLength: raw.byteLength,
      nextOffset
    });
  } catch (error) {
    if (error.code === "ENOENT") throw artifactError("ARTIFACT_CONTENT_INTEGRITY_FAILED", "Artifact content object is missing.", 409);
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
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
  const derived = visibility === "task_private" ? "task"
    : visibility === "session_private" ? "session" : "project";
  if (explicitScope != null && explicitScope !== derived) {
    throw artifactError("ARTIFACT_SCOPE_INVALID", "Artifact scope and visibility describe different ownership boundaries.", 400);
  }
  const scope = explicitScope ?? derived;
  if (![...ARTIFACT_SCOPES, "session"].includes(scope)) {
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

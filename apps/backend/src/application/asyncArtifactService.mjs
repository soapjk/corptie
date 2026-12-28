import { logError } from "../utils/errorDiagnostics.mjs";
import { PROJECT_BACKUP_FORMAT } from "./artifactBackupManifest.mjs";
import { createHash, randomUUID } from "node:crypto";
import { access, link, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { artifactError, verifyArtifactBytes } from "./artifactAuthorization.mjs";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { integrationTrackingTargets } from "./worktreeIntegrationGraph.mjs";
import { constants } from "node:fs";
import { messageImageBytes } from "./messageImageBytes.mjs";
import { assertArtifactExportOutsideProjects, materializeArtifactBytes, publishArtifactRepositoryFile } from "./artifactMaterialization.mjs";
import { readDownloadChunk, readArtifactDocumentPages, verifyCreationReplay, verifyArtifactFile, readVerifiedArtifactPage, artifactSuggestedFilename, artifactMimeTypeForFilename } from "./artifactService.mjs";
import { AsyncChildArtifactCleanup } from "./asyncChildArtifactCleanup.mjs";
import { artifactAuthorityDTO } from "./artifactAuthorityPort.mjs";
import { artifactDatabaseMethods } from "../store/artifactDomainContract.mjs";
import { reserveArtifactFile, snapshotArtifactFile, snapshotLocalImport } from "./artifactStage.mjs";
import { linkedArtifactVersions } from "./messageResources.mjs";
import { ensureArtifactStorageParent, safeArtifactStoragePath } from "./artifactStorageLayout.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

// An import snapshot is host-only and cannot be supplied in JSON tool arguments.
const importedSnapshot = Symbol("local artifact import");

export class AsyncArtifactService {
  constructor({ store, contentRoot = null, contentRootResolver = null, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
    Object.assign(this, { store: requireKnowledgeStore(store), contentRoot: contentRoot ?? store.layout?.artifactsDirectory,
      clock, idFactory, contentRootResolver, contentFlights: new Set(), hostFlights: new Set() });
    this.unsubscribeIndex = store.onArtifactIndexChanged?.(() => this.scheduleIndex());
    this.childCleanup = new AsyncChildArtifactCleanup(store, () => this.contentRoot, (id, child) => this.relocateRetiredArtifact(id, child));
  }
  async initialize({ performMaintenance = true } = {}) {
    this.contentRoot ??= this.contentRootResolver?.();
    if (!this.contentRoot) throw new TypeError("Artifact content root is required.");
    await mkdir(join(this.contentRoot, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.contentRoot, "tmp"), { recursive: true, mode: 0o700 });
    return performMaintenance ? this.runStartupMaintenance() : [];
  }
  runStartupMaintenance() {
    if (this.startupMaintenance) return this.startupMaintenance;
    this.startupMaintenance = (async () => {
      const recovered = await this.ensureContentRecovery();
      this.childCleanup.start(); this.scheduleIndex();
      const state = await this.store.readArtifactStartupMaintenanceState();
      this.searchIndexRebuildPromise = state.search?.completedAt ? Promise.resolve({ indexedArtifacts: 0, skipped: "already_current" })
        : this.rebuildSearchIndex().then(async result => { if (!this.closed && !this.paused) await knowledgeCommand(this.store, "markArtifactMaintenanceComplete", ["search"]); return result; })
          .catch(error => { this.searchIndexRebuildError = error; return { indexedArtifacts: 0, errorCode: error.code ?? "ARTIFACT_INDEX_REBUILD_FAILED" }; });
      if (!state.orphanAudit?.completedAt || Date.now() - Date.parse(state.orphanAudit.completedAt) >= 86400000) {
        this.orphanAudit = this.auditOrphanedContent({ includeHierarchy: false }).then(async result => {
          if (!this.closed && !this.paused) await knowledgeCommand(this.store, "markArtifactMaintenanceComplete", ["orphanAudit"]); return result;
        }).catch(error => { this.orphanAuditError = error; return []; });
      }
      return recovered;
    })();
    return this.startupMaintenance;
  }
  scheduleIndex(delay = 1000) {
    if (this.closed || this.paused || this.indexTimer) return;
    if (this.indexFlight) { this.indexRequested = true; return; }
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      this.indexRequested = false;
      this.indexFlight = (async () => {
        const result = await this.store.drainArtifactIndexJobs();
        return result.hasMore;
      })().catch(error => {
        console.warn("[artifact-index]", error.code ?? "INDEX_UPDATE_FAILED");
        return true;
      }).then(more => {
        this.indexFlight = null;
        if (more || this.indexRequested) this.scheduleIndex();
      });
    }, delay);
    this.indexTimer.unref?.();
  }
  ensureContentRecovery() {
    if (!this.contentRecovery) {
      const operation = (async () => {
        const recovered = await this.recoverContentOperations();
        await knowledgeCommand(this.store, "reconcileArtifactReadReservations", []);
        return recovered;
      })();
      this.contentRecovery = operation;
      void operation.catch(() => { if (this.contentRecovery === operation) this.contentRecovery = null; });
    }
    return this.contentRecovery;
  }
  async recoverContentOperations() {
    const results = []; let after = "";
    for (;;) {
      const page = await this.store.readArtifactIncompleteContentPage({ after });
      for (const operation of page) { after = operation.operation_id; results.push(await knowledgeCommand(this.store, "recoverArtifactContentOperation", [after])); }
      if (page.length < 64) break;
    }
    return results;
  }
  async rebuildSearchIndex() {
    let after = "", indexedArtifacts = 0;
    for (;;) {
      const page = await this.store.readArtifactMaintenancePage({ after });
      for (const { artifact, versions } of page) {
        after = artifact.artifactId;
        const version = versions.find(value => value.version === (artifact.approvedVersion ?? artifact.currentVersion));
        if (!version) continue;
        if (await knowledgeCommand(this.store, "indexArtifactMetadata", [{ artifactId: artifact.artifactId, version: version.version }])) indexedArtifacts++;
      }
      await this.store.drainArtifactIndexJobs();
      if (page.length < 32 || this.closed || this.paused) break;
    }
    return { indexedArtifacts };
  }
  async auditOrphanedContent({ includeHierarchy = true } = {}) {
    const results = [], roots = includeHierarchy ? [""] : ["objects"];
    const walk = async (key, depth = 0) => {
      if (depth > 16 || this.closed || this.paused) return;
      const path = key ? safeArtifactStoragePath(this.contentRoot, key) : this.contentRoot;
      let entries;
      try { entries = await readdir(path, { withFileTypes: true }); } catch (error) { if (error.code === "ENOENT") return; throw error; }
      for (const entry of entries) {
        if (this.closed || this.paused) break;
        if (entry.isSymbolicLink() || !key && entry.name === "tmp") continue;
        const next = join(key, entry.name);
        if (entry.isDirectory()) await walk(next, depth + 1);
        else if (entry.isFile()) {
          const info = await stat(safeArtifactStoragePath(this.contentRoot, next));
          if (await knowledgeCommand(this.store, "claimArtifactOrphan", [{ storageKey: next, byteLength: info.size }])) results.push({ storageKey: next, retired: true });
        }
      }
    };
    for (const root of roots) await walk(root);
    this.childCleanup.schedule(); return results;
  }
  async useDataRoot(layout) {
    if (!layout?.artifactsDirectory) throw new TypeError("Artifact content root is required.");
    this.contentRoot = layout.artifactsDirectory; await this.initialize({ performMaintenance: false });
    let after = "", verifiedArtifacts = 0;
    for (;;) {
      const page = await this.store.readArtifactMaintenancePage({ after });
      for (const { artifact, versions } of page) { after = artifact.artifactId; for (const version of versions) if (version.storageKey) { await access(safeArtifactStoragePath(this.contentRoot, version.storageKey), constants.R_OK); verifiedArtifacts++; } }
      if (page.length < 32) break;
    }
    return { verifiedArtifacts };
  }
  async migrateStorageLayout({ limit = 100, after = null } = {}) {
    const maximum = Math.max(1, Math.min(1000, Number(limit) || 100)), results = [];
    const rows = await this.store.readArtifactStorageMigrationPage({ limit: maximum, after });
    for (const row of rows) {
      try {
        const result = await this.mutateContent("prepareArtifactStorageMigration", {}, row.artifact_id, { version: Number(row.version) });
        if (!result?.skipped) results.push({ action: "filename_migrated", artifactId: row.artifact_id, version: Number(row.version) });
      } catch (error) { results.push({ action: "filename_migration_failed", artifactId: row.artifact_id, version: Number(row.version), errorCode: error.code ?? "ARTIFACT_STORAGE_MIGRATION_FAILED" }); }
    }
    const last = rows.at(-1); this.childCleanup.schedule();
    return { results, done: rows.length < maximum, nextCursor: last ? { artifactId: last.artifact_id, version: Number(last.version) } : null };
  }
  async migrateStoredFilenames(options) { return (await this.migrateStorageLayout(options)).results; }
  async get(contextInput, artifactId, options = {}) {
    const signal = options.signal ?? contextInput.signal;
    signal?.throwIfAborted();
    const context = await artifactAuthorityDTO(contextInput);
    delete context.signal;
    const { signal: _signal, ...settings } = options;
    const plan = await knowledgeCommand(this.store, "prepareArtifactPage", [context, artifactId, settings]);
    let page;
    try {
      page = await readVerifiedArtifactPage({ path: plan.authorized.version.storageKey
        ? safeArtifactStoragePath(this.contentRoot, plan.authorized.version.storageKey) : null,
      version: plan.authorized.version, contentHash: plan.input.contentHash, offset: plan.input.offset, limit: plan.input.limit, format: plan.input.format });
      signal?.throwIfAborted();
      await artifactAuthorityDTO(contextInput);
    } catch (error) {
      try { await knowledgeCommand(this.store, "cancelArtifactPage", [plan.readReceiptId, plan.input.authorizationRevision]); } catch { /* Keep uncertain reservation charged. */ }
      throw error;
    }
    const committed = await knowledgeCommand(this.store, "commitArtifactPage", [{ readReceiptId: plan.readReceiptId,
      authorizationRevision: plan.input.authorizationRevision,
      byteLength: page.byteLength, context, id: artifactId, options: { ...settings, referenceId: plan.input.referenceId } }]);
    return { artifactId, version: plan.input.version, referenceId: plan.input.referenceId, contentHash: page.contentHash,
      mimeType: plan.authorized.version.mimeType, totalBytes: page.totalBytes ?? 0,
      encoding: page.encoding, content: page.content,
      range: { offset: plan.input.offset, byteLength: page.byteLength, nextOffset: page.nextOffset },
      complete: page.nextOffset == null, ...committed };
  }
  async readPinnedEvidence(contextInput, artifactId, options = {}) {
    const context = await artifactAuthorityDTO(contextInput);
    const plan = await this.store.artifactEvidenceDatabase(context, artifactId, options);
    const bytes = await readFile(safeArtifactStoragePath(this.contentRoot, plan.version.storageKey));
    await artifactAuthorityDTO(contextInput);
    const contentHash = verifyArtifactBytes(bytes, plan.version.contentHash, options.contentHash);
    const receipt = await knowledgeCommand(this.store, "commitArtifactEvidence", [context, artifactId,
      plan.version.version, bytes.byteLength, plan.reference?.referenceId, contentHash]);
    return { artifactId, version: plan.version.version, contentHash,
      complete: true, content: bytes.toString("utf8"), byteLength: bytes.byteLength, ...receipt };
  }
  async readDocument(contextInput, target, { cursor = null, signal } = {}) {
    const input = { ...contextInput, coordinationRead: true, signal };
    const context = await artifactAuthorityDTO(input); delete context.signal;
    const locator = await this.store.artifactDocumentLocatorDatabase(context, target, { cursor });
    return readArtifactDocumentPages(locator, options => this.get(input, locator.artifact.artifactId, options), signal);
  }

  admitFileEffect(kind, context, artifactId, input) {
    const effectId = `artifact-file:${this.idFactory()}`;
    return knowledgeCommand(this.store, "admitArtifactFileEffect", [{ effectId, kind, context, artifactId, input }], { operationId: `admit:${effectId}` });
  }
  async verifyIntegrity(artifactId) {
    const versions = await this.store.readArtifactIntegrityVersions(artifactId), results = [];
    for (const version of versions) {
      if (!version.storageKey) { results.push({ version: version.version, ok: true, repositoryTracked: true }); continue; }
      try {
        const bytes = await this.readVersionBytes(version);
        results.push({ version: version.version, ok: bytes.length === version.byteLength });
      }
      catch (error) { results.push({ version: version.version, ok: false, error: error.code ?? error.message }); }
    }
    return { artifactId, ok: results.every(value => value.ok), versions: results };
  }
  async readVersionBytes(version) {
    return readFile(safeArtifactStoragePath(this.contentRoot, version.storageKey));
  }
  async readMessageImage(input) {
    const plan = await this.store.readArtifactMessageImage(input), selected = plan.version;
    const bytes = await this.readVersionBytes(selected);
    const contentHash = verifyArtifactBytes(bytes, input.contentHash, selected.contentHash);
    const current = await this.store.readArtifactMessageImage({ ...input, version: selected.version });
    if (current.version.storageKey !== selected.storageKey || bytes.length !== selected.byteLength)
      throw artifactError("MESSAGE_IMAGE_UNAVAILABLE", "Image changed during read.", 409);
    const image = messageImageBytes(bytes, selected.mimeType);
    return { ...image, fileName: `image.${image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.split("/")[1]}`,
      artifactId: input.artifactId, version: selected.version, referenceId: input.referenceId, contentHash,
      ...(input.forProvider && { path: safeArtifactStoragePath(this.contentRoot, selected.storageKey) }) };
  }
  async downloadForUser(contextInput, id, input = {}) {
    if ((this.userDownloads ?? 0) >= 2) throw Object.assign(new Error("Export limit exceeded."), { code: "ARTIFACT_EXPORT_LIMIT" });
    this.userDownloads = (this.userDownloads ?? 0) + 1;
    try {
      const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactDownloadPlan(context, id, input);
      const result = await readDownloadChunk(safeArtifactStoragePath(this.contentRoot, plan.version.storageKey), plan, input);
      const current = await artifactAuthorityDTO(contextInput);
      if (result.nextOffset == null) await knowledgeCommand(this.store, "commitArtifactDownload",
        [current, id, input, { contentHash: result.contentHash, byteLength: result.totalBytes }]);
      else await this.store.readArtifactDownloadPlan(current, id, input);
      return result;
    } finally { this.userDownloads--; }
  }
  async materialize(contextInput, id, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactMaterializePlan(context, id, input);
    const bytes = await this.readVersionBytes(plan.version);
    await artifactAuthorityDTO(contextInput);
    const latest = await this.store.readArtifactMaterializePlan(context, id, input);
    const { effectId } = await this.admitFileEffect("materialize", context, id, input);
    const receipt = await materializeArtifactBytes({ cwd: latest.cwd, relativePath: input.path, content: bytes });
    await knowledgeCommand(this.store, "commitArtifactMaterialize", [context, id, input, { ...receipt, effectId, contentHash: plan.version.contentHash, byteLength: bytes.length }]);
    return { artifactId: id, version: plan.version.version, contentHash: plan.version.contentHash, ...receipt, auditAction: "artifact.materialized" };
  }
  async exportArtifact(contextInput, id, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactExportPlan(context, id, input);
    const destination = resolve(String(input.destinationPath ?? ""));
    await assertArtifactExportOutsideProjects({ destinationPath: destination, projectRoots: plan.projectRoots });
    const bytes = await this.readVersionBytes(plan.version);
    const contentHash = verifyArtifactBytes(bytes, input.contentHash, plan.version.contentHash);
    await mkdir(dirname(destination), { recursive: true });
    const current = await this.store.readArtifactExportPlan(await artifactAuthorityDTO(contextInput), id, input);
    await assertArtifactExportOutsideProjects({ destinationPath: destination, projectRoots: current.projectRoots });
    try { await access(destination, constants.F_OK); if (input.confirmedOverwrite !== true) throw Object.assign(new Error("Export destination exists."), { code: "ARTIFACT_EXPORT_EXISTS" }); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const { effectId } = await this.admitFileEffect("export", context, id, input);
    const temp = `${destination}.corptie-export-${this.idFactory()}.tmp`;
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    const handle = await open(temp, "r+"); try { await handle.sync(); } finally { await handle.close(); }
    await rename(temp, destination);
    await knowledgeCommand(this.store, "commitArtifactExport", [context, id, input, { effectId, destinationPath: destination,
      repositoryId: null, contentHash, byteLength: bytes.length }]);
    return { artifactId: id, referenceId: input.referenceId, version: plan.version.version, contentHash, destinationPath: destination, repositoryWrite: false };
  }
  async promoteToRepository(contextInput, id, input = {}) {
    // Read the pinned bytes first. The database checks the exact Git intent
    // once, immediately before publication, and records it with the effect.
    const plan = await this.store.readArtifactMaterializePlan(await artifactAuthorityDTO(contextInput), id, input);
    const bytes = await this.readVersionBytes(plan.version);
    const context = await artifactAuthorityDTO(contextInput);
    const { effectId, cwd } = await this.admitFileEffect("promote", context, id, input);
    const destination = await publishArtifactRepositoryFile({ cwd, path: input.path, content: bytes });
    const receipt = await knowledgeCommand(this.store, "commitArtifactPromotion", [context, id, input, { ...destination, effectId,
      contentHash: digest(bytes), byteLength: bytes.length }]);
    return { artifactId: id, version: plan.version.version,
      ...destination, ...receipt, staged: false, committed: false };
  }
  async promoteExistingRepositoryFileFromUserDecision(contextInput, artifactId, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactExistingPromotionPlan(context, artifactId, input);
    const { version } = plan, path = input.path, decisionId = input.decisionId;
    const repositoryPath = await realpath(requiredText(input.repositoryPath, "repositoryPath"));
    const sourceRepositoryPath = input.sourceRepositoryPath ? await realpath(input.sourceRepositoryPath) : repositoryPath;
    if (sourceRepositoryPath !== repositoryPath) {
      const job = plan.job;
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
      readFile(safeArtifactStoragePath(this.contentRoot, version.storageKey)),
      readFile(actualPath)
    ]);
    if (digest(storedContent) !== input.contentHash
      || digest(repositoryContent) !== input.contentHash) {
      throw artifactError("ARTIFACT_VERSION_HASH_MISMATCH", "The repository file no longer matches the approved Artifact version.", 409);
    }
    return knowledgeCommand(this.store, "commitArtifactExistingPromotion", [await artifactAuthorityDTO(contextInput), artifactId,
      { ...input, repositoryPath, sourceRepositoryPath, jobProof: plan.jobProof }]);
  }
  async localFile(contextInput, id, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactLocalFilePlan(context, id, input);
    let path;
    if (plan.version.storageKey) path = safeArtifactStoragePath(this.contentRoot, plan.version.storageKey);
    else {
      const locator = plan.artifact.repositoryLocator;
      const paths = isAbsolute(locator) ? [resolve(locator)] : plan.repositories.map(root => {
        const candidate = resolve(root, locator); return candidate.startsWith(`${resolve(root)}/`) ? candidate : null;
      }).filter(Boolean);
      for (const candidate of paths) { try { if ((await stat(candidate)).isFile()) { path = candidate; break; } } catch { /* Try the next configured repository. */ } }
    }
    if (!path) throw Object.assign(new Error("Artifact file is unavailable."), { code: "ARTIFACT_LOCAL_FILE_NOT_FOUND" });
    const info = await stat(path);
    if (!info.isFile()) throw Object.assign(new Error("Artifact file changed."), { code: "ARTIFACT_INTEGRITY_FAILED" });
    await access(path, constants.R_OK);
    const contentHash = await verifyArtifactFile(path, input.contentHash ?? plan.version.contentHash);
    const current = await this.store.readArtifactLocalFilePlan(await artifactAuthorityDTO(contextInput), id, input);
    if (current.version.storageKey !== plan.version.storageKey || current.artifact.repositoryLocator !== plan.artifact.repositoryLocator)
      throw artifactError("ARTIFACT_READ_CONCURRENT_UPDATE", "Artifact location changed.", 409);
    return { artifactId: id, referenceId: input.referenceId, version: plan.version.version, contentHash, path, mimeType: plan.version.mimeType,
      suggestedFilename: artifactSuggestedFilename(plan.artifact.title, plan.version.mimeType) };
  }
  async backupProject(contextInput, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), scope = await this.store.readArtifactBackupScope(context, input);
    const destination = resolve(String(input.destinationPath ?? ""));
    await assertArtifactExportOutsideProjects({ destinationPath: destination, projectRoots: scope.projectRoots });
    const { effectId } = await this.admitFileEffect("backup", context, null, input);
    await mkdir(destination, { recursive: false, mode: 0o700 });
    const manifest = { format: PROJECT_BACKUP_FORMAT, projectId: scope.context.projectId,
      environment: scope.environment, createdAt: this.clock(), artifacts: [], storageDirectories: [] };
    const directories = new Map(); let after = "";
    for (;;) {
      const page = await this.store.readArtifactBackupPage(await artifactAuthorityDTO(contextInput), input, after);
      for (const entry of page.entries) {
        after = entry.artifact.artifactId; const versions = [];
        for (const version of entry.versions) {
          let backupPath = null;
          if (version.storageKey) {
            const bytes = await this.readVersionBytes(version);
            version.contentHash = digest(bytes);
            version.byteLength = bytes.length;
            backupPath = join("objects", entry.artifact.artifactId.replaceAll(":", "_"), `v${version.version}.bin`);
            const output = resolve(destination, backupPath);
            if (!output.startsWith(`${destination}/`)) throw Object.assign(new Error("Unsafe Artifact backup identity."), { code: "ARTIFACT_BACKUP_FORMAT_INVALID" });
            await mkdir(dirname(output), { recursive: true, mode: 0o700 });
            await writeFile(output, bytes, { mode: 0o600, flag: "wx" });
          }
          versions.push({ ...version, storageKey: null, backupPath, storedFilename: version.storageKey ? basename(version.storageKey) : null });
        }
        manifest.artifacts.push({ ...entry, versions });
      }
      for (const value of page.storageDirectories) directories.set(JSON.stringify(value), value);
      if (page.entries.length < 16) break;
    }
    manifest.storageDirectories = [...directories.values()];
    await writeFile(join(destination, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: "wx" });
    await knowledgeCommand(this.store, "recordArtifactBackupReceipt", [await artifactAuthorityDTO(contextInput), input,
      "artifact.backup_created", { destinationPath: destination, artifactCount: manifest.artifacts.length }]);
    await knowledgeCommand(this.store, "completeArtifactBackupEffect", [effectId]);
    return { destinationPath: destination, artifactCount: manifest.artifacts.length, format: manifest.format };
  }
  async restoreProject(contextInput, input = {}) {
    const context = await artifactAuthorityDTO(contextInput), scope = await this.store.readArtifactBackupScope(context, input);
    const source = resolve(String(input.sourcePath ?? ""));
    const raw = await readFile(join(source, "manifest.json"));
    if (raw.length > 16 * 1024 * 1024) throw Object.assign(new Error("Backup manifest is too large."), { code: "ARTIFACT_BACKUP_FORMAT_INVALID" });
    const manifest = JSON.parse(raw.toString("utf8"));
    if (manifest?.format !== PROJECT_BACKUP_FORMAT || !Array.isArray(manifest.artifacts)) throw Object.assign(new Error("Unsupported Artifact backup."), { code: "ARTIFACT_BACKUP_FORMAT_INVALID" });
    if (manifest.projectId !== scope.context.projectId) throw Object.assign(new Error("Backup belongs to another Project."), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" });
    let restoredArtifacts = 0, verifiedContentObjects = 0;
    for (const entry of manifest.artifacts) {
      const operationId = `artifact-restore:${this.idFactory()}`;
      const plan = await knowledgeCommand(this.store, "prepareArtifactRestoreEntry", [{ context: await artifactAuthorityDTO(contextInput),
        input, operationId, entry, storageDirectories: manifest.storageDirectories }]);
      if (plan.status === "completed") { restoredArtifacts += Number(plan.result.restored); verifiedContentObjects += plan.result.verifiedContentObjects; continue; }
      for (const file of plan.files) {
        const path = resolve(source, file.backupPath);
        if (!path.startsWith(`${source}/`)) throw Object.assign(new Error("Backup content path escaped its bundle."), { code: "ARTIFACT_BACKUP_FORMAT_INVALID" });
        const bytes = await readFile(path);
        if (bytes.byteLength !== file.byteLength || digest(bytes) !== file.hash)
          throw artifactError("ARTIFACT_INTEGRITY_FAILED", "Backup content differs from its manifest.", 409);
        await this.publishPreparedFile(file, bytes);
      }
      await artifactAuthorityDTO(contextInput);
      const result = await knowledgeCommand(this.store, "commitArtifactRestoreEntry", [operationId], { operationId: `commit:${operationId}` });
      restoredArtifacts += Number(result.restored); verifiedContentObjects += result.verifiedContentObjects;
    }
    await knowledgeCommand(this.store, "recordArtifactBackupReceipt", [await artifactAuthorityDTO(contextInput), input,
      "artifact.backup_restored", { sourcePath: source, restoredArtifacts }]);
    this.childCleanup.schedule();
    return { sourcePath: source, restoredArtifacts, verifiedContentObjects };
  }
  async patch(contextInput, artifactId, input = {}) {
    const { edits, ...metadata } = input;
    if (!Array.isArray(edits) || !edits.length || edits.length > 100) throw Object.assign(new Error("Provide 1 to 100 exact text edits."), { code: "ARTIFACT_INVALID_INPUT" });
    const requestHash = digest(Buffer.from(JSON.stringify({ artifactId, ...input })));
    const patch = { ...metadata, requestHash, editCount: edits.length };
    const context = await artifactAuthorityDTO(contextInput), plan = await this.store.readArtifactPatchPlan(context, artifactId, patch);
    if (plan.replay) return plan.replay;
    const buffer = await this.readVersionBytes(plan.base);
    if (input.contentHash != null) verifyArtifactBytes(buffer, input.contentHash, plan.base.contentHash);
    let content = buffer.toString("utf8");
    for (const edit of edits) {
      if (typeof edit.oldText !== "string" || !edit.oldText.length || typeof edit.newText !== "string") throw Object.assign(new Error("Invalid text edit."), { code: "ARTIFACT_INVALID_INPUT" });
      const at = content.indexOf(edit.oldText);
      if (at < 0 || content.indexOf(edit.oldText, at + 1) >= 0) throw Object.assign(new Error("Each oldText must match exactly once."), { code: "ARTIFACT_PATCH_AMBIGUOUS" });
      content = content.slice(0, at) + edit.newText + content.slice(at + edit.oldText.length);
    }
    if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw Object.assign(new Error("Patched text exceeds 4 MiB."), { code: "ARTIFACT_PATCH_UNSUPPORTED" });
    if (content === buffer.toString("utf8")) throw Object.assign(new Error("Patch must change content."), { code: "ARTIFACT_PATCH_NO_CHANGE" });
    return this.mutateContent("prepareArtifactPatch", contextInput, artifactId, { content, mimeType: plan.base.mimeType,
      expectedResourceVersion: plan.artifact.resourceVersion, expectedPinnedVersion: input.version,
      expectedPinnedHash: input.contentHash, referenceId: input.referenceId,
      idempotencyKey: `patch:${digest(Buffer.from(plan.sessionId + input.idempotencyKey))}` }, patch);
  }
  async create(context, input = {}) {
    const key = input.idempotencyKey ?? input.artifactId;
    const create = () => this.mutateContent("prepareArtifactCreate", context, null, input);
    if (!key) return create();
    // Serialize only matching intents. Every waiter resolves its own current
    // credentials and compares its own bytes, even after a lost first reply.
    this.createFlights ??= new Map();
    const slot = JSON.stringify([context.logicalSessionId ?? context.sessionId ?? context.actorId, key]);
    const flight = (this.createFlights.get(slot) ?? Promise.resolve()).then(create, create);
    this.createFlights.set(slot, flight);
    try { return await flight; }
    finally { if (this.createFlights.get(slot) === flight) this.createFlights.delete(slot); }
  }
  async changeVisibility(context, id, visibility, { confirmed = false } = {}) {
    return this.mutateContent("prepareArtifactVisibility", context, id, { visibility, confirmed });
  }
  async disposeBoundArtifactsForWorkerSessionDeletion(contextInput, workerSessionId, disposition) {
    const context = await artifactAuthorityDTO(contextInput);
    if (disposition !== "project") {
      const result = await knowledgeCommand(this.store, "artifactCommitWorkerSessionDisposalDatabase", [context, workerSessionId, disposition]);
      if (disposition === "delete") await this.childCleanup.drain(workerSessionId);
      return result;
    }
    const plan = await this.store.artifactWorkerSessionDisposalPlanDatabase(context, workerSessionId, disposition);
    for (const artifact of plan.artifacts) await this.transferOwnership(contextInput, artifact.artifactId, {
      scope: "project", expectedResourceVersion: artifact.resourceVersion,
      idempotencyKey: `task-deletion:${workerSessionId}:${artifact.artifactId}:${artifact.resourceVersion}` });
    return { disposition, artifactIds: plan.artifacts.map(value => value.artifactId) };
  }
  async transferChildDeliveryArtifact(operation, pin, revalidate) {
    await revalidate();
    const request = { operationId: operation.operationId, artifactId: pin.artifactId, snapshot: operation.snapshot };
    const plan = await this.store.readArtifactChildDeliveryPlan(request);
    if (plan.pin.disposition === "deliver") for (const version of plan.versions) {
      if (!version.storageKey) continue;
      const path = safeArtifactStoragePath(this.contentRoot, version.storageKey);
      if (version.contentHash) await verifyArtifactFile(path, version.contentHash);
      else await access(path, constants.R_OK);
    }
    await revalidate();
    if (!plan.pin.referenceOnly) await this.transferOwnership({ ...plan.context, revalidateUser: revalidate }, pin.artifactId, {
      scope: "session", logicalSessionId: plan.operation.parentWorkerSessionId, expectedResourceVersion: plan.pin.resourceVersion,
      idempotencyKey: `child-delivery:${operation.operationId}:${pin.artifactId}` });
    return knowledgeCommand(this.store, "commitArtifactChildDelivery", [request]);
  }
  async transferOwnership(context, id, input = {}) { return this.mutateContent("prepareArtifactOwnership", context, id, input); }
  async relocateRetiredArtifact(id, childWorkerSessionId) { return this.mutateContent("prepareArtifactRetiredRelocation", {}, id, { childWorkerSessionId }); }
  async publishVersion(context, id, input = {}) { return this.mutateContent("prepareArtifactPublish", context, id, input); }
  async publishAndRepin(context, id, input = {}) { return this.mutateContent("prepareArtifactPublishAndRepin", context, id, input); }
  mutateContent(method, contextInput, artifactId, input, patch = null) {
    if (this.closed || this.paused) return Promise.reject(Object.assign(new Error("Artifact service is unavailable."), { code: this.closed ? "ARTIFACT_SERVICE_CLOSED" : "ARTIFACT_SERVICE_PAUSED" }));
    const operation = this.performContentMutation(method, contextInput, artifactId, input, patch);
    this.contentFlights.add(operation);
    void operation.finally(() => this.contentFlights.delete(operation)).catch(() => {});
    return operation;
  }
  async stageFile(context, filename) {
    return reserveArtifactFile(this.contentRoot, await this.context(context), filename);
  }
  async performContentMutation(method, contextInput, artifactId, input, patch = null) {
    if (!Object.hasOwn(input, "stagedFileId")) return this.writeMutation(method, contextInput, artifactId, input, patch);
    const { stagedFileId, ...metadata } = input;
    if (!["prepareArtifactCreate", "prepareArtifactPublish"].includes(method) || input.content != null
        || typeof stagedFileId !== "string" || !input.idempotencyKey || input.visibility === "repository_tracked")
      throw artifactError("ARTIFACT_SOURCE_INVALID", "File delivery requires a staged file and an idempotency key.", 400);
    metadata.mimeType ??= artifactMimeTypeForFilename(stagedFileId);
    const stage = await snapshotArtifactFile(this.contentRoot, await this.context(contextInput), stagedFileId, metadata.mimeType);
    try {
      const result = await this.writeMutation(method, contextInput, artifactId, metadata, patch, stage);
      await stage.consume?.().catch(error => logError("artifact.stage.cleanup", error));
      return result;
    } finally {
      if (stage.temp) await unlink(stage.temp).catch(error => logError("artifact.snapshot.cleanup", error));
    }
  }
  async writeMutation(method, contextInput, artifactId, input, patch, stage = null) {
    const context = await artifactAuthorityDTO(contextInput);
    const bytes = input.content == null ? null : contentBytes(input.content);
    const { content: _content, [importedSnapshot]: local, ...metadata } = input;
    const snapshot = stage ?? local;
    const mutationId = `artifact-mutation:${this.idFactory()}`;
    const descriptor = snapshot?.descriptor ?? (bytes ? contentDescriptor(bytes, input.mimeType ?? "text/markdown") : null);
    const plan = await knowledgeCommand(this.store, method, [{ mutationId, context, artifactId,
      input: metadata, content: descriptor, ...(stage && { stageKey: stage.key }), ...(patch ? { patch } : {}) }], { operationId: `prepare:${mutationId}` });
    if (plan.status === "completed") {
      if (method === "prepareArtifactCreate" && descriptor && plan.result?.idempotentReplay)
        await verifyCreationReplay(plan.result, descriptor.contentHash, key => safeArtifactStoragePath(this.contentRoot, key));
      if (stage) {
        const hash = plan.stageHash ?? descriptor.contentHash;
        const version = plan.result.version?.storageKey ? plan.result.version : plan.result.versions?.find(v => v.version === 1);
        if (!version?.storageKey) throw artifactError("ARTIFACT_NOT_FOUND", "Missing stored version.", 404);
        await verifyArtifactFile(safeArtifactStoragePath(this.contentRoot, version.storageKey), hash);
        return stageReceipt(plan.result, hash);
      }
      return plan.result;
    }
    for (const file of plan.files) {
      if (file.pinCheck) {
        try { await verifyArtifactFile(safeArtifactStoragePath(this.contentRoot, file.pinCheck.storageKey), file.pinCheck.hash); }
        catch { throw artifactError("ARTIFACT_REFERENCE_PIN_CONFLICT", "Pinned content hash changed.", 409); }
      }
      if (snapshot) {
        const path = await ensureArtifactStorageParent(this.contentRoot, file.storageKey);
        if (!snapshot.temp || path !== resolve(file.finalPath) || file.hash !== descriptor.contentHash)
          throw artifactError("ARTIFACT_PHASE_INVALID", "Invalid staged content plan.", 409);
        await link(snapshot.temp, path);
        await verifyArtifactFile(safeArtifactStoragePath(this.contentRoot, file.storageKey), descriptor.contentHash);
        continue;
      }
      const content = file.sourceStorageKey ? await readFile(safeArtifactStoragePath(this.contentRoot, file.sourceStorageKey)) : bytes;
      if (!content) throw Object.assign(new Error("Artifact file plan is missing."), { code: "ARTIFACT_PHASE_INVALID" });
      await this.publishPreparedFile(file, content);
    }
    // Revalidate live host capabilities after file I/O. The fixed Worker
    // command independently repeats scope/version/reference checks.
    await artifactAuthorityDTO(contextInput);
    try {
      const result = await knowledgeCommand(this.store, "commitArtifactMutation", [mutationId], { operationId: `commit:${mutationId}` });
      if (method === "prepareArtifactCreate" && descriptor && result?.idempotentReplay)
        await verifyCreationReplay(result, descriptor.contentHash, key => safeArtifactStoragePath(this.contentRoot, key));
      return stage ? stageReceipt(result, descriptor.contentHash) : result;
    }
    catch (error) {
      error.artifactMutationId = mutationId;
      // Unknown writes are never replayed or compensated. Retain the file and
      // durable plan for an explicit receipt lookup/recovery decision.
      throw error;
    }
  }
  async publishPreparedFile(file, bytes) {
    const path = await ensureArtifactStorageParent(this.contentRoot, file.storageKey);
    const temp = await ensureArtifactStorageParent(this.contentRoot, relative(this.contentRoot, file.tempPath));
    if (resolve(path) !== resolve(file.finalPath)) throw Object.assign(new Error("Artifact data root changed."), { code: "ARTIFACT_DATA_ROOT_CHANGED" });
    try { await writeFile(temp, bytes, { mode: 0o600, flag: "wx" }); }
    catch (error) { if (error.code !== "EEXIST" || !(await readFile(temp)).equals(bytes)) throw error; }
    const handle = await open(temp, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    try { await link(temp, path); }
    catch (error) { if (error.code !== "EEXIST" || !(await readFile(path)).equals(bytes)) throw error; }
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  async importLocalFile(context, input = {}) {
    const path = resolve(String(input.path ?? "")), info = await stat(path);
    if (!info.isFile()) throw Object.assign(new Error("Import path must be a local regular file."), { code: "ARTIFACT_IMPORT_NOT_FILE" });
    const { path: _path, content: _content, ...metadata } = input;
    const mimeType = input.mimeType ?? artifactMimeTypeForFilename(path);
    const snapshot = await snapshotLocalImport(this.contentRoot, await realpath(path), mimeType);
    try {
      const artifact = await this.create(context, { ...metadata, title: input.title ?? basename(path), mimeType, [importedSnapshot]: snapshot });
      const { byteLength, contentHash } = snapshot.descriptor;
      return { artifact, receipt: { sourcePath: path, sourcePreserved: true, byteLength, contentHash, remoteWrite: false } };
    } finally {
      await unlink(snapshot.temp).catch(error => logError("artifact.snapshot.cleanup", error));
    }
  }
  async suspend() {
    this.paused = true; clearTimeout(this.indexTimer); this.indexTimer = null;
    await Promise.allSettled([this.startupMaintenance, this.contentRecovery, this.searchIndexRebuildPromise,
      this.orphanAudit, this.indexFlight, ...this.contentFlights, ...this.hostFlights]);
    await this.childCleanup.pause();
    // A partial maintenance pass must read the new database/path state again.
    this.startupMaintenance = null;
  }
  async resume() {
    if (this.closed) return;
    this.paused = false; this.childCleanup.resume();
    return this.runStartupMaintenance();
  }
  async close() {
    this.unsubscribeIndex?.();
    this.closed = true; clearTimeout(this.indexTimer); this.indexTimer = null;
    await Promise.allSettled([this.startupMaintenance, this.contentRecovery, this.searchIndexRebuildPromise, this.orphanAudit, this.indexFlight, ...this.contentFlights, ...this.hostFlights]);
    await this.childCleanup.close();
  }
}
// Pausing/closing the database boundary must also wait for host I/O that can
// submit a follow-up commit. New work is rejected before touching any file.
for (const name of ["get", "readPinnedEvidence", "readDocument", "verifyIntegrity", "readMessageImage",
  "downloadForUser", "materialize", "exportArtifact", "promoteToRepository", "promoteExistingRepositoryFileFromUserDecision",
  "stageFile", "localFile", "backupProject", "restoreProject", "patch", "importLocalFile", "migrateStorageLayout"]) {
  const execute = AsyncArtifactService.prototype[name];
  Object.defineProperty(AsyncArtifactService.prototype, name, { value: function (...args) {
    if (this.closed || this.paused) return Promise.reject(unavailable(this));
    const operation = Promise.resolve().then(() => execute.apply(this, args));
    this.hostFlights.add(operation);
    void operation.finally(() => this.hostFlights.delete(operation)).catch(() => {});
    return operation;
  } });
}
const noAuthority = new Set(["indexForSession", "present", "verifyRepositoryPromotion", "createPreparedWorkerSessionReference"]);
for (const [name, kind] of Object.entries(artifactDatabaseMethods)) {
  Object.defineProperty(AsyncArtifactService.prototype, name, { value: async function (...args) {
    if (this.closed || this.paused) throw unavailable(this);
    if (!noAuthority.has(name)) args[0] = await artifactAuthorityDTO(args[0]);
    const method = `artifact${name[0].toUpperCase()}${name.slice(1)}`;
    if (name === "search") {
      const { recordUsage, ...value } = await this.store.query(method, args);
      if (recordUsage) {
        const usage = [args[0], value.results.map(({artifact, version}) =>
          ({ artifactId: artifact.artifactId, version: version.version }))];
        const flight = Promise.resolve().then(() => knowledgeCommand(this.store, "recordArtifactSearchUsage", usage))
          .catch(error => logError("artifact.search-usage", error, { stage: "persist", operation: "recordArtifactSearchUsage" }))
          .finally(() => this.hostFlights.delete(flight));
        this.hostFlights.add(flight);
      }
      return value;
    }
    return kind === "read" ? this.store.query(method, args) : knowledgeCommand(this.store, method, args);
  } });
}
function stageReceipt(result, contentHash) {
  const id = result.artifactId ?? result.artifact.artifactId;
  const version = result.version?.version ?? 1;
  const pin = result.version?.version ? result.version : result.versions.find(entry => entry.version === 1);
  const query = new URLSearchParams({ version: String(version), hash: contentHash });
  if (result.referenceId) query.set("referenceId", result.referenceId);
  return { ...result, artifactId: id, contentHash, byteLength: pin.byteLength, deliveredVersion: version,
    link: id + "?" + query };
}

function contentBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value);
  throw Object.assign(new Error("Artifact content must be text or bytes."), { code: "ARTIFACT_CONTENT_INVALID" });
}
function contentDescriptor(bytes, mime) {
  const text = /^(text\/|application\/(markdown|x-markdown))/i.test(mime) ? bytes.toString("utf8") : "";
  const documentPins = text ? linkedArtifactVersions(text) : [];
  if (documentPins.length > 1024) throw Object.assign(new Error("Artifact contains too many linked resources."), { code: "ARTIFACT_LINK_LIMIT" });
  return { contentHash: digest(bytes), byteLength: bytes.byteLength, documentPins };
}
function digest(value) { return createHash("sha256").update(value).digest("hex"); }

function requiredText(value, field) { if (typeof value !== "string" || !value.trim()) throw artifactError("ARTIFACT_INVALID_INPUT", `${field} is required.`, 400); return value.trim(); }

function unavailable(service) { return Object.assign(new Error("Artifact service is unavailable."), { code: service.closed ? "ARTIFACT_SERVICE_CLOSED" : "ARTIFACT_SERVICE_PAUSED", statusCode: 503 }); }

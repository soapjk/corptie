import { queueArtifactFullSearchBody } from "./artifactSearchBodyDomain.mjs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { artifactSuggestedFilename } from "../application/artifactService.mjs";
import { artifactStorageDirectorySnapshots, resolveArtifactVersionStorageKey, restoreArtifactStorageDirectories } from "../application/artifactStorageLayout.mjs";
import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createArtifactBackupDomain(store, service, authority) {
  const handlers = {
    readArtifactBackupScope: (context, input) => service.backupScopeDatabase(authority(context), input),
    readArtifactBackupPage: (context, input, after = "") => {
      const { context: scope } = service.backupScopeDatabase(authority(context), input);
      const artifacts = store.selectAll("SELECT artifact_id FROM artifacts WHERE project_id IS ? AND artifact_id>? ORDER BY artifact_id LIMIT 16", [scope.projectId, after]).map(row => store.getArtifact(row.artifact_id));
      return { entries: artifacts.map(artifact => ({ artifact, versions: store.listArtifactVersions(artifact.artifactId),
        references: store.listArtifactReferences({ artifactId: artifact.artifactId, includeRevoked: true }) })),
      storageDirectories: artifactStorageDirectorySnapshots(store, artifacts) };
    }
  };
  const writes = {
    recordArtifactBackupReceipt: (context, input, action, details) => service.recordBackupDatabase(authority(context), input, action, details),
    prepareArtifactRestoreEntry: request => {
      const checked = service.restoreEntryAuthorityDatabase(authority(request.context), request.input, request.entry);
      store.db.run(`CREATE TABLE IF NOT EXISTS artifact_restore_plans(operation_id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,
        request_json TEXT NOT NULL,expected_revision INTEGER,files_json TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT);`);
      const fingerprint = hash(JSON.stringify(request));
      const previous = store.selectOne("SELECT * FROM artifact_restore_plans WHERE operation_id=?", [request.operationId]);
      if (previous) { if (previous.request_hash !== fingerprint) fail("ARTIFACT_IDEMPOTENCY_CONFLICT"); return present(previous); }
      const artifact = request.entry.artifact;
      restoreArtifactStorageDirectories(store, request.storageDirectories, [artifact]);
      const files = request.entry.versions.filter(version => version.backupPath).map(version => {
        const filename = `${hash(`${request.operationId}:${version.version}`).slice(0, 16)}-${artifactSuggestedFilename(version.storedFilename ?? artifact.title, version.mimeType)}`;
        const storageKey = resolveArtifactVersionStorageKey(store, artifact, version.version, filename);
        const operationId = `artifact_content_operation:${request.operationId}:${version.version}`;
        const file = { operationId, artifactId: artifact.artifactId, version: version.version, storageKey,
          hash: version.contentHash, byteLength: version.byteLength, backupPath: version.backupPath,
          finalPath: join(store.layout.artifactsDirectory, storageKey), tempPath: join(store.layout.artifactsDirectory, "tmp", `${hash(operationId)}.tmp`) };
        store.createArtifactContentOperation({ ...file, contentHash: file.hash, createdAt: new Date().toISOString() }); return file;
      });
      store.db.run("INSERT INTO artifact_restore_plans VALUES(?,?,?,?,?,'prepared',NULL)", [request.operationId, fingerprint,
        JSON.stringify(request), checked.current?.resourceVersion ?? null, JSON.stringify(files)]);
      return present(store.selectOne("SELECT * FROM artifact_restore_plans WHERE operation_id=?", [request.operationId]));
    },
    commitArtifactRestoreEntry: id => {
      const row = store.selectOne("SELECT * FROM artifact_restore_plans WHERE operation_id=?", [id]);
      if (!row || !["prepared", "completed"].includes(row.status)) fail("ARTIFACT_OPERATION_CLOSED");
      if (row.status === "completed") return JSON.parse(row.result_json);
      const request = JSON.parse(row.request_json), files = JSON.parse(row.files_json), { entry } = request;
      const { context, current } = service.restoreEntryAuthorityDatabase(authority(request.context), request.input, entry);
      if ((current?.resourceVersion ?? null) !== row.expected_revision) fail("ARTIFACT_RESOURCE_VERSION_CONFLICT");
      const artifact = entry.artifact;
      if (!current) store.createArtifactMetadata({ ...artifact, actorId: context.actorId, createdAt: artifact.createdAt ?? new Date().toISOString() });
      for (const version of [...entry.versions].sort((a, b) => a.version - b.version)) {
        const existing = store.getArtifactVersion(artifact.artifactId, version.version), file = files.find(value => value.version === version.version);
        if (file) {
          const operation = store.selectOne("SELECT status FROM artifact_content_operations WHERE operation_id=?", [file.operationId]);
          if (!operation || !["prepared", "file_committed"].includes(operation.status)) fail("ARTIFACT_OPERATION_CLOSED");
        }
        if (existing) {
          if (file) {
            store.relocateArtifactVersion(artifact.artifactId, version.version, existing.storageKey, file.storageKey);
            if (existing.storageKey) store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes) VALUES(?,?,?)", [existing.storageKey, "artifact-restore", existing.byteLength]);
          }
        } else store.createArtifactVersion({ ...version, artifactId: artifact.artifactId, storageKey: file?.storageKey ?? null,
          actorId: version.createdByActorId ?? context.actorId, createdAt: version.createdAt ?? new Date().toISOString() });
        if (file) store.updateArtifactContentOperation(file.operationId, "completed");
      }
      store.updateArtifact(artifact.artifactId, { currentVersion: artifact.currentVersion, approvedVersion: artifact.approvedVersion,
        status: artifact.status, updatedAt: new Date().toISOString() });
      for (const reference of entry.references ?? []) {
        if (store.getArtifactReference(reference.referenceId)) continue;
        if (reference.taskId && !store.getTask(reference.taskId) || reference.sessionId && !store.getSession(reference.sessionId)) continue;
        const created = store.createArtifactReference({ ...reference, projectId: context.projectId, artifactId: artifact.artifactId,
          actorId: context.actorId, authorizedAt: reference.authorizedAt ?? new Date().toISOString() });
        if (reference.revokedAt) store.updateArtifactReference(created.referenceId, { revokedAt: reference.revokedAt,
          revokedByActorId: reference.revokedByActorId ?? context.actorId, revocationReason: reference.revocationReason ?? "Restored revoked reference" });
      }
      queueArtifactFullSearchBody(store, artifact.artifactId, { force: true });
      const result = { artifactId: artifact.artifactId, restored: !current, verifiedContentObjects: files.length };
      store.db.run("UPDATE artifact_restore_plans SET status='completed',result_json=? WHERE operation_id=?", [JSON.stringify(result), id]); return result;
    }
  };
  for (const [method, execute] of Object.entries(writes)) handlers[method] = request => runKnowledgeCommand(store, method, request, execute);
  return handlers;
}
function present(row) { return { operationId: row.operation_id, status: row.status, files: JSON.parse(row.files_json), result: row.result_json ? JSON.parse(row.result_json) : null }; }
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function fail(code) { throw Object.assign(new Error(code), { code, statusCode: 409 }); }

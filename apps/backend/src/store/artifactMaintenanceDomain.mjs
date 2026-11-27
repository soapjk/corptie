import { relative } from "node:path";
import { installArtifactStorageTombstones } from "./childArtifactCleanupDomain.mjs";
import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createArtifactMaintenanceDomain(store) {
  const handlers = {
    readArtifactStorageMigrationPage: ({ limit = 100, after = null } = {}) => {
      limit = Math.max(1, Math.min(1000, Number(limit) || 100));
      return store.selectAll(`SELECT artifact_id,version FROM artifact_versions WHERE storage_key IS NOT NULL
        AND (? IS NULL OR artifact_id>? OR (artifact_id=? AND version>?)) ORDER BY artifact_id,version LIMIT ?`,
      [after?.artifactId ?? null, after?.artifactId ?? null, after?.artifactId ?? null, after?.version ?? 0, limit]);
    },
    readArtifactMaintenancePage: ({ after = "" } = {}) => store.selectAll("SELECT artifact_id FROM artifacts WHERE artifact_id>? ORDER BY artifact_id LIMIT 32", [after])
      .map(row => ({ artifact: store.getArtifact(row.artifact_id), versions: store.listArtifactVersions(row.artifact_id) })),
    readArtifactIncompleteContentPage: ({ after = "" } = {}) => store.selectAll(`SELECT * FROM artifact_content_operations
      WHERE status IN ('prepared','file_committed') AND operation_id>? ORDER BY operation_id LIMIT 64`, [after]),
    readArtifactStartupMaintenanceState: () => ({
      search: store.getRuntimeState("artifact-search-index:v1"), orphanAudit: store.getRuntimeState("artifact-orphan-audit:v1")
    })
  };
  const writes = {
    commitArtifactSearchBody: ({ artifactId, version, contentHash, body }) => {
      const artifact = store.getArtifact(artifactId), selected = artifact ? store.getArtifactVersion(artifactId, artifact.approvedVersion ?? artifact.currentVersion) : null;
      if (!artifact || selected?.version !== version || selected?.contentHash !== contentHash) return false;
      if (typeof body !== "string" || Buffer.byteLength(body) > 262144) fail("ARTIFACT_INDEX_INPUT_TOO_LARGE");
      store.enqueueArtifactSearchDocument({ artifactId, projectId: artifact.projectId, title: artifact.title, summary: artifact.summary,
        kind: artifact.kind, categoryPath: artifact.categoryPath, tags: artifact.tags, aliases: artifact.aliases, keywords: artifact.keywords, body }); return true;
    },
    markArtifactMaintenanceComplete: kind => {
      const key = { search: "artifact-search-index:v1", orphanAudit: "artifact-orphan-audit:v1" }[kind];
      if (!key) fail("ARTIFACT_MAINTENANCE_INVALID");
      store.setRuntimeState(key, { completedAt: new Date().toISOString() }); return true;
    },
    recoverArtifactContentOperation: id => {
      const operation = store.selectOne("SELECT * FROM artifact_content_operations WHERE operation_id=?", [id]);
      if (!operation || !["prepared", "file_committed"].includes(operation.status)) return null;
      const key = relative(store.layout.artifactsDirectory, operation.final_path);
      if (!validKey(key)) return { operationId: id, retained: true };
      if (store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? LIMIT 1", [key])) {
        store.updateArtifactContentOperation(id, "completed"); return { operationId: id, recovered: true };
      }
      installArtifactStorageTombstones(store);
      store.db.run("INSERT OR IGNORE INTO artifact_storage_tombstones VALUES(?)", [key]);
      store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes) VALUES(?,?,0)", [key, "artifact-recovery"]);
      store.updateArtifactContentOperation(id, "rolled_back", "ARTIFACT_RECOVERED_UNCOMMITTED");
      if (store.selectOne("SELECT 1 FROM sqlite_master WHERE name='artifact_mutation_plans'")) {
        store.db.run(`UPDATE artifact_mutation_plans SET status='aborted' WHERE status='prepared' AND EXISTS(
          SELECT 1 FROM json_each(file_json) WHERE json_extract(value,'$.operationId')=?)`, [id]);
      }
      return { operationId: id, retired: true };
    },
    claimArtifactOrphan: ({ storageKey, byteLength }) => {
      if (!validKey(storageKey) || !Number.isSafeInteger(byteLength) || byteLength < 0) fail("ARTIFACT_STORAGE_KEY_INVALID");
      if (store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? UNION ALL SELECT 1 FROM child_artifact_cleanup_files WHERE storage_key=? LIMIT 1", [storageKey, storageKey])) return false;
      const path = `${store.layout.artifactsDirectory}/${storageKey}`;
      if (store.selectOne("SELECT 1 FROM artifact_content_operations WHERE final_path=? AND status IN ('prepared','file_committed') LIMIT 1", [path])) return false;
      installArtifactStorageTombstones(store);
      store.db.run("INSERT OR IGNORE INTO artifact_storage_tombstones VALUES(?)", [storageKey]);
      store.db.run("INSERT INTO child_artifact_cleanup_files(storage_key,task_id,bytes) VALUES(?,?,?)", [storageKey, "artifact-orphan", byteLength]);
      return true;
    }
  };
  for (const [method, execute] of Object.entries(writes)) handlers[method] = request => runKnowledgeCommand(store, method, request, execute);
  return handlers;
}
function validKey(value) { return typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.split("/").some(part => part === ".." || part === "." || !part); }
function fail(code) { throw Object.assign(new Error(code), { code, statusCode: 409 }); }

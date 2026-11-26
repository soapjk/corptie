export const PROJECT_BACKUP_FORMAT = "corptie-project-artifact-backup-v1";

export function readArtifactBackupManifest(json) {
  const manifest = JSON.parse(json);
  if (manifest?.format !== "corptie-work-artifact-backup-v1") return manifest;

  function migrateOwner(record) {
    if (!record || !Object.hasOwn(record, "workId")) return;
    if (Object.hasOwn(record, "projectId") && record.projectId !== record.workId) {
      throw Object.assign(new Error("Conflicting backup project identities."), {
        code: "ARTIFACT_BACKUP_FORMAT_INVALID", statusCode: 400
      });
    }
    record.projectId = record.workId;
    delete record.workId;
  }
  migrateOwner(manifest);
  for (const entry of manifest.artifacts ?? []) {
    migrateOwner(entry.artifact);
    if (entry.artifact?.scope === "work") entry.artifact.scope = "project";
    if (entry.artifact?.visibility === "work_private") entry.artifact.visibility = "project_private";
    for (const reference of entry.references ?? []) migrateOwner(reference);
  }
  for (const row of manifest.storageDirectories ?? []) {
    if (row.entity_kind === "work") row.entity_kind = "project";
  }
  manifest.format = PROJECT_BACKUP_FORMAT;
  return manifest;
}

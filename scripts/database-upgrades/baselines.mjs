import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { releasedVersions, checkReleasedSteps } from "./released.mjs";
import { withDatabase } from "./sandbox.mjs";
import { loadMigrationSteps, runVersionedMigrations } from "../../apps/backend/src/store/migrations/runVersionedMigrations.mjs";
import { NativeDatabase } from "../../apps/backend/src/store/nativeDatabase.mjs";

// capture.mjs produces identical SQL within each pair. The schema and
// migration receipts are frozen independently of the candidate under test.
const original = {
  file: "v44.sql.gz", digest: "a01ef001684dd5aaa702a9026e7bb9bfdf6a370a713f4e03db32dd8f2272ddd5"
};
const withTier = {
  file: "v44-with-tier.sql.gz", digest: "a54c829ea31242d19c83f7c361ce3757a897ba5651f4bc6deee4a04e1a5cca2f"
};
export const baselines = [
  { version: 44, label: "v44 missing tier", snapshot: original }, // 3d73ce0e7
  { version: 44, label: "v44 with tier", snapshot: withTier },    // 316563dc6 (0.5.347)
  { version: 43, label: "v43", snapshot: original },              // 3b30dce82
  { version: 45, label: "v45", snapshot: withTier },              // ea51186ed
  ...releasedVersions.map(version => ({ version, label: `v${version}`, snapshot: withTier }))
];

export function baselineSql(snapshot = withTier) {
  const sql = gunzipSync(readFileSync(new URL(`./fixtures/${snapshot.file}`, import.meta.url)));
  if (createHash("sha256").update(sql).digest("hex") !== snapshot.digest) {
    throw new Error(`Baseline checksum mismatch for ${snapshot.file}`);
  }
  return sql.toString();
}

export async function restoreBaseline(paths, { snapshot, version }) {
  const sql = baselineSql(snapshot);
  // Seed the historical schema directly. Current Store APIs may already
  // require columns which are absent before the migration.
  const originalRow = withDatabase(paths, false, db => {
    db.exec("BEGIN");
    db.exec(sql);
    db.exec(`PRAGMA user_version = ${Math.min(version,45)}`);
    const date = "'2026-01-01T00:00:00.000Z'";
    db.exec(`
      INSERT INTO agents(agent_id, name, created_at, updated_at)
        VALUES('agent:old', 'Old', ${date}, ${date});
      INSERT INTO workspaces(workspace_id, kind, ownership, created_at, updated_at)
        VALUES('workspace:old', 'linkedLocal', 'userManaged', ${date}, ${date});
      INSERT INTO git_repositories(repository_id, workspace_id, common_git_dir, discovered_at, last_validated_at)
        VALUES('repository:old', 'workspace:old', 'old/.git', ${date}, ${date});
      INSERT INTO projects(id, workspace_id, name, created_at, updated_at)
        VALUES('project:old', 'workspace:old', 'Old', ${date}, ${date});
      INSERT INTO tasks(id, project_id, main_agent_id, created_at, updated_at)
        VALUES('task:old', 'project:old', 'agent:old', ${date}, ${date});
      INSERT INTO project_session_startup_operations(
        startup_operation_id, project_id, task_id, assignee_agent_id, provider_id, repository_id,
        source_session_id, idempotency_key, request_fingerprint, state, correlation_id, allocated_at, updated_at
      ) VALUES('startup:old', 'project:old', 'task:old', 'agent:old', 'codex-app-server', 'repository:old',
        'user:local-macos', 'old', 'old-fingerprint', 'allocated', 'correlation:old', ${date}, ${date});
    `);
    if (snapshot === withTier) {
      db.exec("UPDATE project_session_startup_operations SET requested_service_tier='priority' WHERE startup_operation_id='startup:old'");
    }
    db.exec("COMMIT");
    return db.prepare("SELECT * FROM project_session_startup_operations WHERE startup_operation_id='startup:old'").get();
  });
  // Reconstruct each released starting point from the checked v45 snapshot.
  // Do not use the candidate's schema or an unpinned step as a baseline.
  if (version > 45) {
    const steps = loadMigrationSteps();
    checkReleasedSteps(steps);
    if (!releasedVersions.includes(version)) throw new Error(`No released baseline for v${version}`);
    const db = new NativeDatabase(paths.dbPath);
    try {
      runVersionedMigrations({ db, runInTransaction(fn) {
        db.run("BEGIN IMMEDIATE");
        try { fn(); db.run("COMMIT"); }
        catch (error) { db.run("ROLLBACK"); throw error; }
      } }, steps.filter(step => step.version <= version));
    } finally { db.close(); }
  }
  return originalRow;
}

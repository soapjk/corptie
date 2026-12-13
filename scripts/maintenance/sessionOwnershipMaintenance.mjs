import { migrateSessionOwnership, migrateSessionTimelineOwnership, migrateSessionParentOwnership,
  recordMissingSessionRoutes, migrateSessionResourceIdentity } from '../../apps/backend/src/store/sessionOwnershipMigration.mjs';
import { backupSessionOwnershipDatabase, createSessionRecoveryCheckpoint,
  sessionOwnershipMeasurementConditions } from './sessionOwnershipRecovery.mjs';
import { inspectSessionOwnershipCutover, sealLegacyTaskWrites } from '../../apps/backend/src/store/sessionOwnershipCutover.mjs';
import { migrateSessionArtifactOwnership } from '../../apps/backend/src/store/sessionArtifactOwnershipMigration.mjs';
import { migrateSessionArtifactPublishReceipts } from '../../apps/backend/src/store/sessionArtifactPublishMigration.mjs';

// Application-owned maintenance lease must stop HTTP/tool writes, automation,
// Provider ingress and every database writer before handing over the connection.
// Every batch can be interrupted; committed per-row ledger entries are reused.
export async function prepareSessionOwnershipCutover({ db, lease, backupPath, checkpointPath,
  batchSize = 500, signal, onProgress = () => {} }) {
  if (typeof lease?.assertQuiescent !== 'function') throw new Error('MAINTENANCE_LEASE_REQUIRED');
  await lease.assertQuiescent();
  signal?.throwIfAborted();
  const before = sessionOwnershipMeasurementConditions(db);
  // Each invocation uses a new backup path, including an interrupted resume.
  const backup = backupSessionOwnershipDatabase(db, backupPath);
  for (const [phase, migrate] of [['sessions', migrateSessionOwnership],
    ['resource-identities', migrateSessionResourceIdentity], ['messages', migrateSessionTimelineOwnership], ['parents', migrateSessionParentOwnership],
    ['artifacts', migrateSessionArtifactOwnership], ['artifact-publications', migrateSessionArtifactPublishReceipts]]) {
    for (;;) {
      signal?.throwIfAborted();
      await lease.assertQuiescent();
      const result = migrate(db, { limit: batchSize });
      onProgress({ phase, ...result });
      if (result.applied + result.ambiguous === 0) break;
    }
  }
  recordMissingSessionRoutes(db);
  const audit = inspectSessionOwnershipCutover(db);
  const checkpoint = createSessionRecoveryCheckpoint(db, checkpointPath);
  return { backup, checkpoint, audit, before, after: sessionOwnershipMeasurementConditions(db),
    activated: false };
}

export async function activateSessionOwnershipCutover({ db, lease, consumersReady }) {
  if (typeof lease?.assertQuiescent !== 'function') throw new Error('MAINTENANCE_LEASE_REQUIRED');
  await lease.assertQuiescent();
  if (consumersReady !== true) throw new Error('ALL_CONSUMERS_MUST_SWITCH_TOGETHER');
  db.exec('BEGIN IMMEDIATE');
  try {
    const audit = sealLegacyTaskWrites(db);
    db.exec('COMMIT');
    return { activated: true, audit };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

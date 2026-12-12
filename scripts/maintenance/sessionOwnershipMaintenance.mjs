import { installSessionOwnershipSchema } from '../../apps/backend/src/store/migrations/sessionOwnershipSchema.mjs';
import { migrateStartupReservations, migrateSessionOwnership, migrateSessionTimelineOwnership, migrateSessionParentOwnership,
  recordMissingSessionRoutes, migrateSessionResourceIdentity, migrateUnstartedWork } from '../../apps/backend/src/store/sessionOwnershipMigration.mjs';
import { ownershipDataFingerprint, createSessionRecoveryCheckpoint, assertSnapshotRestoreSafe, restoreSessionRecoveryCheckpoint,
  sessionOwnershipMeasurementConditions } from './sessionOwnershipRecovery.mjs';
import { inspectSessionOwnershipCutover, sealLegacyTaskWrites } from '../../apps/backend/src/store/sessionOwnershipCutover.mjs';
import { migrateSessionArtifactOwnership, migrateSessionArtifactPublishReceipts } from '../../apps/backend/src/store/sessionArtifactOwnershipMigration.mjs';

// The host lease drains live ingress. The exclusive administrative connection
// keeps other SQLite writers out between batch commits. A durable phase stops
// new runtime connections after a crash. Close this handle before reopening.
async function drain(db, lease) {
  if (typeof lease?.assertQuiescent !== 'function') throw new Error('MAINTENANCE_LEASE_REQUIRED');
  await lease.assertQuiescent();
  if (db.isTransaction) throw new Error('MAINTENANCE_DEDICATED_CONNECTION_REQUIRED');
  db.exec('PRAGMA foreign_keys=ON; PRAGMA legacy_alter_table=OFF; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
}

function phase(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_ownership_state'").get()) return null;
  return db.prepare('SELECT phase FROM session_ownership_state WHERE id=1').get()?.phase;
}

function originalBackup(db) {
  const row = db.prepare('SELECT destination,fingerprint FROM session_ownership_backup WHERE id=1').get();
  if (!row) throw new Error('RECOVERY_CHECKPOINT_RECEIPT_REQUIRED');
  return {...row};
}

// Application-owned maintenance lease must stop HTTP/tool writes, automation,
// Provider ingress and every database writer before handing over the connection.
// Every batch can be interrupted; committed per-row ledger entries are reused.
export async function prepareSessionOwnershipCutover({ db, lease, backupPath, checkpointPath,
  batchSize = 500, signal, onProgress = () => {} }) {
  signal?.throwIfAborted();
  await drain(db,lease);
  const state = phase(db);
  if (state && state !== 'preparing') throw new Error('SESSION_OWNERSHIP_ALREADY_ACTIVE');
  const before = sessionOwnershipMeasurementConditions(db);
  // Resume against the original backup, never a partly migrated substitute.
  const backup = state ? originalBackup(db) : createSessionRecoveryCheckpoint(db,backupPath);
  if (!state) {
    assertSnapshotRestoreSafe({baseline:backup.fingerprint,current:ownershipDataFingerprint(db)});
    await lease.assertQuiescent();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE session_ownership_state(id INTEGER PRIMARY KEY CHECK(id=1),phase TEXT NOT NULL);
        INSERT INTO session_ownership_state VALUES(1,'preparing');
        CREATE TABLE session_ownership_backup(id INTEGER PRIMARY KEY CHECK(id=1),destination TEXT NOT NULL,fingerprint TEXT NOT NULL)`);
      db.prepare('INSERT INTO session_ownership_backup VALUES(1,?,?)').run(backup.destination,backup.fingerprint);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const counts = {};
  installSessionOwnershipSchema(db);
  for (const [phase, migrate] of [['startup-reservations', migrateStartupReservations], ['sessions', migrateSessionOwnership],
    ['resource-identities', migrateSessionResourceIdentity], ['unstarted',migrateUnstartedWork], ['messages', migrateSessionTimelineOwnership], ['parents', migrateSessionParentOwnership],
    ['artifacts', migrateSessionArtifactOwnership], ['publish-receipts', migrateSessionArtifactPublishReceipts]]) {
    const cursor={};
    for (;;) {
      signal?.throwIfAborted();
      await lease.assertQuiescent();
      const result = migrate(db, { limit: batchSize, cursor, schemaInstalled: true });
      const totals = counts[phase] ??= {batches:0,applied:0,ambiguous:0};
      totals.batches++;
      totals.applied += result.applied;
      totals.ambiguous += result.ambiguous;
      await onProgress({ phase, ...result });
      if (result.applied + result.ambiguous === 0) break;
    }
  }
  await lease.assertQuiescent();
  signal?.throwIfAborted();
  recordMissingSessionRoutes(db);
  const audit = inspectSessionOwnershipCutover(db);
  const checkpoint = createSessionRecoveryCheckpoint(db, checkpointPath);
  assertSnapshotRestoreSafe({baseline:checkpoint.fingerprint,current:ownershipDataFingerprint(db)});
  return { backup, checkpoint, audit, counts, before, after: sessionOwnershipMeasurementConditions(db),
    activated: false };
}

export async function activateSessionOwnershipCutover({ db, lease, consumersReady, checkpoint }) {
  if (consumersReady !== true) throw new Error('ALL_CONSUMERS_MUST_SWITCH_TOGETHER');
  if (!checkpoint?.fingerprint) throw new Error('RECOVERY_CHECKPOINT_RECEIPT_REQUIRED');
  await drain(db,lease);
  if (phase(db)!=='preparing') throw new Error('SESSION_OWNERSHIP_NOT_PREPARED');
  db.exec('BEGIN IMMEDIATE');
  try {
    assertSnapshotRestoreSafe({baseline:checkpoint.fingerprint,current:ownershipDataFingerprint(db)});
    const backup=originalBackup(db);
    const audit = sealLegacyTaskWrites(db);
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('CUTOVER_FOREIGN_KEY_FAILURE');
    const baseline = ownershipDataFingerprint(db);
    await lease.assertQuiescent();
    db.exec('COMMIT');
    return { activated:true, audit, baseline, backup };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Always produce a separate candidate. Never replace the serving file. After
// any user changes, only forward recovery with a compatible binary is safe.
export async function recoverSessionOwnershipCutover({db,lease,activation,destination,checkpointPath,mode}) {
  await drain(db,lease);
  if (mode==='forward') {
    const checkpoint=createSessionRecoveryCheckpoint(db,checkpointPath);
    assertSnapshotRestoreSafe({baseline:checkpoint.fingerprint,current:ownershipDataFingerprint(db)});
    await lease.assertQuiescent();
    return restoreSessionRecoveryCheckpoint({checkpointPath,destination,expectedFingerprint:checkpoint.fingerprint});
  }
  if (mode!=='rollback') throw new Error('RECOVERY_MODE_REQUIRED');
  const state=phase(db);
  const backup=originalBackup(db);
  if (state==='active') {
    if (!activation?.baseline || activation.backup?.fingerprint!==backup.fingerprint)
      throw new Error('RECOVERY_ACTIVATION_RECEIPT_REQUIRED');
    assertSnapshotRestoreSafe({baseline:activation.baseline,current:ownershipDataFingerprint(db)});
  } else if (state!=='preparing') throw new Error('SESSION_OWNERSHIP_NOT_PREPARED');
  await lease.assertQuiescent();
  const restored=restoreSessionRecoveryCheckpoint({checkpointPath:backup.destination,destination,
    expectedFingerprint:backup.fingerprint});
  return {...restored,recoveryMode:'pre-cutover-rollback'};
}

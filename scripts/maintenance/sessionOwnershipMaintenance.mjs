import { buildSessionMigrationMap, migrateSessionOwnership } from '../../apps/backend/src/store/sessionOwnershipMigration.mjs';
import { backupSessionOwnershipDatabase } from './sessionOwnershipRecovery.mjs';

// Use only on the isolated copy or with the application's exclusive lease.
// The caller must retain the backup separately. Nothing is written on startup.
export async function prepareSessionOwnershipCutover({ db, lease, backupPath, signal }) {
  if (typeof lease?.assertQuiescent !== 'function') throw new Error('MAINTENANCE_LEASE_REQUIRED');
  await lease.assertQuiescent();
  signal?.throwIfAborted();
  const backup = backupSessionOwnershipDatabase(db, backupPath);
  const {issues,rows,artifacts} = buildSessionMigrationMap(db);
  return {backup, sessions:rows.length, artifacts:artifacts.length, issues, activated:false};
}

export async function activateSessionOwnershipCutover({ db, lease, consumersReady, backupPath, signal }) {
  if (consumersReady !== true) throw new Error('ALL_CONSUMERS_MUST_SWITCH_TOGETHER');
  const audit = await prepareSessionOwnershipCutover({ db, lease, backupPath, signal });
  if (audit.issues.length) return { ...audit, status:'blocked' };
  await lease.assertQuiescent();
  signal?.throwIfAborted();
  const result = migrateSessionOwnership(db);
  return { ...result, backup:audit.backup, activated:result.status === 'migrated' };
}

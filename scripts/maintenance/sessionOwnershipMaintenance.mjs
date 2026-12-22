import { backupSessionOwnershipDatabase, createSessionRecoveryCheckpoint,
  sessionOwnershipMeasurementConditions } from "./sessionOwnershipRecovery.mjs";
import { inspectSessionOwnershipCutover } from "../../apps/backend/src/store/sessionOwnershipCutover.mjs";

// v49 runs under the normal migration worker and its schema backup. A manual
// maintenance invocation can inspect/checkpoint that result, never stage a
// second ownership conversion against the serving database.
async function quiesce(lease, signal) {
  if (typeof lease?.assertQuiescent !== "function") throw new Error("MAINTENANCE_LEASE_REQUIRED");
  await lease.assertQuiescent();
  signal?.throwIfAborted();
}

export async function prepareSessionOwnershipCutover({ db, lease, backupPath, checkpointPath,
  signal, onProgress = () => {} }) {
  await quiesce(lease, signal);
  const before = sessionOwnershipMeasurementConditions(db);
  const backup = await backupSessionOwnershipDatabase(db, backupPath);
  onProgress({ phase: "backup" });
  await quiesce(lease, signal);
  const audit = inspectSessionOwnershipCutover(db);
  if (!audit.ready) throw new Error("SESSION_OWNERSHIP_ADJUDICATION_REQUIRED");
  const checkpoint = await createSessionRecoveryCheckpoint(db, checkpointPath);
  await quiesce(lease, signal);
  return { backup, checkpoint, audit, before, after: sessionOwnershipMeasurementConditions(db), activated: true };
}

export async function activateSessionOwnershipCutover({ db, lease, consumersReady }) {
  await quiesce(lease);
  if (consumersReady !== true) throw new Error("ALL_CONSUMERS_MUST_SWITCH_TOGETHER");
  const audit = inspectSessionOwnershipCutover(db);
  if (!audit.ready) throw new Error("SESSION_OWNERSHIP_ADJUDICATION_REQUIRED");
  return { activated: true, audit };
}

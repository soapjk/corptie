import { workerSessionSQL } from "./storedSessionProjection.mjs";

// Use the same ordinary-worker predicate as the ownership repository.
export const activeWorkerSessionSQL = `${workerSessionSQL("l")} AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'`;

// Failed cleanup remains manageable in the directory. Dispatch stays closed.
export function visibleWorkerSessionSQL(alias) {
  return `${workerSessionSQL(alias)} AND ${alias}.deleted_at IS NULL AND (${alias}.deletion_status IS NULL OR ${alias}.deletion_status='delete_failed') AND ${alias}.creation_state='ready'`;
}

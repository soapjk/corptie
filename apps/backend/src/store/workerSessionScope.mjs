import { workerSessionSQL } from "./storedSessionProjection.mjs";

// Use the same ordinary-worker predicate as the ownership repository.
export const activeWorkerSessionSQL = `${workerSessionSQL("l")} AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'`;

// Cleanup still owns failed deletions. They must stay out of both the
// conversation directory and its independently paged worker hierarchy.
export function visibleWorkerSessionSQL(alias) {
  return `${workerSessionSQL(alias)} AND ${alias}.deleted_at IS NULL AND ${alias}.deletion_status IS NULL AND ${alias}.creation_state='ready'`;
}

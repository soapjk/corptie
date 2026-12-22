import { workerSessionSQL } from "./storedSessionProjection.mjs";

// Use the same ordinary-worker predicate as the ownership repository.
export const activeWorkerSessionSQL = `${workerSessionSQL("l")} AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'`;

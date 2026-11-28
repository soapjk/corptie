// Plans are fixed SQL owned by the Store. A page and its durable progress are
// written by the caller in ONE transaction. Never loop pages inside that transaction.
export const bulkPageSize = 128;

export function writeRowPage(db, {table, where, set, columns = "rowid"}, args, limit = bulkPageSize) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > bulkPageSize) throw new RangeError("Invalid bulk page size");
  const mutation = set ? `UPDATE ${table} SET ${set}` : `DELETE FROM ${table}`;
  db.run(`${mutation} WHERE (${columns}) IN (SELECT ${columns} FROM ${table} WHERE ${where} LIMIT ?)`, [...args,limit]);
  return db.getRowsModified();
}

// select must select only outstanding rows (for example by durable key).
// Limit the source rows before insertion, within the caller-owned transaction.
export function insertSelectPage(db, {table, columns, select}, args, limit = bulkPageSize) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > bulkPageSize) throw new RangeError("Invalid bulk page size");
  db.run(`INSERT INTO ${table} (${columns}) ${select} LIMIT ?`, [...args,limit]);
  return db.getRowsModified();
}

// Completed steps must shrink their candidate set, including UPDATE and INSERT
// steps. Re-running a step after a crash must be safe. Never advance on failure.
export function writePlanPage(steps, start, apply, budget = bulkPageSize) {
  let remaining = budget;
  for (let i = start; i < steps.length; i++) {
    const changed = apply(steps[i], remaining);
    if (!Number.isSafeInteger(changed) || changed < 0 || changed > remaining) throw new Error("Invalid bulk write count");
    remaining -= changed;
    if (!remaining) return i;
  }
  return null;
}

// Idempotent cleanup with no separate cursor: committed rows stop matching.
// This fits effects whose durable job already gets replayed after interruption.
export function writeMatchingPage(db, steps) {
  return writePlanPage(steps, 0, (step,limit) => writeRowPage(db,step,step.args,limit)) === null;
}

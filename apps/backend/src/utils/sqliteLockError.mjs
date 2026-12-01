export function isSqliteLockError(error) {
  return ["SQLITE_BUSY", "SQLITE_LOCKED"].includes(error?.code)
    || (error?.code === "ERR_SQLITE_ERROR" && /^database(?: table| schema)? is locked(?::.*)?$/i.test(error.message));
}

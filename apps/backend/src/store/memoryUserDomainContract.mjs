const reads = ["readUserMemoryJobs", "readUserMemoryPage", "readSourceMemoryPage", "readUserMemoryDetail", "readUserMemoryAudit", "validateUserMemoryRecall"];
const writes = ["createUserMemoryRecord", "updateUserMemoryRecord", "setUserMemoryRevoked", "reviewUserMemoryRecord", "rollbackUserMemoryAudit"];
export const memoryUserDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));

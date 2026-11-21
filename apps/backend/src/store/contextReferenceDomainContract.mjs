const reads = ["readContextReferenceOwner", "readContextReferenceList", "readOwnedContextReference", "readContextReferenceTarget", "readContextReferenceDocument"];
const writes = ["commitContextReferenceCreate", "commitContextReferenceUpdate", "commitContextReferenceDelete"];
export const contextReferenceDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));

// Pure-data RPC inventory. Host code never imports a database implementation.
export const sceneDomainMethods = Object.freeze({
  listTemplates: "read", getTemplate: "read", getScene: "read", listScenes: "read",
  readView: "read", getRecord: "read", changesAfter: "read", sessionCanAccess: "read",
  createScene: "write", executeCommand: "write", bindSession: "write",
  previewCommand: "write", commitPreview: "write"
});
export const memoryLifecycleDomainMethods = Object.freeze({
  preserveBeforeCompaction: "write", consolidate: "write", rollbackConsolidation: "write"
});
const entry = (method, kind) => [method, Object.freeze({ method, kind })];
export const knowledgeDomainOperations = Object.freeze(Object.fromEntries([
  entry("readKnowledgeOperationReceipt", "read"), entry("readPendingKnowledgeEffects", "read"), entry("acknowledgeKnowledgeEffect", "write"), entry("readContextOperation", "read"),
  entry("readSessionSceneList", "read"), entry("readSessionSceneView", "read"),
  ...Object.entries(sceneDomainMethods).map(([name, kind]) => entry(`scene${name[0].toUpperCase()}${name.slice(1)}`, kind)),
  ...Object.entries(memoryLifecycleDomainMethods).map(([name, kind]) => entry(`memoryLifecycle${name[0].toUpperCase()}${name.slice(1)}`, kind))
]));

export const SESSION_KIND = Object.freeze({
  assistantChat: "assistantChat",
  projectChat: "projectChat",
  worker: "worker",
  legacy: "legacy"
});

const validSessionKinds = new Set(Object.values(SESSION_KIND));
const productSessionKinds = new Set([
  SESSION_KIND.assistantChat,
  SESSION_KIND.projectChat,
  SESSION_KIND.worker
]);

export function normalizeSessionKind(value, fallback = SESSION_KIND.legacy) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized === "workChat") return assertExplicitSessionKind(normalized);
  return validSessionKinds.has(normalized) ? normalized : fallback;
}

export function isProductSessionKind(value) {
  return productSessionKinds.has(typeof value === "string" ? value.trim() : "");
}

// `legacy` is a read/migration sentinel, not a classification that new product
// Sessions may opt into. Reject a supplied empty/unknown value at write
// boundaries instead of silently persisting it as an unclassified Session.
export function assertExplicitSessionKind(value, { allowLegacy = false, field = "sessionKind" } = {}) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || !validSessionKinds.has(normalized) || (!allowLegacy && normalized === SESSION_KIND.legacy)) {
    const error = new TypeError(`${field} must be one of: ${Array.from(productSessionKinds).join(", ")}.`);
    error.code = "SESSION_KIND_INVALID";
    error.field = field;
    error.value = value ?? null;
    throw error;
  }
  return normalized;
}

export function inferSessionKind({ sessionKind, projectId, workerSessionId } = {}) {
  const normalized = normalizeSessionKind(sessionKind);
  if (normalized !== SESSION_KIND.legacy) return normalized;
  if (typeof workerSessionId === "string" && workerSessionId.trim()) return SESSION_KIND.worker;
  if (typeof projectId === "string" && projectId.trim()) return SESSION_KIND.projectChat;
  return SESSION_KIND.assistantChat;
}

import { createHash } from "node:crypto";

export function sessionPermissionRevision(session) {
  const { sandbox, approvalPolicy } = session.external ?? {};
  return createHash("sha256").update(JSON.stringify([sandbox, approvalPolicy])).digest("hex");
}

export function validPermissions(value, { presetOnly = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { sandbox, approvalPolicy } = value;
  return ["workspace-write", "read-only", "danger-full-access"].includes(sandbox)
    && ["on-request", "ask-risky", "on-failure", "never"].includes(approvalPolicy)
    && (!presetOnly || approvalPolicy === (sandbox === "danger-full-access" ? "never" : "on-request"));
}

import { createHash } from "node:crypto";

// Bind the confirmation to the exact installation and its affected references.
// The DB worker repeats this check inside the deletion transaction.
export function installationRevision(item, impact) {
  return createHash("sha256").update(JSON.stringify([
    item.skillId ?? item.serverId, item.name, item.updatedAt, item.packageRevision, item.packageHash,
    item.configRevision, item.enabled, item.builtin, impact
  ])).digest("hex");
}

export function assertInstallationRevision(expected, item, impact) {
  if (expected !== undefined && (!item || !impact || installationRevision(item, impact) !== expected)) {
    throw Object.assign(new Error("Installation or assigned roles changed."), {code:"TARGET_CHANGED",statusCode:409});
  }
}

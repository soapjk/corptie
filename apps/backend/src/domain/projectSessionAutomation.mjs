export function validateSessionAutomation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3
      || typeof value.autoCleanupSessions !== "boolean" || typeof value.autoAdvanceSessions !== "boolean"
      || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw Object.assign(new Error("项目自动化设置无效。"), { code: "INVALID_SESSION_AUTOMATION", status: 400, statusCode: 400 });
  }
  return value;
}

export function canManageSessionAutomation(identity) {
  return (!identity.sshWorkspace || identity.workspaceOwner === true)
    && identity.deviceId !== "cloud-relay-connector" && identity.resourceWritesAllowed !== false;
}

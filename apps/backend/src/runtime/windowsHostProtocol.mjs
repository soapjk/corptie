// Both ends use one fixed OpenSSH subsystem. An empty input (ssh -n) is
// discovery only. All other requests start with a bounded JSON line.
export const windowsHostSubsystem = "corptie-host-v1";
export const windowsControlActions = new Set(["enroll", "redeem", "read", "release"]);
export const maxHostHeaderBytes = 16 * 1024;

export function parseWindowsHealth(stdout, expectedServerId) {
  const value = JSON.parse(stdout);
  if (value?.protocol !== windowsHostSubsystem || value.platform !== "win32"
      || value.service !== "corptie-backend" || value.ok !== true
      || typeof value.version !== "string" || !value.version || value.version.length > 80
      || typeof value.serverId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.serverId)
      || typeof value.storeReady !== "boolean" || typeof value.deviceGatewayReady !== "boolean"
      || typeof value.readOnly !== "boolean" || typeof value.maintenance !== "boolean" || (expectedServerId && value.serverId !== expectedServerId)) {
    throw new Error("Invalid or changed Windows host.");
  }
  return value;
}

export function windowsHostHeader(serverId, action, input) {
  const line = JSON.stringify({ protocol: windowsHostSubsystem, serverId, action, input }) + "\n";
  if (Buffer.byteLength(line) > maxHostHeaderBytes) throw new RangeError("Host request too large.");
  return line;
}

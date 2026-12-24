import { join } from "node:path";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { ClientDeviceAuthority, deviceError } from "../application/clientDeviceAuthority.mjs";
import { HostReadRelay, issueHostReadInvite, invalidateHostReadInvites } from "../application/hostReadRelay.mjs";
import { BackendDataRootOwnership } from "./backendDataRootOwnership.mjs";
import { resolveDataRootLayout } from "./dataRootLayout.mjs";
import { protectDirectory } from "./system/files.mjs";

// The selected project roots limit directory access. They are never part of
// the backend, account or device identity. Keep development data isolated.
export function workspaceLayout(directory, environment = "production") {
  if (!["development", "production"].includes(environment)) throw new Error("Invalid host environment.");
  return resolveDataRootLayout(join(directory, environment === "development" ? "backend-dev" : "backend"), environment);
}

export function workspaceEnvironment(directory, roots, env = process.env) {
  const layout = workspaceLayout(directory, env.CORPTIE_ENV || "production");
  if (env.CORPTIE_RUN_ID || env.CORPTIE_DB_PATH) throw new Error("Cannot host an isolated or redirected database.");
  return {
    CORPTIE_HOME: layout.dataRoot,
    CORPTIE_DATA_ROOT: layout.dataRoot,
    CORPTIE_DATA_ROOT_SELECTION_PATH: join(layout.dataRoot, "data-root.json"),
    CORPTIE_DEFAULT_WORKSPACE: roots[0].path
  };
}

export async function prepareWindowsWorkspace(directory, roots) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Use a protected SSH host directory.");
  const layout = workspaceLayout(directory, process.env.CORPTIE_ENV || "production");
  const entries = await readdir(directory);
  if (!entries.includes("backend") && layout.environment === "production"
      && entries.some(name => /^workspace-\d+-\d+$/.test(name))) {
    throw new Error("Existing per-root preview data detected. Preserve the original directories and migrate the selected backend before starting.");
  }
  Object.assign(process.env, workspaceEnvironment(directory, roots));
  await mkdir(layout.dataRoot, { recursive: true, mode: 0o700 });
  protectDirectory(layout.dataRoot).close();
  return layout;
}

export async function bindWorkspaceRoots(authority, roots) {
  const prior = authority.state.workspaceRoots;
  if (prior?.length === roots.length && prior.every((r, i) =>
    r.path === roots[i].path && r.identity === roots[i].identity)) return;
  // Only the owner changes the roots, under the existing backend ownership
  // lock. A previous authorization can never be enlarged by a reconfiguration.
  await invalidateHostReadInvites(authority.directory);
  await authority.change(state => {
    state.hostReadGrants = [];
    state.workspaceRoots = roots;
    delete state.desktopSharing;
  });
}

export async function workspaceControl(authority, relay, request) {
  const { action, gatewayId, deviceId } = request;
  if (action === "grants") return relay.incoming();
  if (action === "invite") return issueHostReadInvite(authority.directory);
  if (action === "revoke" && gatewayId && deviceId) {
    if (!relay.incoming().some(g => g.gatewayId === gatewayId && g.deviceId === deviceId)) {
      throw deviceError("HOST_GRANT_NOT_FOUND", 404);
    }
    return relay.revokeIncoming(request);
  }
  if (action === "disable") {
    await invalidateHostReadInvites(authority.directory);
    await authority.change(state => { state.hostReadGrants = []; delete state.desktopSharing; });
    return { serverId: authority.state.serverId, enabled: false };
  }
  throw deviceError("HOST_ACCESS_DENIED", 403);
}

// Only explicit local administration may open the stopped backend's grants.
// Never initialize a new identity, rotate the admin token or touch access.sqlite.
export async function offlineWorkspaceControl(directory, request, environment) {
  if (!["grants", "revoke", "disable"].includes(request.action)) throw deviceError("WORKSPACE_OFFLINE", 409);
  const layout = workspaceLayout(directory, environment);
  const devices = join(layout.dataRoot, "client-devices");
  if (!(await lstat(devices)).isDirectory()) throw deviceError("INVALID_AUTH_DIRECTORY", 403);
  const root = protectDirectory(layout.dataRoot);
  let owner, guard;
  try {
    guard = protectDirectory(devices);
    owner = await BackendDataRootOwnership.acquire({ stateDirectory: layout.stateDirectory, environment });
    const authority = new ClientDeviceAuthority(devices);
    await authority.initialize({ existingGrantsOnly: true });
    const relay = new HostReadRelay(authority, null, null, null);
    try { return await workspaceControl(authority, relay, request); }
    finally { await relay.close(); }
  } finally {
    try { await owner?.release(); }
    finally { guard?.close(); root?.close(); }
  }
}

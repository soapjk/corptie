import { parentPort, workerData } from "node:worker_threads";
import { currentBuild } from "../application/backendBuildInfo.mjs";
import { deviceError } from "../application/clientDeviceAuthority.mjs";
import { browseProjectDirectory } from "../application/clientProjectDirectories.mjs";
import { HostReadRelay, issueHostReadInvite } from "../application/hostReadRelay.mjs";
import { workspacePath } from "../application/hostWorkspaceRelay.mjs";
import { ClientInventoryDatabase } from "../store/clientInventoryDatabase.mjs";
import { WindowsHostAuthority } from "../store/windowsHostAuthority.mjs";
import { captureHostRoots, hostDirectoryPolicy } from "./windowsHostDirectories.mjs";
import { windowsControlActions, windowsHostSubsystem } from "./windowsHostProtocol.mjs";

const denied = () => deviceError("HOST_ACCESS_DENIED", 403);
const unavailable = () => deviceError("HOST_OPERATION_UNAVAILABLE", 403);

// This host only exposes directory selection. No project registrations,
// Provider resources, admin routes or generic HTTP proxy are reachable.
async function workspace(relay, { method, path, headers, input }) {
  if (!workspacePath(method, path) || headers.origin !== undefined || headers.authorization !== undefined
      || headers["x-corptie-relay-cloud-device-id"] !== undefined) throw denied();
  const grant = relay.delegatedGrant(headers);
  const identity = { deviceId: grant.principalId, serverId: relay.authority.state.serverId,
    name: grant.deviceName, sshWorkspace: true };
  const roots = relay.store.hostDirectories.roots;
  let result;
  if (method === "POST" && path === "/client/v1/projects/browse-directory") {
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some(key => !["path", "checkProjectRoot"].includes(key))) {
      throw deviceError("INVALID_DIRECTORY", 400);
    }
    // Accept the existing picker's optional Git hint request but do not
    // launch programs from a browsed Windows directory in read-only mode.
    result = await browseProjectDirectory(input.path, relay.store, identity);
  } else if (method === "GET" && path === "/client/v1/projects/create") {
    result = { schemaVersion: 1, directoryBrowsing: true, directoryRoots: roots, agents: [] };
  } else if (method === "GET" && path === "/client/v1/settings/project-directories") {
    result = { schemaVersion: 1, roots };
  } else if (method === "GET" && path === "/client/v1/me") {
    result = identity;
  } else if (method === "GET" && path === "/client/v1/capabilities") {
    result = { schemaVersion: 1, service: "corptie", deviceAuthentication: true, businessAPI: true,
      readOnly: true, inventoryLists: true, messages: false, controlRead: false, controlWrite: false,
      projectCreation: false, workerSessionManagement: false, projectManagement: false, chatCreation: false,
      projectDiscussion: false, eventStream: false, remoteFileAccess: false };
  } else if (method === "GET" && /^\/client\/v1\/projects(?:\?|$)/.test(path)) {
    result = relay.readAPI.list("projects", new URLSearchParams(path.split("?")[1]));
  } else throw unavailable();
  // A concurrent SSH process may have revoked the grant while we read disk.
  relay.delegatedGrant(headers);
  return result;
}

async function dispatch(authority, local, request) {
  if (local && request.action === "enable") return authority.configure(await captureHostRoots(request.roots));
  if (local && request.action === "disable") return authority.configure([]);
  const state = authority.state;
  if (local && request.action === "status") {
    return { enabled: state.enabled, roots: state.roots.map(root => root.path) };
  }
  if (!local && request.serverId && request.serverId !== state.serverId) throw denied();
  if (request.action === "health") {
    return { protocol: windowsHostSubsystem, service: "corptie-backend", platform: "win32",
      ok: true, version: currentBuild.version, serverId: state.serverId,
      storeReady: true, deviceGatewayReady: state.enabled, maintenance: !state.enabled, readOnly: true };
  }
  if (!local && (request.protocol !== windowsHostSubsystem || request.serverId !== state.serverId)) throw denied();
  if (!state.enabled || !state.roots.length) throw deviceError("REMOTE_ACCESS_DISABLED", 409);

  const store = { hostDirectories: hostDirectoryPolicy(state.roots),
    listClientProjectPage: () => ({ items: [], hasMore: false, nextCursor: null }) };
  const relay = new HostReadRelay(authority, null, new ClientInventoryDatabase(store), store);
  try {
    if (local) {
      if (request.action === "grants") return relay.incoming();
      if (request.action === "revoke" && request.gatewayId && request.deviceId) return await relay.revokeIncoming(request);
      if (request.action === "invite") return await issueHostReadInvite(authority.directory);
      throw unavailable();
    }
    const { action, input } = request;
    if (action === "workspace") return await workspace(relay, request.http);
    if (!windowsControlActions.has(action) || !input || typeof input !== "object" || input.action !== action) throw unavailable();
    if (action === "enroll") return await relay.enroll(input);
    if (action === "redeem") return await relay.redeem(input);
    return await relay.target(action, input);
  } finally {
    await relay.close();
  }
}

const { directory, local, request } = workerData;
let authority;
try {
  authority = await WindowsHostAuthority.open(directory, local && request.action === "enable");
  const body = await dispatch(authority, local, request);
  parentPort.postMessage({ status: 200, body });
} catch (error) {
  if (!local && request.serverId && error.code === "ENOENT") error = denied();
  const status = error.status ?? 500;
  const code = status < 500 ? error.code : "HOST_UNAVAILABLE";
  parentPort.postMessage({ status, body: { code }, ...(local && { detail: error.message }) });
} finally {
  authority?.close();
}

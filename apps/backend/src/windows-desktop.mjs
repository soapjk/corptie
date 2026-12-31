import { windowsDataRoot } from "./runtime/windowsDataRoot.mjs";
import { lstat, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { desktopProviderSetup } from "./application/desktopProviderSetup.mjs";
import { hostDisplayPath } from "./runtime/windowsHostDirectories.mjs";
import { prepareWindowsWorkspace } from "./runtime/windowsWorkspaceControl.mjs";
import { startWindowsWorkspaceHost } from "./runtime/windowsWorkspaceHost.mjs";
import { manageWindowsHost } from "./runtime/windowsHostProcess.mjs";
import { configureWorkspaceHost } from "./runtime/system/host.mjs";

if (process.platform !== "win32" || process.arch !== "x64" || !process.send || process.env.SSH_CONNECTION)
  throw new Error("Launch Corptie from the Windows desktop.");
const home = userInfo().homedir;
const directory = join(home, "AppData", "Local", "Corptie", "SSHHost");
await prepareWindowsWorkspace(directory, [{ path: home }]);

const directories = {
  desktop: true, roots: [hostDisplayPath(home)], display: hostDisplayPath,
  async resolve() {
    throw Object.assign(new Error("DIRECTORY_ACCESS_DENIED"), { status: 403, code: "DIRECTORY_ACCESS_DENIED" });
  }
};
configureWorkspaceHost({
  directories,
  async start(ports) {
    const { gateway, shutdown, port, firstRunSetup } = ports;
    const { authority } = gateway;
    const provider = desktopProviderSetup(firstRunSetup);
    // Only the local desktop process can bind a verified relay to this login.
    gateway.windowsCloudPeers = new Set();
    async function manageCloud(input) {
      if (input.action === "disconnected" && gateway.cloudHostID && input.hostId === gateway.cloudHostID) {
        // Retire the live relay permission without revoking the registered device.
        gateway.windowsCloudPeers.delete(input.deviceId);
        return true;
      }
      if (input.action === "remove") {
        gateway.windowsCloudPeers.delete(input.deviceId);
        return authority.revokeCloudDevice(input.deviceId);
      }
      if (input.action === "peer" && gateway.cloudHostID && input.hostId === gateway.cloudHostID) {
        const { id, displayName } = input.peer;
        await authority.registerCloudRelayPeer({ cloudDeviceId: id, name: displayName });
        gateway.windowsCloudPeers.add(id);
        return true;
      }
      if (input.action !== "start" && input.action !== "stop") throw Error("INVALID_INPUT");
      gateway.windowsCloudPeers.clear();
      gateway.cloudHostID = input.action === "start" ? input.hostId : null;
      if (!gateway.cloudHostID) return authority.revokeCloudDevice();
      return authority.syncCloudDevices(input.devices);
    }
    let stopped = false;
    // OpenSSH owns OS login. This private endpoint is available only to the
    // Windows user running Corptie and never changes the system SSH service.
    let listener;
    try { listener = await startWindowsWorkspaceHost({ ...ports, directory }); }
    catch { console.error("DESKTOP_SSH_UNAVAILABLE"); }

    const migration=windowsDataRoot({
      coordinator:ports.dataRootMigrationCoordinator,maintenance:gateway.maintenance,
      inspect:()=>gateway.inspectUpgradeBlockers(false),
      workspace:listener, cloudPeers:gateway.windowsCloudPeers
    });
    async function manage(input) {
      if (input.scope==="dataRoot") return migration.command(input);
      if (migration.busy()) throw Error("DATA_ROOT_MIGRATION_IN_PROGRESS");
      if (input.scope === "cloud") return manageCloud(input);
      if (input.scope === "provider") return provider(input);
      const { action, path } = input;
      if (input.scope === "directory") {
        if (action === "status" && !await lstat(join(directory, "access.sqlite")).catch(error => {
          if (error.code !== "ENOENT") throw error;
        })) return { enabled: false, roots: [] };
        const result = await manageWindowsHost(directory, "directory",
          action === "enable" ? { action, roots: [path] } : { action });
        if (result.status !== 200) throw new Error(result.body.code);
        return result.body;
      }
      if (input.scope === "workspace" && action === "status") {
        return { enabled: Boolean(listener), roots: [], unavailable: !listener };
      }
      throw new Error("INVALID_INPUT");
    }
    let serial = Promise.resolve();
    process.on("message", ({ id, input }) => {
      if (stopped) return;
      if (input?.scope==="dataRoot" && input.action==="status") {
        if(process.connected) process.send({id,value:migration.status()});
        return;
      }
      serial = serial.then(async () => {
        if (stopped) return;
        let reply;
        try { reply = { id, value: await manage(input) }; }
        catch (error) {
          const code = error.code ?? error.message;
          reply = { id, error: /^[A-Z_]{3,64}$/.test(code) ? code : "SETUP_FAILED" };
        }
        if (process.connected) process.send(reply);
      });
    });
    const build = await readFile(new URL("../desktop-build", import.meta.url), "utf8");
    if (process.connected) {
      process.once("disconnect", () => { if (!stopped) void shutdown(); });
      process.send({ type: "ready", build,
        port, serverId: authority.state.serverId, token: authority.adminToken });
    } else setImmediate(shutdown);
    return { close() { stopped = true; listener?.close(); } };
  }
});
await import("./server.mjs");

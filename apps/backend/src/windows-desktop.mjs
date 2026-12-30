import { windowsDataRoot } from "./runtime/windowsDataRoot.mjs";
import { lstat, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { desktopProviderSetup } from "./application/desktopProviderSetup.mjs";
import { captureHostRoots, hostDirectoryPolicy, hostDisplayPath } from "./runtime/windowsHostDirectories.mjs";
import { prepareWindowsWorkspace, workspaceControl } from "./runtime/windowsWorkspaceControl.mjs";
import { startWindowsWorkspaceHost } from "./runtime/windowsWorkspaceHost.mjs";
import { manageWindowsHost } from "./runtime/windowsHostProcess.mjs";
import { configureWorkspaceHost } from "./runtime/system/host.mjs";

if (process.platform !== "win32" || process.arch !== "x64" || !process.send || process.env.SSH_CONNECTION)
  throw new Error("Launch Corptie from the Windows desktop.");
const home = userInfo().homedir;
const directory = join(home, "AppData", "Local", "Corptie", "SSHHost");
await prepareWindowsWorkspace(directory, [{ path: home }]);

let policy, listener, cloudPolicy;
const directories = {
  get cloud() { return cloudPolicy; },
  get roots() { return policy?.roots ?? []; },
  display: hostDisplayPath,
  async resolve(value) {
    if (!policy) throw Object.assign(new Error("DIRECTORY_ACCESS_DENIED"), { status: 403, code: "DIRECTORY_ACCESS_DENIED" });
    return policy.resolve(value);
  }
};
configureWorkspaceHost({
  directories,
  async start(ports) {
    const { gateway, shutdown, port, firstRunSetup } = ports;
    const { authority } = gateway;
    const provider = desktopProviderSetup(firstRunSetup);
    // Only the trusted desktop IPC can change this set. It is never populated by
    // an incoming relay message or by registering a device with Cloud.
    gateway.windowsCloudPeers = new Set();
    async function manageCloud(input) {
      if (input.action === "capture") return captureHostRoots([input.path]);
      if (input.action === "remove") {
        gateway.windowsCloudPeers.delete(input.deviceId);
        return authority.revokeCloudDevice(input.deviceId);
      }
      gateway.windowsCloudPeers.clear();
      gateway.cloudHostID = null;
      cloudPolicy = undefined;
      if (input.action === "stop") return authority.revokeCloudDevice();
      if (input.action !== "start") throw Error("INVALID_INPUT");
      const next = hostDirectoryPolicy(input.roots);
      for (const root of input.roots) await next.resolve(root.path);
      if (input.confirmed) await authority.syncCloudDevices(input.peers.map(({id}) => ({id})));
      const trusted = new Set();
      for (const peer of input.peers) {
        if (input.confirmed) {
          await authority.registerCloudRelayPeer({cloudDeviceId: peer.id, name: peer.displayName});
        } else {
          // Revoked or deleted grants require fresh local consent.
          try { authority.authenticateCloudRelayPeer(peer.id); }
          catch { continue; }
        }
        trusted.add(peer.id);
      }
      cloudPolicy = next;
      gateway.cloudHostID = input.hostId;
      gateway.windowsCloudPeers = trusted;
      return [...trusted];
    }
    let stopped = false;
    const close = () => { listener?.close(); listener = policy = undefined; };
    async function share(roots) {
      const next = hostDirectoryPolicy(roots);
      for (const root of roots) await next.resolve(root.path);
      listener = await startWindowsWorkspaceHost({ ...ports, roots, directory });
      policy = next;
      try {
        if (!authority.state.desktopSharing) await authority.change(state => { state.desktopSharing = true; });
        if (stopped) close();
      } catch (error) { close(); throw error; }
    }
    // A missing or replaced shared root disables remote access, never local work.
    if (authority.state.desktopSharing) {
      try { await share(authority.state.workspaceRoots); }
      catch { console.error("DESKTOP_SHARE_UNAVAILABLE"); }
    }

    const migration=windowsDataRoot({
      coordinator:ports.dataRootMigrationCoordinator,maintenance:gateway.maintenance,
      inspect:()=>gateway.inspectUpgradeBlockers(false),
      blocked:()=>Boolean(listener || cloudPolicy || gateway.windowsCloudPeers.size)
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
      if (input.scope !== "workspace") throw new Error("INVALID_INPUT");
      if (action === "enable") {
        if (listener) throw new Error("ALREADY_ENABLED");
        await share(await captureHostRoots([path]));
      } else if (action === "disable") {
        if (listener) {
          await listener.manage({ action });
          close();
        } else {
          await workspaceControl(authority, gateway.hostRelay, { action });
        }
      } else if (action === "invite" && listener) return listener.manage({ action });
      else if (action !== "status") throw new Error("INVALID_INPUT");
      return { enabled: Boolean(listener), roots: directories.roots, unavailable: !listener && !!authority.state.desktopSharing };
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
    return { close() { stopped = true; close(); } };
  }
});
await import("./server.mjs");

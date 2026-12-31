import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { currentBuild } from "../application/backendBuildInfo.mjs";
import { deviceError } from "../application/clientDeviceAuthority.mjs";
import { sessionSyncPath } from "../application/sessionSyncSocket.mjs";
import { bindWorkspaceRoots, workspaceControl } from "./windowsWorkspaceControl.mjs";
import { maxHostHeaderBytes, windowsControlActions, windowsHostSubsystem } from "./windowsHostProtocol.mjs";
import { authenticatePeer, endpointPath, readLine, workspaceAlive, workspaceEndpoint } from "./windowsWorkspaceChannel.mjs";

const secret = () => randomBytes(32).toString("base64url");
const denied = () => deviceError("HOST_ACCESS_DENIED", 403);

// Never pipe SSH to the desktop/admin listener. Give one authenticated
// connection to the existing workspace gateway, including its live grant
// checks and stream cancellation on revocation.
function workspaceHttp(gateway) {
  const server = http.createServer({ maxHeaderSize: maxHostHeaderBytes });
  server.maxRequestsPerSocket = 1;
  function allowed(request) {
    request.socket.setTimeout(0);
    return Boolean(request.headers["x-corptie-host-key"])
      && request.headers["x-corptie-target-host"] === gateway.authority.state.serverId
      && gateway.localGrantChannel(request);
  }
  server.on("request", (request, response) => {
    response.shouldKeepAlive = false;
    if (!allowed(request)) return response.writeHead(403).end();
    gateway.handle(request, response).catch(() => response.destroy());
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("upgrade", (request, socket, head) => {
    if (!allowed(request) || request.method !== "GET" || request.url !== sessionSyncPath) return socket.destroy();
    gateway.upgrade(request, socket, head);
  });
  return server;
}

export async function startWindowsWorkspaceHost({ directory, gateway, shutdown, roots, environment = "production",
    health = () => ({ storeReady: Boolean(gateway.authority?.state), deviceGatewayReady: Boolean(gateway),
      maintenance: Boolean(gateway.maintenance?.active) }) }) {
  const { authority, hostRelay } = gateway;
  const serverId = authority.state.serverId;
  const endpoint = { serverId, environment, pid: process.pid, client: secret(), server: secret() };
  const path = endpointPath(directory);
  const httpServer = workspaceHttp(gateway);
  const clients = new Set();
  let stopped = false;
  // Only authenticated workspace channels and operations block a data move.
  // Health checks and the resident listener remain available during maintenance.
  let active = 0;
  function enter() {
    if (stopped) throw denied();
    if (gateway.maintenance?.active) throw deviceError("BACKEND_MAINTENANCE", 503);
    active++;
  }
  async function run(operation) {
    enter();
    try { return await operation(); }
    finally { active--; }
  }
  // Serialize control operations only. No request/stream/heartbeat queues here.
  let controls = Promise.resolve();
  function control(operation) {
    return run(() => {
      const current = controls.then(() => {
        if (stopped) throw denied();
        return operation();
      });
      controls = current.catch(() => {});
      return current;
    });
  }
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    accept(socket).catch(() => socket.destroy());
  });

  async function accept(socket) {
    await authenticatePeer(socket, endpoint.client);
    socket.write(endpoint.server + "\n");
    const line = await readLine(socket, maxHostHeaderBytes + 256);
    if (!line || stopped) return socket.destroy();
    const request = JSON.parse(line.toString("utf8"));
    const { action, input, local } = request;
    const target = request.protocol === windowsHostSubsystem && request.serverId === serverId;
    if (action === "workspace") {
      if (!target || socket.destroyed) return socket.destroy();
      enter();
      socket.once("close", () => { active--; });
      httpServer.emit("connection", socket);
      socket.resume();
      return;
    }
    try {
      let body;
      if (action === "health") {
        body = { protocol: windowsHostSubsystem, service: "corptie-backend", platform: "win32",
          ok: true, version: currentBuild.version, serverId, ...health(), readOnly: false };
      } else if (local === true) {
        body = await control(async () => {
          const result = await workspaceControl(authority, hostRelay, request);
          if (action === "disable") {
            stopped = true;
            for (const client of clients) if (client !== socket) client.destroy();
            if (socket.destroyed) shutdown();
            else socket.once("close", shutdown);
          }
          return result;
        });
      } else {
        if (!target || !windowsControlActions.has(action) || input?.action !== action) throw denied();
        if (action === "enroll") body = await control(() => hostRelay.enroll(input));
        else if (action === "redeem") body = await control(() => hostRelay.redeem(input));
        else body = await run(() => hostRelay.target(action, input));
      }
      socket.end(JSON.stringify(action === "health" && !local ? body : { status: 200, body }) + "\n");
    } catch (error) {
      const status = error.status ?? 500;
      socket.end(JSON.stringify({ status, body: { code: status < 500 ? error.code : "HOST_UNAVAILABLE" } }) + "\n");
    }
  }

  // The backend already holds its Data Root lock and fixed listener.
  // Recover a dead process's descriptor only during explicit local startup.
  const prior = await workspaceEndpoint(directory);
  if (prior) {
    if (workspaceAlive(prior)) throw new Error("An execution host is already active.");
    unlinkSync(path);
  }
  if (roots) await bindWorkspaceRoots(authority, roots);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    endpoint.port = server.address().port;
    writeFileSync(path, JSON.stringify(endpoint), { flag: "wx", mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    get busy() { return active > 0; },
    manage: request => control(() => workspaceControl(authority, hostRelay, request)),
    close() {
      if (!server.listening) return;
      stopped = true;
      server.close();
      for (const socket of clients) socket.destroy();
      try { unlinkSync(path); }
      catch (error) { if (error.code !== "ENOENT") console.error("[windows-workspace] endpoint cleanup", error.code); }
    }
  };
}

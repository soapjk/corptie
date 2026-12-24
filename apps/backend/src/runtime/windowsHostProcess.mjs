import { Duplex, PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { forwardWorkspace, readLine, workspaceAlive, workspaceEndpoint } from "./windowsWorkspaceChannel.mjs";
import http from "node:http";
import { Worker } from "../utils/backendLogging.mjs";
import { maxHostHeaderBytes, windowsControlActions, windowsHostSubsystem } from "./windowsHostProtocol.mjs";

export function runHostCommand(directory, request, local = false) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./windowsHostWorker.mjs", import.meta.url), {
      workerData: { directory, request, local }, stdout: true
    });
    // The subsystem stdout is a protocol stream. Worker diagnostics never
    // become part of a response, including a database slow-query warning.
    worker.stdout.resume();
    let reply;
    worker.once("message", packet => { reply = packet; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code || !reply) reject(new Error("Host worker failed."));
      else resolve(reply);
    });
  });
}

async function readHeader(stream) {
  const line = await readLine(stream);
  if (!line) return { action: "health" };
  const value = JSON.parse(line.toString("utf8"));
  if (value?.protocol !== windowsHostSubsystem || typeof value.serverId !== "string"
      || !(value.action === "workspace" || value.action === "health" || windowsControlActions.has(value.action))) throw new Error("Invalid action");
  return { protocol: value.protocol, serverId: value.serverId, action: value.action, input: value.input };
}

async function readRequest(req) {
  const { method, url: path, headers } = req;
  if (!["GET", "POST"].includes(method) || headers.upgrade || headers.expect) throw new Error("Invalid request");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 8192) throw new Error("Body too large");
    chunks.push(chunk);
  }
  if (method === "POST" && !/^application\/json(?:;|$)/i.test(headers["content-type"] ?? "")) throw new Error("JSON required");
  return { method, path, headers, input: size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null };
}

// One HTTP exchange on the SSH stream. Never listen on a TCP port or
// forward bytes to a desktop/admin server. Node parses HTTP and chunking.
function serveWorkspace(directory, header, readable, writable) {
  return new Promise((resolve, reject) => {
    const socket = Duplex.from({ readable, writable });
    const server = http.createServer({ maxHeaderSize: maxHostHeaderBytes });
    server.maxRequestsPerSocket = 1;
    let started = false;
    server.on("request", async (req, res) => {
      if (started) return socket.destroy();
      started = true;
      let packet;
      try {
        const request = await readRequest(req);
        packet = await runHostCommand(directory, { ...header, http: request });
      } catch {
        packet = { status: 400, body: { code: "HOST_PROTOCOL_INVALID" } };
      }
      if (socket.destroyed) return;
      const bytes = Buffer.from(JSON.stringify(packet.body));
      res.writeHead(packet.status, { "content-type": "application/json", "content-length": bytes.length,
        "cache-control": "no-store", connection: "close" });
      res.end(bytes);
    });
    server.on("clientError", () => socket.destroy());
    server.on("upgrade", () => socket.destroy());
    socket.once("error", reject);
    socket.once("finish", resolve);
    socket.once("close", resolve);
    server.emit("connection", socket);
  });
}

export async function serveWindowsHost(directory, readable, writable, connected) {
  const header = await readHeader(readable);
  const endpoint = await workspaceEndpoint(directory);
  // A pinned directory-only host must remain directory-only even while the
  // execution endpoint is running. Only an unpinned discovery selects it.
  if (header.serverId ? header.serverId === endpoint?.serverId : workspaceAlive(endpoint)) {
    return forwardWorkspace(endpoint, header, readable, writable, connected);
  }
  if (header.action === "workspace") return serveWorkspace(directory, header, readable, writable);
  const packet = await runHostCommand(directory, header);
  writable.end(JSON.stringify(header.action === "health" ? packet.body : packet) + "\n");
}

// Local management is explicitly scoped. An absent workspace endpoint must
// never make a revoke/disable mutate the directory-only authorization store.
export async function manageWindowsHost(directory, scope, request, environment = "production") {
  if (scope === "directory") return runHostCommand(directory, request, true);
  if (scope !== "workspace") throw new Error("Choose Directory or Workspace.");
  const endpoint = await workspaceEndpoint(directory);
  if (!workspaceAlive(endpoint)) {
    const { offlineWorkspaceControl } = await import("./windowsWorkspaceControl.mjs");
    return { status: 200, body: await offlineWorkspaceControl(directory, request, environment) };
  }
  if (environment !== endpoint.environment) throw new Error("Workspace environment mismatch.");
  const output = new PassThrough();
  const data = text(output);
  await forwardWorkspace(endpoint, { ...request, local: true }, null, output);
  return JSON.parse(await data);
}

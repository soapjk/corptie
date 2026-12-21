import http from "node:http";
import { Duplex } from "node:stream";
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
  const chunks = [];
  let length = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    const index = chunk.indexOf(10);
    const count = index === -1 ? chunk.length : index;
    length += count;
    if (length >= maxHostHeaderBytes) throw new Error("Invalid header");
    chunks.push(chunk.subarray(0, count));
    if (index === -1) continue;
    if (index + 1 < chunk.length) stream.unshift(chunk.subarray(index + 1));
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value?.protocol !== windowsHostSubsystem || typeof value.serverId !== "string"
        || !(value.action === "workspace" || windowsControlActions.has(value.action))) throw new Error("Invalid action");
    return { protocol: value.protocol, serverId: value.serverId, action: value.action, input: value.input };
  }
  if (length) throw new Error("Incomplete header");
  return { action: "health" };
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

export async function serveWindowsHost(directory, readable, writable) {
  const header = await readHeader(readable);
  if (header.action === "workspace") return serveWorkspace(directory, header, readable, writable);
  const packet = await runHostCommand(directory, header);
  writable.end(JSON.stringify(header.action === "health" ? packet.body : packet) + "\n");
}

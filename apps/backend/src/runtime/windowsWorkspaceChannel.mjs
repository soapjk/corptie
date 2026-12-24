import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { maxHostHeaderBytes } from "./windowsHostProtocol.mjs";

export const endpointPath = directory => join(directory, "workspace.endpoint");

export async function readLine(stream, limit = maxHostHeaderBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    const index = chunk.indexOf(10);
    const count = index === -1 ? chunk.length : index;
    length += count;
    if (length >= limit) throw new Error("Invalid header");
    chunks.push(chunk.subarray(0, count));
    if (index === -1) continue;
    if (index + 1 < chunk.length) stream.unshift(chunk.subarray(index + 1));
    return Buffer.concat(chunks);
  }
  if (length) throw new Error("Incomplete header");
  return null;
}

export async function workspaceEndpoint(directory) {
  try {
    const value = JSON.parse(await readFile(endpointPath(directory), "utf8"));
    if (!/^[a-f0-9-]{36}$/i.test(value?.serverId) || !["production", "development"].includes(value.environment)
        || !Number.isInteger(value?.port) || value.port < 1 || value.port > 65535 ||
        !Number.isSafeInteger(value.pid) || value.pid < 1 ||
        ![value.server, value.client].every(key => typeof key === "string" && /^[a-z0-9_-]{43}$/i.test(key))) {
      throw new Error("Invalid execution endpoint.");
    }
    return value;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// Use only for discovery, explicit management and startup. Pinned requests
// never probe another target or replay a failed request.
export function workspaceAlive(endpoint) {
  if (!endpoint) return false;
  try { process.kill(endpoint.pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

export async function authenticatePeer(socket, expected) {
  const proof = await readLine(socket, 64);
  if (!proof || proof.length !== 43 || !timingSafeEqual(proof, Buffer.from(expected))) {
    throw new Error("Windows workspace endpoint authentication failed.");
  }
}

// The endpoint file is inside the login user's protected directory. A stale
// port must prove its identity before it sees any remote credential.
export async function forwardWorkspace(endpoint, request, readable, writable, connected) {
  const socket = connect({ host: "127.0.0.1", port: endpoint.port });
  socket.setTimeout(10000, () => socket.destroy(new Error("Windows workspace startup timed out.")));
  const closed = once(socket, "close");
  closed.catch(() => {});
  try {
    socket.write(endpoint.client + "\n");
    await authenticatePeer(socket, endpoint.server);
    socket.setTimeout(0);
    socket.write(JSON.stringify(request) + "\n");
    socket.pipe(writable);
    if (request.action === "workspace") {
      connected?.();
      const disconnect = () => socket.destroy();
      writable.once("close", disconnect);
      readable.once("error", disconnect);
      readable.pipe(socket);
      try { await closed; }
      finally {
        writable.off("close", disconnect);
        readable.off("error", disconnect);
        readable.unpipe(socket);
        readable.pause();
      }
    } else await closed;
  } finally {
    socket.destroy();
  }
}

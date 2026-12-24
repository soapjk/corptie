import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { deviceError } from "../../application/clientDeviceAuthority.mjs";

// Only the OS account that owns the Corptie service can enter this private
// directory. The SSH operation never handles the target's admin credential.
export async function ownerEndpoint({ enroll, incoming, revoke, maintainBackend }) {
  if (process.platform === "win32") throw deviceError("HOST_OPERATION_UNAVAILABLE", 403);
  const directory = await mkdtemp("/tmp/corptie-enroll-");
  const socketPath = join(directory, "owner.sock");
  const server = http.createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/grants" && !req.headers.origin) {
        res.end(JSON.stringify(incoming()));
        return;
      }
      const action = req.url === "/grant" ? enroll : req.url === "/revoke" ? revoke
        : req.url === "/backend-maintenance" ? maintainBackend : null;
      if (req.method !== "POST" || !action || req.headers.origin) throw deviceError("HOST_ACCESS_DENIED", 403);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        if ((length += chunk.length) > 4096) throw deviceError("HOST_GRANT_INVALID", 400);
        chunks.push(chunk);
      }
      const result = await action(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200); res.end(JSON.stringify(result));
    } catch (error) { res.writeHead(error.status ?? 400); res.end(JSON.stringify({ code: error.code ?? "HOST_GRANT_INVALID" })); }
  });
  server.maxConnections = 8;
  try { server.listen(socketPath); await once(server, "listening"); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  server.unref();
  return { socketPath, async close() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  } };
}

// The interactive launcher sets this in-process before importing server.mjs.
// Never accept an SSH header or an inherited environment variable as a host policy.
export let workspaceHost = null;
export function configureWorkspaceHost(host) {
  if (workspaceHost) throw new Error("Host already configured.");
  workspaceHost = host;
}

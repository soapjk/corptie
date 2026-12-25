import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { logError } from "../utils/errorDiagnostics.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

// Only the OS account that owns the Corptie service can enter this private
// directory. The SSH operation never handles the target's admin credential.
export async function ownerEndpoint({ enroll, incoming, revoke, maintainBackend }) {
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

export const enrollmentProgram = `import http.client, json, os, socket, stat, sys
data = json.load(sys.stdin)
client = http.client.HTTPConnection("127.0.0.1", 47321, timeout=8)
client.request("GET", "/client/v1/host-grants/owner-endpoint")
response = client.getresponse()
if response.status != 200: raise RuntimeError("unsupported")
path = json.loads(response.read(2048))["socketPath"]
directory = os.path.dirname(path)
owner = os.lstat(directory)
if os.path.dirname(directory) != "/tmp" or not os.path.basename(directory).startswith("corptie-enroll-") or os.path.basename(path) != "owner.sock" or not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid() or owner.st_mode & 0o077 or not stat.S_ISSOCK(os.lstat(path).st_mode): raise RuntimeError("owner mismatch")
conn = http.client.HTTPConnection("localhost", timeout=8)
conn.sock = socket.socket(socket.AF_UNIX)
conn.sock.settimeout(8)
conn.sock.connect(path)
conn.request("POST", "/grant", json.dumps(data), {"Content-Type":"application/json"})
response = conn.getresponse()
print(json.dumps({"status":response.status,"body":json.loads(response.read(4096))}))
`;

// Dispatch and forwarding use exactly the same method/path pairs.
export function sessionOwnerRoute(method, path) {
  if (method === "GET") return /^\/client\/v1\/sessions\/([^/]+)\/messages\/([^/]+)\/(withdrawn)$/.exec(path);
  if (method !== "POST") return null;
  return /^\/client\/v1\/sessions\/([^/]+)\/messages\/([^/]+)\/(withdraw)$/.exec(path)
    ?? /^\/client\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/changes\/(review|undo)$/.exec(path);
}

const reads = [
  /^\/client\/v1\/sessions\/[^/]+\/(detail\/receipts\/[A-Za-z0-9_-]{8,128}|execution-checklist|coordination-progress\/[^/]+|verification-budgets)$/,
  /^\/client\/v1\/(projects|worker-sessions|sessions|me|events|capabilities|search|settings\/project-directories|provider-settings\/task-creation)$/,
  /^\/client\/v2\/events$/,
  /^\/client\/v1\/(projects|chats)\/create$/,
  /^\/client\/v1\/projects\/[^/]+\/(avatar|discussion|management|worker-session-hierarchy|session-hierarchy|worker-sessions)$/,
  /^\/client\/v1\/worker-sessions\/[^/]+\/management$/,
  /^\/client\/v1\/worker-session-deletion-operations\/[^/]+$/,
  /^\/client\/v1\/sessions\/[^/]+\/(management|deletion|startup-recovery)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(messages|capabilities|composer|resources|audio|worker-sessions|session-startup|images|quick-messages|message-queue|conversation-commands|usage|detail|detail\/(events|capabilities)|preparation|coordination-history)$/,
  /^\/client\/v1\/commands\/[a-zA-Z0-9_-]{8,128}$/
];
const writes = [
  /^\/client\/v1\/sessions\/[^/]+\/(detail\/(read|actions|sync)|inspector\/commands|execution-checklist|fork)$/,
  /^\/client\/v1\/projects\/git\/(options|refresh|switch-preview|switch|port-preview|port)$/,
  /^\/client\/v1\/(projects\/(create|browse-directory)|chats\/create)$/,
  /^\/client\/v1\/projects\/[^/]+\/(discussion|worker-sessions|update)$/,
  /^\/client\/v1\/chats\/[^/]+\/(rename|delete)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(archive|delete|startup-recovery)$/,
  /^\/client\/v1\/worker-sessions\/[^/]+\/restart$/,
  /^\/client\/v1\/sessions\/[^/]+\/(messages|message-deliveries|message-queue|cancel-queued-message|stop|worker-sessions|read-receipt|image-uploads|approval|user-input|collaboration-confirmation|composer|update|conversation-commands|preparation|preparation\/[^/]+\/cancel|inspector\/read)$/
];

// A desktop acting on its own enrolled SSH workspace has project management
// rights. Forwarded device grants retain their narrower operation set.
const ownerReads = [
  /^\/client\/v1\/projects\/[^/]+\/local-state$/,
  /^\/client\/v1\/session-cleanups\/[A-Za-z0-9_-]+$/,
  /^\/client\/v1\/control\/(?:repositories|automations)(?:\/[^/]+)?$/,
  /^\/client\/v1\/worktrees\/(?:repositories\/[^/]+(?:\/(?:branches|integration-candidates|integration-jobs))?|jobs\/[^/]+)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(?:child-deliver(?:y|ies)|integration-acceptance|artifacts)$/
];
const ownerWrites = [
  /^\/client\/v1\/projects\/[^/]+\/(?:delete|repair-local-state)$/,
  /^\/client\/v1\/session-cleanups(?:\/preview)?$/,
  /^\/client\/v1\/worktrees\/jobs\/[^/]+\/actions\/retry$/,
  /^\/client\/v1\/control\/automations(?:\/[^/]+)?$/,
  /^\/client\/v1\/sessions\/[^/]+\/(?:verification-budgets\/[^/]+\/(?:extend|stop)|integration-acceptance-(?:intents|confirmations)|integration-snapshots|child-acceptance-(?:intents|confirmations)|child-deliver(?:y|ies))$/
];

export function workspacePath(method, raw, owner = false) {
  if (typeof raw !== "string" || raw.length > 16384 || /[\\#\x00-\x20]/.test(raw)) return false;
  const path = raw.split("?")[0];
  if (path.split("/").some(s => {
    try { const value = decodeURIComponent(s); return value === "." || value === ".." || /[\/\\%\x00-\x1f]/.test(value); }
    catch { return true; }
  })) return false;
  if (sessionOwnerRoute(method, path)) return raw === path;
  if (method === "DELETE" && /^\/client\/v1\/sessions\/[^/]+\/messages\/[^/]+$/.test(path)) return true;
  if (["GET", "PUT", "DELETE"].includes(method) && /^\/client\/v1\/sessions\/[^/]+\/image-uploads\/[a-zA-Z0-9_-]{8,128}$/.test(path)) return true;
  if (raw === "/client/v1/provider-settings/engines") return method === "GET" || method === "PUT";
  if (/^\/client\/v1\/provider-settings\/token-usage\/(?:1|7|30)$/.test(raw)) return method === "GET";
  if (raw === "/client/v1/provider-settings/quotas") return method === "GET";
  if (raw === "/client/v1/provider-settings/quotas/refresh" || raw === "/client/v1/provider-settings/engines/programs") return method === "POST";
  const routes = method === "GET" ? reads : method === "POST" ? writes : [];
  if (routes.some(pattern => pattern.test(path))) return true;
  if (!owner) return false;
  return (method === "GET" ? ownerReads : method === "POST" ? ownerWrites : []).some(pattern => pattern.test(path));
}

const pick = (headers, names) => Object.fromEntries(names.filter(n => headers[n] !== undefined).map(n => [n, headers[n]]));

export async function proxyWorkspace({ req, res, route, path, open, authorize, head, track, onDeviceIcon }) {
  const upgrade = head !== undefined;
  const headers = pick(req.headers, ["accept","content-type","range","if-range","if-none-match","last-event-id","x-corptie-request-id","x-corptie-detail-capabilities"]);
  if (upgrade) {
    if (req.headers["sec-websocket-protocol"] !== "corptie.session.v1" || req.headers.upgrade?.toLowerCase() !== "websocket") {
      throw deviceError("HOST_PROTOCOL_INVALID", 400);
    }
    Object.assign(headers, pick(req.headers, ["sec-websocket-key","sec-websocket-version","sec-websocket-protocol"]));
    headers.upgrade = "websocket"; headers.connection = "Upgrade";
  }
  Object.assign(headers, { "x-corptie-host-key": route.key, "x-corptie-target-host": route.hostId,
    "x-corptie-gateway": route.gatewayId, "x-corptie-device": route.deviceId });
  const socket = await open(route);
  if (res.destroyed) { socket.destroy(); return; }
  try { authorize(); } catch (error) { socket.destroy(); throw error; }
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => socket;
  const upstream = http.request({ host: "127.0.0.1", port: 47321, path, method: req.method, headers, agent });
  const deadline = setTimeout(() => upstream.destroy(new Error("Target response timed out")), 30000);
  deadline.unref();
  const close = () => {
    clearTimeout(deadline);
    upstream.destroy();
    socket.destroy();
    agent.destroy();
  };
  const revoke = () => { res.destroy(); close(); };
  // EOF before response headers can report ECONNRESET and then ABORT_ERR
  // when HTTP destroys the SSH duplex. Handle both, but reply only once.
  upstream.on("error", error => {
    clearTimeout(deadline);
    if (res.destroyed || res.writableEnded) return;
    if (upgrade) logError("session-sync.upstream", error.code ?? "HOST_CONNECTION_LOST", { stage: "upgrade" });
    if (upgrade || res.headersSent) res.destroy();
    else { res.writeHead(502, { "content-type": "application/json" }); res.end('{"code":"HOST_CONNECTION_LOST"}'); }
  });
  res.once("close", close);
  track(revoke, res);
  upstream.once("response", response => {
    clearTimeout(deadline);
    if (upgrade) {
      logError("session-sync.upstream", "HOST_UPGRADE_REJECTED", { status: response.statusCode, stage: "upgrade" });
      response.destroy();
      return revoke();
    }
    try { authorize(); } catch { response.destroy(); return revoke(); }
    onDeviceIcon?.(response.headers["x-corptie-device-icon"]);
    res.writeHead(response.statusCode, pick(response.headers, ["content-type","content-length","etag","content-range","accept-ranges","cache-control","x-corptie-image-variant","x-corptie-revision"]));
    res.flushHeaders(); response.on("error", revoke); response.pipe(res);
  });
  upstream.once("upgrade", (response, remote, remaining) => {
    clearTimeout(deadline);
    try { authorize(); } catch { remote.destroy(); return revoke(); }
    const handshake = pick(response.headers, ["upgrade","connection","sec-websocket-accept","sec-websocket-protocol"]);
    res.write("HTTP/1.1 101 Switching Protocols\r\n" + Object.entries(handshake).map(([k,v]) => k + ": " + v).join("\r\n") + "\r\n\r\n");
    if (remaining.length) res.write(remaining);
    if (head.length) remote.write(head);
    remote.on("error", revoke); res.on("error", close);
    remote.once("close", () => res.destroy());
    remote.pipe(res); res.pipe(remote);
  });
  if (upgrade) upstream.end(); else req.pipe(upstream);
}

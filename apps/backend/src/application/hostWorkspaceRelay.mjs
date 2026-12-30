import http from "node:http";
import { logError } from "../utils/errorDiagnostics.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { deviceIcon } from "./deviceIcon.mjs";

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
    ?? /^\/client\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/changes\/(review|undo|preview|undo-reviewed)$/.exec(path);
}

const reads = [
  /^\/client\/v1\/sessions\/[^/]+\/workspace-history$/,
  /^\/client\/v1\/resources(?:\/projects|\/artifact(?::|%3[aA])[A-Za-z0-9:_%-]+(?:\/read)?)?$/,
  /^\/client\/v1\/projects\/[^/]+\/local-state$/,
  /^\/client\/v1\/session-cleanups\/[A-Za-z0-9_-]+$/,
  /^\/client\/v1\/control\/(?:repositories|automations)(?:\/[^/]+)?$/,
  /^\/client\/v1\/worktrees\/(?:repositories(?:\/[^/]+(?:\/(?:branches|development-service|integration-candidates|integration-jobs))?)?|jobs\/[^/]+)$/,
  /^\/client\/v1\/worktrees\/repositories\/[^/]+\/worktrees\/[^/]+\/(?:local-state|github-push-status|diff)$/,
  /^\/client\/v1\/(?:worker-sessions|sessions)\/[^/]+\/(?:child-deliver(?:y|ies)|integration-acceptance|artifacts|execution-checklist|verification-budgets)$/,
  /^\/client\/v1\/(?:child-progress\/notices|child-deliveries\/[^/]+)$/,
  /^\/client\/v1\/control\/(?:agents|skills)$/,
  /^\/client\/v1\/settings\/(?:roles\/[^/]+|proxy|gateway|mcps|memory|memory-jobs)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(detail\/receipts\/[A-Za-z0-9_-]{8,128}|coordination-progress\/[^/]+|fork)$/,
  /^\/client\/v1\/(projects|worker-sessions|sessions|me|events|capabilities|search|settings\/project-directories|provider-settings\/task-creation)$/,
  /^\/client\/v2\/events$/,
  /^\/client\/v1\/(projects|chats)\/create$/,
  /^\/client\/v1\/projects\/[^/]+\/(avatar|discussion|management|worker-session-hierarchy|session-hierarchy|worker-sessions)$/,
  /^\/client\/v1\/worker-sessions\/[^/]+\/(?:management|deletion)$/,
  /^\/client\/v1\/worker-session-deletion-operations\/[^/]+$/,
  /^\/client\/v1\/sessions\/[^/]+\/(management|deletion|startup-recovery)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(messages|capabilities|composer|resources|audio|worker-sessions|session-startup|images|inspector|inspector\/events|quick-messages|message-queue|conversation-commands|usage|detail|detail\/(events|capabilities)|preparation|coordination-history)$/,
  /^\/client\/v1\/commands\/[a-zA-Z0-9_-]{8,128}$/
];
const writes = [
  /^\/client\/v1\/sessions\/[^/]+\/(detail\/(read|actions|sync)|inspector\/commands|fork)$/,
  /^\/client\/v1\/projects\/git\/(options|refresh|switch-preview|switch|port-preview|port)$/,
  /^\/client\/v1\/(projects\/(create|browse-directory)|chats\/create)$/,
  /^\/client\/v1\/projects\/[^/]+\/(discussion|worker-sessions|update)$/,
  /^\/client\/v1\/chats\/[^/]+\/(rename|delete)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(archive|delete|startup-recovery)$/,
  /^\/client\/v1\/worker-sessions\/[^/]+\/(?:restart|update|archive|delete)$/,
  /^\/client\/v1\/child-deliveries\/[^/]+\/(?:retry|withdraw)$/,
  /^\/client\/v1\/sessions\/[^/]+\/(messages|message-deliveries|message-queue|cancel-queued-message|stop|worker-sessions|read-receipt|image-uploads|approval|user-input|collaboration-confirmation|composer|update|conversation-commands|preparation|preparation\/[^/]+\/cancel|inspector\/read)$/,
  /^\/client\/v1\/settings\/(?:project-directories|roles(?:\/[^/]+(?:\/delete|\/mcps\/[^/]+)?)?|proxy|(?:gateway|mcps|memory)\/[^/]+)$/,
  /^\/client\/v1\/sessions\/[^/]+\/workspace-files$/,
  /^\/client\/v1\/(?:worker-sessions|sessions)\/[^/]+\/artifacts\/[^/]+\/publish$/,
  /^\/client\/v1\/resources(?:\/artifact(?::|%3[aA])[A-Za-z0-9:_%-]+\/commands)?$/,
  /^\/client\/v1\/projects\/[^/]+\/(?:delete|repair-local-state)$/,
  /^\/client\/v1\/session-cleanups(?:\/(?:preview|notices|protection))?$/,
  /^\/client\/v1\/worktrees\/repositories\/[^/]+\/(?:branches|integration-plans|integration-candidates|integration-jobs)$/,
  /^\/client\/v1\/worktrees\/repositories\/[^/]+\/worktrees\/[^/]+\/(?:local-state|delete)$/,
  /^\/client\/v1\/worktrees\/repositories\/[^/]+\/workspaces\/[^/]+\/actions\/(?:commit|commit-message|commit-prepare|merge|push|restart|synchronize|git-operation)$/,
  /^\/client\/v1\/worktrees\/repositories\/[^/]+\/development-service\/actions\/(?:initialize|update|profile|start|restart|stop)$/,
  /^\/client\/v1\/worktrees\/jobs\/[^/]+\/actions\/(?:retry|cancel|cancel-preview|resume|rollback|resolve-conflict|decide-collision|commit-policy-prepare|commit-policy-decisions|commit-policy-residue)$/,
  /^\/client\/v1\/control\/automations(?:\/[^/]+)?$/,
  /^\/client\/v1\/(?:worker-sessions|sessions)\/[^/]+\/(?:execution-checklist|verification-budgets\/[^/]+\/(?:extend|stop)|integration-acceptance-(?:intents|confirmations)|integration-snapshots|child-acceptance-(?:intents|confirmations)|child-deliver(?:y|ies))$/
];

export function workspacePath(method, raw) {
  if (typeof raw !== "string" || raw.length > 16384 || /[\\#\x00-\x20]/.test(raw)) return false;
  const path = raw.split("?")[0];
  if (path.split("/").some(s => {
    try { const value = decodeURIComponent(s); return value === "." || value === ".." || /[\/\\%\x00-\x1f]/.test(value); }
    catch { return true; }
  })) return false;
  if (sessionOwnerRoute(method, path)) return raw === path;
  if (method === "DELETE" && /^\/client\/v1\/sessions\/[^/]+\/messages\/[^/]+$/.test(path)) return true;
  if (["GET", "PUT", "DELETE"].includes(method) && /^\/client\/v1\/sessions\/[^/]+\/image-uploads\/[a-zA-Z0-9_-]{8,128}$/.test(path)) return true;
  if (raw === "/client/v1/settings/verification-budget") return method === "GET" || method === "POST";
  if (raw === "/client/v1/provider-settings/task-creation" || raw === "/client/v1/provider-settings/foundation-model"
      || raw === "/client/v1/provider-settings/engines") return method === "GET" || method === "PUT";
  if (/^\/client\/v1\/provider-settings\/token-usage\/(?:1|7|30)$/.test(raw)) return method === "GET";
  if (raw === "/client/v1/provider-settings/quotas") return method === "GET";
  if (raw === "/client/v1/provider-settings/quotas/refresh" || raw === "/client/v1/provider-settings/engines/programs") return method === "POST";
  const routes = method === "GET" ? reads : method === "POST" ? writes : [];
  return routes.some(pattern => pattern.test(path));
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
      try { authorize(); } catch { response.destroy(); return revoke(); }
      if (response.statusCode === 426) {
        // Preserve the sync negotiation result without forwarding arbitrary headers or content.
        res.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        response.destroy();
        return;
      }
      logError("session-sync.upstream", "HOST_UPGRADE_REJECTED", { status: response.statusCode, stage: "upgrade" });
      response.destroy();
      return revoke();
    }
    try { authorize(); } catch { response.destroy(); return revoke(); }
    const headers = pick(response.headers, ["content-type","content-length","etag","content-range","accept-ranges",
      "cache-control","x-corptie-image-variant","x-corptie-revision"]);
    const icon = response.statusCode >= 200 && response.statusCode < 300 && deviceIcon(response.headers["x-corptie-device-icon"]);
    if (icon) {
      onDeviceIcon?.(icon);
      // A reused grant may predate the first contact with this host. Pass the
      // confirmed icon to the local desktop when its inventory stream opens.
      if (route.deviceId === route.gatewayId && (path === "/client/v2/events" || path.startsWith("/client/v2/events?"))) {
        headers["x-corptie-device-icon"] = icon;
      }
    }
    res.writeHead(response.statusCode, headers);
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

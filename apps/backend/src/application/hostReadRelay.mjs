import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile, unlink, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { deviceError, recordHostIcon, validHostGrant } from "./clientDeviceAuthority.mjs";
import { deviceIcon, localDeviceIcon } from "./deviceIcon.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { ownerEndpoint } from "../runtime/system/host.mjs";
import { enrollmentProgram, proxyWorkspace } from "./hostWorkspaceRelay.mjs";
import { hostname } from "node:os";
import { browseProjectDirectory } from "./clientProjectDirectories.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const isKey = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const isID = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const live = (state, id) => (id && id === state.serverId) || state.devices.some(d => d.id === id && !d.revoked);
const inviteDir = directory => join(directory, "host-read-invites");

export async function invalidateHostReadInvites(directory) {
  const dir = inviteDir(directory);
  const names = await readdir(dir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    if (/^[0-9]{13}-[a-f0-9]{64}$/.test(name)) {
      await unlink(join(dir, name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
}

export async function issueHostReadInvite(directory, now = Date.now()) {
  const dir = inviteDir(directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await readdir(dir)) {
    if (/^[0-9]+-[a-f0-9]{64}$/.test(name) && Number(name.split("-")[0]) <= now) {
      await unlink(join(dir, name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
  const token = secret();
  const expires = now + 300000;
  await writeFile(join(dir, expires + "-" + digest(token)), "", { flag: "wx", mode: 0o600 });
  return { code: expires + "." + token, expires };
}

// Release only the individual grant on the original target.
// The destination and methods are constants, independent of the caller.
const remoteRelease = `import http.client, json, sys
request = json.load(sys.stdin)
request.pop("action")
path = "/client/v1/host-grants/release"
client = http.client.HTTPConnection("127.0.0.1", 47321, timeout=8)
client.request("POST", path, json.dumps(request), {"Content-Type": "application/json"})
response = client.getresponse()
print(json.dumps({"status": response.status, "body": json.loads(response.read(800000))}))
`;

export class HostReadRelay {
  constructor(authority, ssh, readAPI, store) {
    this.authority = authority;
    this.ssh = ssh;
    this.readAPI = readAPI;
    this.store = store;
    this.tail = Promise.resolve();
    this.enrollment = null;
    this.active = new Map();
    this.connected = new Map();
    this.opening = 0;
    this.iconWrite = null;
    this.releaseTimer = null;
    this.closed = false;
    this.authority.onHostShareRemoved = share => {
      this.drop(share.hostId, share.deviceId);
      if (share.deviceId === this.authority.state.serverId) this.connected.get(share.hostId)?.response.end();
    };
    this.authority.onHostReleasePending = () => this.scheduleRelease();
    this.scheduleRelease();
  }

  scheduleRelease() {
    if (this.closed || this.releaseTimer || !this.ssh) return;
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      const task = this.tail.then(() => this.retryReleases());
      this.tail = task.catch(() => {});
      this.tail.then(() => {
        if (this.authority.state?.pendingHostReleases?.length) this.scheduleRelease();
      });
    }, 60000);
    this.releaseTimer.unref();
  }

  async release(route) {
    if (validHostGrant(route)) {
      try { await this.contact(route, "release", this.credentials(route)); }
      catch (error) {
        // The target explicitly confirms that this scoped credential is no longer valid.
        if (error.code !== "HOST_ACCESS_DENIED" || error.status !== 403) return false;
      }
    }
    await this.authority.change(state => {
      state.pendingHostReleases = (state.pendingHostReleases ?? []).filter(s => s.key !== route.key);
    });
    return true;
  }

  async close() {
    this.closed = true;
    for (const { response } of this.connected.values()) response.end();
    this.connected.clear();
    for (const set of this.active.values()) for (const close of set) close();
    if (this.enrollment) await (await this.enrollment).close();
    clearTimeout(this.releaseTimer);
    this.authority.onHostReleasePending = null;
    this.authority.onHostShareRemoved = null;
    await this.tail;
    await this.iconWrite;
  }

  async retryReleases() {
    for (const route of this.authority.state?.pendingHostReleases ?? []) {
      if (this.closed) return;
      await this.release(route);
    }
  }

  async ownerInfo() {
    if (this.closed) throw deviceError("HOST_UNAVAILABLE", 503);
    this.enrollment ??= ownerEndpoint({ enroll: input => this.enroll(input), maintainBackend: this.maintainBackend,
      incoming: () => this.incoming(), revoke: input => this.revokeIncoming(input) }).catch(error => {
      this.enrollment = null;
      throw error;
    });
    return { socketPath: (await this.enrollment).socketPath };
  }

  async enroll({ gatewayId, deviceId, key, scope, expectedHostId, deviceName, gatewayName }) {
    const hostId = this.authority.state.serverId;
    if (!isID(gatewayId) || gatewayId === hostId || !isID(deviceId) || !isKey(key)
        || scope !== "workspace" || (expectedHostId && expectedHostId !== hostId)) {
      throw deviceError("HOST_GRANT_INVALID", 409);
    }
    const principalId = await this.authority.change(state => {
      const grants = state.hostReadGrants ??= [];
      let grant = grants.find(g => g.gatewayId === gatewayId && g.deviceId === deviceId && g.scope === scope);
      if (!grant) { grant = { gatewayId, deviceId, scope, principalId: randomUUID() }; grants.push(grant); }
      for (const g of grants) if (g !== grant && g.gatewayId === gatewayId && g.deviceId === deviceId) delete g.keyHash;
      Object.assign(grant, { keyHash: digest(key), revision: (grant.revision ?? 0) + 1,
        deviceName: String(deviceName ?? "").slice(0,80), gatewayName: String(gatewayName ?? "").slice(0,80) });
      return grant.principalId;
    });
    this.drop(gatewayId, deviceId);
    return { hostId, principalId, scope, deviceIcon: await localDeviceIcon };
  }

  delegatedGrant(headers) {
    const { state } = this.authority;
    const key = headers["x-corptie-host-key"];
    if (!isKey(key) || state.serverId !== headers["x-corptie-target-host"]) throw deviceError("HOST_ACCESS_DENIED", 403);
    const hash = digest(key);
    const grant = state.hostReadGrants?.find(g => g.gatewayId === headers["x-corptie-gateway"]
      && g.deviceId === headers["x-corptie-device"] && g.keyHash === hash);
    if (grant?.scope !== "workspace" || !grant.principalId) throw deviceError("HOST_ACCESS_DENIED", 403);
    return grant;
  }

  // A saved SSH credential can outlive a desktop connection. Bind visibility to
  // the local client's live request, including app exit and backend restarts.
  connectedHost(input, response) {
    const { hostId, principalId } = input ?? {};
    const desktop = this.workspaceRoute(hostId, this.authority.state.serverId);
    if (!desktop || desktop.principalId !== principalId || Object.keys(input).length !== 2)
      throw deviceError("HOST_ACCESS_DENIED", 403);
    if (response.destroyed) return;
    const prior = this.connected.get(hostId);
    this.connected.set(hostId, { response, key: desktop.key });
    prior?.response.end();
    const heartbeat = setInterval(() => response.write("\n"), 25000);
    heartbeat.unref();
    response.once("close", () => {
      clearInterval(heartbeat);
      if (this.connected.get(hostId)?.response !== response) return;
      this.connected.delete(hostId);
      for (const share of this.authority.state.hostShares ?? []) {
        if (share.hostId === hostId && share.deviceId !== this.authority.state.serverId)
          this.drop(hostId, share.deviceId);
      }
    });
    response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    response.write("\n");
  }

  desktopRoute(state, hostId, deviceId) {
    const link = this.connected.get(hostId);
    if (!link || link.response.destroyed || !state.devices.some(d => d.id === deviceId && !d.revoked && d.remoteAccess)) return;
    return state.hostShares?.find(s => s.hostId === hostId && s.deviceId === state.serverId
      && s.key === link.key && s.scope === "workspace" && s.principalId);
  }

  workspaceRoute(hostId, deviceId) {
    const state = this.authority.state;
    const route = state.hostShares?.find(s => s.hostId === hostId && s.deviceId === deviceId
      && s.scope === "workspace" && s.principalId);
    if (!route || deviceId === state.serverId) return route;
    const desktop = this.desktopRoute(state, hostId, deviceId);
    if (desktop && desktop.connectionId === route.connectionId && desktop.hostIdentity === route.hostIdentity) return route;
  }

  async directory(deviceId) {
    if (deviceId !== this.authority.state.serverId) {
      for (const hostId of [...this.connected.keys()]) {
        const desktop = this.desktopRoute(this.authority.state, hostId, deviceId);
        if (!desktop || this.workspaceRoute(hostId, deviceId)) continue;
        // Never expose the Mac's principal or SSH credentials to a mobile client.
        // An unavailable target must not hide the other connected hosts.
        try { await this.open({ deviceId, connectionId: desktop.connectionId, hostId }); }
        catch (error) {
          if (!error.code) throw error;
          if (this.closed) return [];
        }
      }
    }
    return this.list(deviceId);
  }

  drop(hostId, deviceId) {
    const key = JSON.stringify([hostId, deviceId]);
    for (const close of this.active.get(key) ?? []) close();
  }

  track(id, deviceId, close, emitter) {
    const key = JSON.stringify([id, deviceId]);
    let set = this.active.get(key);
    if (!set) this.active.set(key, set = new Set());
    set.add(close);
    emitter.once("close", () => {
      set.delete(close);
      if (!set.size) this.active.delete(key);
    });
  }

  async proxy(req, res, hostId, path, authenticate, head) {
    const deviceId = authenticate().deviceId;
    const route = this.workspaceRoute(hostId, deviceId);
    const expectedPrincipal = req.headers["x-corptie-host-principal"];
    if (!route || !this.ssh || (expectedPrincipal !== undefined && expectedPrincipal !== route.principalId))
      throw deviceError("HOST_ACCESS_DENIED", 403);
    const authorize = () => {
      if (authenticate().deviceId !== deviceId || this.workspaceRoute(hostId, deviceId)?.key !== route.key)
        throw deviceError("HOST_ACCESS_DENIED", 403);
    };
    if (this.opening + (this.active.get(JSON.stringify([hostId, deviceId]))?.size ?? 0) >= 32) throw deviceError("HOST_BUSY", 429);
    this.opening++;
    try {
      await proxyWorkspace({ req, res, path, route, head, authorize,
        onDeviceIcon: icon => {
          if (route.deviceIcon === icon || this.closed) return;
          // Authority writes are serialized. Never hold the response stream on disk I/O.
          this.iconWrite = this.authority.rememberHostIcon(route, icon)
            .catch(error => logError("host-relay.device-icon", error));
        },
        track: (close, emitter) => this.track(hostId, deviceId, close, emitter),
        open: r => this.ssh().transport.openBackendChannel(r) });
    } finally { this.opening--; }
  }

  list(deviceId) {
    const state = this.authority.state;
    // The local inventory only needs desktop routes for host icons and direction.
    const owner = deviceId ?? state.serverId;
    return (state.hostShares ?? []).filter(s => s.deviceId === owner && s.scope === "workspace" && s.principalId
      && (owner === state.serverId || this.workspaceRoute(s.hostId, owner) === s))
      .map(({ hostId, name, deviceId, scope, principalId, connectionId, hostIdentity, deviceIcon }) =>
        ({ hostId, name, deviceId, scope, principalId, connectionId, hostIdentity, deviceIcon }));
  }

  incoming() {
    return (this.authority.state.hostReadGrants ?? []).filter(g => g.keyHash && validHostGrant(g))
      .map(({ gatewayId, deviceId, expires, deviceName, gatewayName, scope }) => ({ gatewayId, deviceId, deviceName, gatewayName, scope,
        ...(scope === "workspace" ? {} : { expires }) }));
  }

  async revokeIncoming({ gatewayId, deviceId }) {
    await this.authority.change(state => {
      for (const g of state.hostReadGrants ?? []) {
        if (g.gatewayId === gatewayId && g.deviceId === deviceId) delete g.keyHash;
      }
    });
    this.drop(gatewayId, deviceId);
    return { revoked: true };
  }

  async contact(route, action, fields) {
    const result = await this.ssh().transport.execute({ connectionRef: route.connectionId,
      hostAction: action,
      expectedHostIdentity: route.hostIdentity, cwd: "/", argv: ["sh", "-c", 'if command -v python3 >/dev/null; then exec python3 -I -c "$1"; else exec /opt/conda/bin/python3 -I -c "$1"; fi', "corptie-relay", action === "enroll" ? enrollmentProgram : remoteRelease],
      stdin: JSON.stringify({ action, ...fields }) });
    if (result.state !== "completed" || result.exitCode !== 0) throw deviceError("HOST_UNREACHABLE", 503);
    let packet;
    try { packet = JSON.parse(result.stdout); } catch { throw deviceError("HOST_RESPONSE_INVALID", 502); }
    if (packet?.status === 200 && packet.body) return packet.body;
    throw deviceError(/^[A-Z_]{1,80}$/.test(packet?.body?.code ?? "") ? packet.body.code : "HOST_READ_FAILED",
      Number.isInteger(packet?.status) && packet.status >= 400 && packet.status < 600 ? packet.status : 502);
  }

  open(input) {
    const task = this.tail.then(() => this.share(input));
    this.tail = task.catch(() => {});
    return task;
  }

  async share({ deviceId, connectionId, hostId: target }) {
    const scope = "workspace";
    const gatewayId = this.authority.state.serverId;
    const saved = await this.ssh?.().repository.connection(connectionId);
    if (!saved) throw deviceError("SSH_CONNECTION_NOT_FOUND", 404);
    const authorize = state => {
      if (this.closed || !live(state, deviceId)) throw deviceError("HOST_SHARE_UNAVAILABLE", 409);
      if (deviceId === gatewayId) return;
      const desktop = this.desktopRoute(state, target, deviceId);
      if (!desktop || desktop.connectionId !== connectionId || desktop.hostIdentity !== saved.hostIdentity)
        throw deviceError("HOST_ACCESS_DENIED", 403);
    };
    const state = this.authority.state;
    authorize(state);
    const previous = state.hostShares?.find(s => s.connectionId === connectionId && s.deviceId === deviceId);
    if (previous?.scope === scope && previous.principalId && (!target || target === previous.hostId)
        && previous.hostIdentity === saved.hostIdentity) {
      return { hostId: previous.hostId };
    }
    const key = secret();
    const expected = target ?? previous?.hostId;
    const grant = await this.contact(saved, "enroll", { scope, deviceId, gatewayId, key,
      expectedHostId: expected,
      deviceName: deviceId === gatewayId ? hostname() : state.devices.find(d => d.id === deviceId).name, gatewayName: hostname() });
    const { hostId, principalId } = grant;
    if (grant.scope !== scope || !isID(principalId)) throw deviceError("HOST_GRANT_INVALID", 409);
    if (!isID(hostId) || hostId === gatewayId || (expected && expected !== hostId)) throw deviceError("HOST_IDENTITY_INVALID", 409);
    const route = { deviceId, gatewayId, hostId, key, scope, principalId, name: saved.label, connectionId, hostIdentity: saved.hostIdentity };
    try {
      await this.authority.change(next => {
        authorize(next);
        const entries = next.hostShares ??= [];
        const existing = entries.find(s => s.hostId === hostId && s.deviceId === deviceId);
        if (existing) {
          if (existing.hostIdentity !== route.hostIdentity) delete existing.deviceIcon;
          Object.assign(existing, route);
        } else entries.push(route);
        recordHostIcon(entries, route, deviceIcon(grant.deviceIcon));
      });
    } catch (error) {
      await this.release(route);
      throw error;
    }
    this.drop(hostId, deviceId);
    return { hostId };
  }

  async redeem({ code, gatewayId, deviceId, key }) {
    const match = typeof code === "string" && /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(code);
    const hostId = this.authority.state.serverId;
    if (!match || !isKey(key) || !isID(gatewayId) || !isID(deviceId) || gatewayId === hostId
        || Number(match[1]) <= Date.now()) throw deviceError("HOST_INVITE_INVALID", 403);
    const inviteHash = digest(match[2]);
    const path = join(inviteDir(this.authority.directory), match[1] + "-" + inviteHash);
    const keyHash = digest(key);
    const matches = g => g.inviteHash === inviteHash && g.gatewayId === gatewayId && g.deviceId === deviceId && g.keyHash === keyHash;
    const prior = this.authority.state.hostReadGrants?.find(matches);
    if (prior) return { hostId, expires: prior.expires, deviceIcon: await localDeviceIcon };
    try { await readFile(path); } catch { throw deviceError("HOST_INVITE_INVALID", 403); }
    const expires = await this.authority.change(state => {
      const grants = state.hostReadGrants ??= [];
      const used = grants.find(g => g.inviteHash === inviteHash);
      if (used && !matches(used)) throw deviceError("HOST_INVITE_USED", 403);
      if (!used) {
        if (Number(match[1]) <= Date.now()) throw deviceError("HOST_INVITE_INVALID", 403);
        // Consume once inside the serialized commit. Keep earlier records until
        // their invite expires so concurrent redemptions cannot revive them.
        for (const g of grants) if (g.gatewayId === gatewayId && g.deviceId === deviceId) delete g.keyHash;
        grants.push({ inviteHash, gatewayId, deviceId, keyHash, inviteExpiry: Number(match[1]),
          expires: Date.now() + 30 * 86400000 });
        state.hostReadGrants = grants.filter(g => validHostGrant(g) && (g.keyHash || g.inviteExpiry > Date.now()));
      }
      return grants.find(matches).expires;
    });
    this.drop(gatewayId, deviceId);
    await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    return { hostId, expires, deviceIcon: await localDeviceIcon };
  }

  credentials({ hostId, gatewayId, deviceId, key }) { return { hostId, gatewayId, deviceId, key }; }

  async target(action, request) {
    const find = state => {
      if (!isKey(request.key) || request.hostId !== state.serverId) throw deviceError("HOST_ACCESS_DENIED", 403);
      const hash = digest(request.key);
      const g = state.hostReadGrants?.find(g => g.gatewayId === request.gatewayId && g.deviceId === request.deviceId && g.keyHash === hash);
      if (!g || !validHostGrant(g)) throw deviceError("HOST_ACCESS_DENIED", 403);
      return g;
    };
    find(this.authority.state);
    if (action === "release") {
      await this.authority.change(state => { delete find(state).keyHash; });
      this.drop(request.gatewayId, request.deviceId);
      return { released: true };
    }
    let result;
    if (request.operation === "projects" && this.readAPI && typeof request.value === "string") {
      result = await this.readAPI.list("projects", new URLSearchParams(request.value));
    } else if (request.operation === "directory" && this.store && (typeof request.value === "string" || request.value === null)) {
      result = await browseProjectDirectory(request.value, this.store);
    } else throw deviceError("HOST_OPERATION_UNAVAILABLE", 403);
    find(this.authority.state);
    return { ...result, deviceIcon: await localDeviceIcon };
  }
}

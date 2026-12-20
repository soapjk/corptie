import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile, unlink, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { deviceIcon, localDeviceIcon } from "./deviceIcon.mjs";
import { ownerEndpoint, enrollmentProgram, proxyWorkspace } from "./hostWorkspaceRelay.mjs";
import { hostname } from "node:os";
import { browseProjectDirectory } from "./clientProjectDirectories.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const isKey = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const isID = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const live = (state, id) => (id && id === state.serverId) || state.devices.some(d => d.id === id && !d.revoked);
const inviteDir = directory => join(directory, "host-read-invites");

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

// The remote program receives only the scoped invite or the read credential.
// The destination and methods are constants, independent of the caller.
const remoteRead = `import http.client, json, sys
request = json.load(sys.stdin)
path = {"redeem": "/client/v1/host-grants/redeem", "read": "/client/v1/host-grants/read", "release": "/client/v1/host-grants/release"}[request.pop("action")]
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
    this.opening = 0;
    this.releaseTimer = null;
    this.closed = false;
    this.hostIcons = new Map();
    this.authority.onHostShareRemoved = share => {
      this.drop(share.hostId, share.deviceId);
      if (!this.authority.state.hostShares?.some(s => s.hostId === share.hostId)) this.hostIcons.delete(share.hostId);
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
    if (route.expires > Date.now()) {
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
    for (const set of this.active.values()) for (const close of set) close();
    if (this.enrollment) await (await this.enrollment).close();
    clearTimeout(this.releaseTimer);
    this.authority.onHostReleasePending = null;
    this.authority.onHostShareRemoved = null;
    await this.tail;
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
    const expires = Date.now() + 30 * 86400000;
    const principalId = await this.authority.change(state => {
      const grants = state.hostReadGrants ??= [];
      let grant = grants.find(g => g.gatewayId === gatewayId && g.deviceId === deviceId && g.scope === scope);
      if (!grant) { grant = { gatewayId, deviceId, scope, principalId: randomUUID() }; grants.push(grant); }
      for (const g of grants) if (g !== grant && g.gatewayId === gatewayId && g.deviceId === deviceId) delete g.keyHash;
      Object.assign(grant, { keyHash: digest(key), expires, revision: (grant.revision ?? 0) + 1,
        deviceName: String(deviceName ?? "").slice(0,80), gatewayName: String(gatewayName ?? "").slice(0,80) });
      return grant.principalId;
    });
    this.drop(gatewayId, deviceId);
    return { hostId, expires, principalId, scope, deviceIcon: await localDeviceIcon };
  }

  delegatedGrant(headers) {
    const { state } = this.authority;
    const key = headers["x-corptie-host-key"];
    if (!isKey(key) || state.serverId !== headers["x-corptie-target-host"]) throw deviceError("HOST_ACCESS_DENIED", 403);
    const hash = digest(key);
    const grant = state.hostReadGrants?.find(g => g.gatewayId === headers["x-corptie-gateway"]
      && g.deviceId === headers["x-corptie-device"] && g.keyHash === hash);
    if (grant?.scope !== "workspace" || !grant.principalId || grant.expires <= Date.now()) throw deviceError("HOST_ACCESS_DENIED", 403);
    return grant;
  }

  workspaceRoute(hostId, deviceId) {
    return this.authority.state.hostShares?.find(s => s.hostId === hostId && s.deviceId === deviceId
      && s.scope === "workspace" && s.expires > Date.now() && live(this.authority.state, deviceId));
  }

  drop(hostId, deviceId) {
    const key = JSON.stringify([hostId, deviceId]);
    for (const close of this.active.get(key) ?? []) close();
  }

  track(id, deviceId, expires, close, emitter) {
    const key = JSON.stringify([id, deviceId]);
    let set = this.active.get(key);
    if (!set) this.active.set(key, set = new Set());
    set.add(close);
    let timer;
    const check = () => {
      if (expires <= Date.now()) return close();
      timer = setTimeout(check, Math.min(2147483647, expires - Date.now())); timer.unref();
    };
    emitter.once("close", () => {
      clearTimeout(timer); set.delete(close);
      if (!set.size) this.active.delete(key);
    });
    check();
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
        onDeviceIcon: icon => this.rememberIcon(hostId, icon),
        track: (close, emitter) => this.track(hostId, deviceId, route.expires, close, emitter),
        open: r => this.ssh().transport.openBackendChannel(r) });
    } finally { this.opening--; }
  }

  rememberIcon(hostId, value) {
    if (value && this.hostIcons.get(hostId) !== value && deviceIcon(value)) this.hostIcons.set(hostId, value);
  }

  list(deviceId) {
    const state = this.authority.state;
    return (state.hostShares ?? []).filter(s => (!deviceId || s.deviceId === deviceId) && live(state, s.deviceId) && s.expires > Date.now())
      .map(({ hostId, name, deviceId, scope, principalId, connectionId }) =>
        ({ hostId, name, deviceId, scope, principalId, connectionId, deviceIcon: this.hostIcons.get(hostId) }));
  }

  incoming() {
    return (this.authority.state.hostReadGrants ?? []).filter(g => g.keyHash && g.expires > Date.now())
      .map(({ gatewayId, deviceId, expires, deviceName, gatewayName, scope }) => ({ gatewayId, deviceId, expires, deviceName, gatewayName, scope }));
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
      expectedHostIdentity: route.hostIdentity, cwd: "/", argv: ["sh", "-c", 'if command -v python3 >/dev/null; then exec python3 -I -c "$1"; else exec /opt/conda/bin/python3 -I -c "$1"; fi', "corptie-relay", action === "enroll" ? enrollmentProgram : remoteRead],
      stdin: JSON.stringify({ action, ...fields }) });
    if (result.state !== "completed" || result.exitCode !== 0) throw deviceError("HOST_UNREACHABLE", 503);
    let packet;
    try { packet = JSON.parse(result.stdout); } catch { throw deviceError("HOST_RESPONSE_INVALID", 502); }
    if (packet?.status === 200 && packet.body) return packet.body;
    throw deviceError(/^[A-Z_]{1,80}$/.test(packet?.body?.code ?? "") ? packet.body.code : "HOST_READ_FAILED",
      Number.isInteger(packet?.status) && packet.status >= 400 && packet.status < 600 ? packet.status : 502);
  }

  configure(action, input) {
    const task = this.tail.then(() => action === "share-host" ? this.share(input) : this.unshare(input));
    this.tail = task.catch(() => {});
    return task;
  }

  async share({ deviceId, connectionId, code, scope }) {
    const state = this.authority.state;
    if (!live(state, deviceId) || !this.ssh) throw deviceError("HOST_SHARE_UNAVAILABLE", 409);
    if (scope != null && scope !== "workspace") throw deviceError("HOST_GRANT_INVALID", 400);
    if (!scope && !/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(code ?? "")) throw deviceError("HOST_INVITE_INVALID", 400);
    const saved = await this.ssh().repository.connection(connectionId);
    if (!saved) throw deviceError("SSH_CONNECTION_NOT_FOUND", 404);
    const gatewayId = state.serverId;
    // Stable for this redemption so a lost reply can be retried with the same code.
    const key = scope ? secret() : createHash("sha256").update(JSON.stringify(["host-read-v1", code, gatewayId, deviceId])).digest("base64url");
    if (state.pendingHostReleases?.some(s => s.key === key)) throw deviceError("HOST_INVITE_USED", 403);
    const previous = state.hostShares?.find(s => s.connectionId === connectionId && s.deviceId === deviceId);
    if (deviceId === gatewayId && scope === "workspace" && previous?.scope === scope
        && previous.hostIdentity === saved.hostIdentity && previous.expires > Date.now() + 60000) {
      return { hostId: previous.hostId };
    }
    const grant = scope ? await this.contact(saved, "enroll", { scope, deviceId, gatewayId, key,
      expectedHostId: previous?.hostId, deviceName: deviceId === gatewayId ? hostname() : state.devices.find(d => d.id === deviceId).name, gatewayName: hostname() })
      : await this.contact(saved, "redeem", { code, gatewayId, deviceId, key });
    const { hostId, expires, principalId } = grant;
    if (scope && (grant.scope !== scope || !isID(principalId))) throw deviceError("HOST_GRANT_INVALID", 409);
    if (!isID(hostId) || hostId === gatewayId || !Number.isSafeInteger(expires) || expires <= Date.now()) throw deviceError("HOST_IDENTITY_INVALID", 409);
    await this.authority.change(next => {
      if (!live(next, deviceId)) throw deviceError("DEVICE_REVOKED", 403);
      const entries = next.hostShares ??= [];
      const existing = entries.find(s => s.hostId === hostId && s.deviceId === deviceId);
      const route = { deviceId, gatewayId, hostId, key, expires, scope, principalId, name: saved.label, connectionId, hostIdentity: saved.hostIdentity };
      if (existing) Object.assign(existing, route);
      else entries.push(route);
    });
    this.rememberIcon(hostId, grant.deviceIcon);
    this.drop(hostId, deviceId);
    return { hostId };
  }

  async unshare({ deviceId, hostId }) {
    const route = this.authority.state.hostShares?.find(s => s.deviceId === deviceId && s.hostId === hostId);
    if (!route && !this.authority.state.pendingHostReleases?.some(s => s.deviceId === deviceId && s.hostId === hostId)) {
      return { shared: false, targetConfirmed: true };
    }
    await this.authority.change(next => {
      next.hostShares = (next.hostShares ?? []).filter(s => s.deviceId !== deviceId || s.hostId !== hostId);
    });
    this.drop(hostId, deviceId);
    const pending = route ?? this.authority.state.pendingHostReleases?.find(s => s.deviceId === deviceId && s.hostId === hostId);
    return { shared: false, targetConfirmed: pending ? await this.release(pending) : true };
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
        state.hostReadGrants = grants.filter(g => g.expires > Date.now() && (g.keyHash || g.inviteExpiry > Date.now()));
      }
      return grants.find(matches).expires;
    });
    this.drop(gatewayId, deviceId);
    await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    return { hostId, expires, deviceIcon: await localDeviceIcon };
  }

  credentials({ hostId, gatewayId, deviceId, key }) { return { hostId, gatewayId, deviceId, key }; }

  async forward(identity, hostId, operation, value, authenticate) {
    const find = () => this.authority.state.hostShares?.find(s => s.hostId === hostId && s.deviceId === identity.deviceId);
    const route = find();
    if (!route || !this.ssh || !live(this.authority.state, identity.deviceId)) throw deviceError("HOST_ACCESS_DENIED", 403);
    const result = await this.contact(route, "read", { ...this.credentials(route), operation, value });
    if (authenticate().deviceId !== identity.deviceId || find()?.key !== route.key) throw deviceError("HOST_ACCESS_DENIED", 403);
    this.rememberIcon(hostId, result.deviceIcon);
    delete result.deviceIcon;
    return result;
  }

  async target(action, request) {
    const find = state => {
      if (!isKey(request.key) || request.hostId !== state.serverId) throw deviceError("HOST_ACCESS_DENIED", 403);
      const hash = digest(request.key);
      const g = state.hostReadGrants?.find(g => g.gatewayId === request.gatewayId && g.deviceId === request.deviceId && g.keyHash === hash);
      if (!g || g.expires <= Date.now()) throw deviceError("HOST_ACCESS_DENIED", 403);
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

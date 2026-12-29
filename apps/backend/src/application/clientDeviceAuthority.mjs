import { createHash, createPublicKey, verify, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile, rename, chmod, lstat } from "node:fs/promises";
import { join } from "node:path";
import { deviceIcon } from "./deviceIcon.mjs";

const token = () => randomBytes(32).toString("base64url");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const validToken = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const validCloudId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const mobileIcon = value => value === "iphone" || value === "ipad" ? value : undefined;
const deviceStoreVersion = 3;
const unchanged = Symbol("unchanged");
export const deviceError = (code, status = 401) => Object.assign(new Error(code), { code, status });

// Only a verified key can join routes. A direct report updates the entire
// group in the same transaction, so changing routes cannot resurrect stale art.
function recordIcon(peers, report) {
  const icon = report ?? peers.find(d => d.authSource !== "cloud_account" && d.deviceIcon)?.deviceIcon
    ?? peers.find(d => d.deviceIcon)?.deviceIcon;
  if (icon) for (const peer of peers) peer.deviceIcon = icon;
}

// The desktop and its delegated routes can share artwork, never credentials.
export function recordHostIcon(shares, route, icon) {
  const peers = shares.filter(s => s.hostId === route.hostId && s.hostIdentity === route.hostIdentity);
  recordIcon(peers, icon);
}

// Apply the previous deadline once when loading stored authorizations.
// Never reactivate a key that had already expired before the upgrade.
export function restoreWorkspaceGrants(state, now = Date.now) {
  for (const grant of state.hostReadGrants ?? []) {
    if (grant.scope !== "workspace" || !Object.hasOwn(grant, "expires")) continue;
    if (grant.expires !== null && !(grant.expires > now())) delete grant.keyHash;
    delete grant.expires;
  }
}

export function validHostGrant(grant, now = Date.now) {
  return grant.scope === "workspace" || grant.expires > now();
}

function verifyDeviceKey(proof, purpose, serverId, challenge) {
  if (!proof || typeof proof.key !== "string" || typeof proof.signature !== "string"
      || !/^[A-Za-z0-9+/]{43}=$/.test(proof.key) || !/^[A-Za-z0-9+/]{86}==$/.test(proof.signature)) {
    throw deviceError("INVALID_DEVICE_PROOF", 400);
  }
  const raw = Buffer.from(proof.key, "base64");
  const publicKey = createPublicKey({ format: "der", type: "spki",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]) });
  const message = Buffer.from(["corptie-device-v1", purpose, serverId, challenge].join("\n"));
  if (!verify(null, message, publicKey, Buffer.from(proof.signature, "base64"))) throw deviceError("INVALID_DEVICE_PROOF", 403);
  return createHash("sha256").update(raw).digest("hex");
}

/** Canonical user actor for an authenticated paired device; never a Session identity. */
export function pairedDeviceActor(identity) {
  return { type: "user", id: `user:paired-device:${identity.deviceId}` };
}

/** Device credentials authorize client access, never impersonate a Session or Agent. */
export class ClientDeviceAuthority {
  constructor(directory, { now = Date.now, rotationGraceMs = 30_000 } = {}) {
    this.directory = directory;
    this.now = now;
    this.rotationGraceMs = rotationGraceMs;
    this.pending = new Map();
    this.tail = Promise.resolve();
    this.listeners = new Set();
  }

  async initialize({ existingGrantsOnly = false } = {}) {
    if (!existingGrantsOnly) await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw deviceError("INVALID_AUTH_DIRECTORY", 500);
    if (!existingGrantsOnly) await chmod(this.directory, 0o700);
    const file = join(this.directory, "devices.json");
    try {
      if (!(await lstat(file)).isFile()) throw deviceError("INVALID_AUTH_STORE", 500);
      this.state = JSON.parse(await readFile(file, "utf8"));
      if (![1, 2, deviceStoreVersion].includes(this.state.version) || typeof this.state.serverId !== "string" || !Array.isArray(this.state.devices)) {
        throw deviceError("INVALID_AUTH_STORE", 500);
      }
      if (existingGrantsOnly && this.state.version !== deviceStoreVersion) throw deviceError("HOST_UPGRADE_REQUIRED", 409);
      restoreWorkspaceGrants(this.state, this.now);
      if (existingGrantsOnly) return;
      // Older timed routes can have a stale key after a rejected enrollment.
      // Keep their SSH identity pinned, but obtain fresh credentials on open.
      for (const share of this.state.hostShares ?? []) {
        if (share.scope === "workspace" && Number.isFinite(share.expires)) delete share.principalId;
        if (share.scope === "workspace") delete share.expires;
      }
      if (this.state.version === 1) {
        // An old grant for one target never implies access to all workspaces.
        // change() queues removed keys for release on the original host.
        await this.change(state => {
          state.version = deviceStoreVersion;
          for (const device of state.devices) {
            delete device.permissions;
            delete device.remoteAccess;
          }
          state.hostReadGrants = (state.hostReadGrants ?? []).filter(g => g.scope === "workspace");
          state.hostShares = (state.hostShares ?? []).filter(s =>
            s.deviceId === state.serverId && s.scope === "workspace");
        });
      } else if (this.state.version === 2) {
        // v2 kept icons only in memory. Preserve every identity and grant;
        // authenticated connections or the account directory fill missing icons.
        this.state.version = deviceStoreVersion;
        await this.save(this.state);
      }
      await chmod(file, 0o600);
    } catch (error) {
      if (existingGrantsOnly || error.code !== "ENOENT") throw error;
      this.state = { version: deviceStoreVersion, serverId: randomUUID(), devices: [] };
      await this.save(this.state);
    }
    // Rotate local management credential on every backend start; pending invites also expire on restart.
    this.adminToken = token();
    const adminFile = join(this.directory, "admin-token");
    const adminTemporary = `${adminFile}.${randomUUID()}.new`;
    await writeFile(adminTemporary, this.adminToken, { mode: 0o600, flag: "wx", flush: true });
    await rename(adminTemporary, adminFile);
  }

  async save(state) {
    const file = join(this.directory, `devices.${randomUUID()}.tmp`);
    await writeFile(file, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
    await rename(file, join(this.directory, "devices.json"));
  }

  // Order a short publication transaction with grant changes. Never hold
  // this queue while starting a Provider or copying a conversation.
  withStableDeviceGrants(action) {
    const operation = this.tail.then(() => action());
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }

  change(action) {
    return this.withStableDeviceGrants(async () => {
      const next = structuredClone(this.state);
      const result = action(next);
      if (result === unchanged) return;
      for (const device of next.devices) if (device.revoked) {
        delete device.remoteAccess;
        delete device.workspaceFiles;
        delete device.deviceIcon;
      }
      if (next.hostShares) {
        next.hostShares = next.hostShares.filter(share => share.deviceId === next.serverId
          || next.devices.some(d => d.id === share.deviceId && d.remoteAccess && !d.revoked));
      }
      const previous = this.state.hostShares ?? [];
      const outstanding = (next.pendingHostReleases ?? []).filter(s => validHostGrant(s, this.now));
      for (const share of previous) {
        if (validHostGrant(share, this.now) && !next.hostShares?.some(s => s.key === share.key)
            && !outstanding.some(s => s.key === share.key)) outstanding.push(share);
      }
      if (outstanding.length || next.pendingHostReleases) next.pendingHostReleases = outstanding;
      await this.save(next);
      this.state = next;
      for (const share of previous) if (!next.hostShares?.some(s => s.key === share.key)) this.onHostShareRemoved?.(share);
      if (outstanding.length) this.onHostReleasePending?.();
      return result;
    });
  }

  checkAdmin(value) {
    return validToken(value) && timingSafeEqual(Buffer.from(value), Buffer.from(this.adminToken));
  }

  invite() {
    for (const [id, item] of this.pending) if (item.expiresAt <= this.now()) this.pending.delete(id);
    const id = randomUUID();
    const secret = token();
    const expiresAt = this.now() + 5 * 60_000;
    this.pending.set(id, { inviteHash: hash(secret), expiresAt, status: "invited" });
    return { pairingId: id, pairingSecret: secret, expiresAt, serverId: this.state.serverId };
  }

  claim({ pairingId, pairingSecret, name, deviceProof, deviceIcon: icon }) {
    const item = this.pairing(pairingId);
    if (!validToken(pairingSecret) || item.inviteHash !== hash(pairingSecret) || item.status !== "invited") {
      throw deviceError("PAIRING_INVALID");
    }
    if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
      throw deviceError("INVALID_DEVICE_NAME", 400);
    }
    const secret = token();
    if (deviceProof !== undefined) item.deviceKey = verifyDeviceKey(deviceProof, "pair", this.state.serverId, pairingId);
    item.pollHash = hash(secret);
    item.name = name.trim();
    item.deviceIcon = deviceIcon(icon);
    item.status = "pending";
    delete item.inviteHash;
    return { pairingId, exchangeSecret: secret, status: "pending", expiresAt: item.expiresAt };
  }

  pairing(id) {
    const item = this.pending.get(id);
    if (!item || item.expiresAt <= this.now()) throw deviceError("PAIRING_EXPIRED", 410);
    return item;
  }

  approve(id, approved) {
    const item = this.pairing(id);
    if (item.status !== "pending") throw deviceError("PAIRING_STATE_CONFLICT", 409);
    item.status = approved ? "approved" : "denied";
    return { pairingId: id, status: item.status };
  }

  async exchange({ pairingId, exchangeSecret }) {
    const item = this.pairing(pairingId);
    if (!validToken(exchangeSecret) || item.pollHash !== hash(exchangeSecret)) throw deviceError("PAIRING_INVALID");
    if (item.status !== "approved") throw deviceError(item.status === "denied" ? "PAIRING_DENIED" : "PAIRING_NOT_APPROVED", 403);
    item.status = "exchanging";
    try {
      const result = await this.change(state => {
        let device = item.deviceKey && state.devices.find(d => d.deviceKey === item.deviceKey && !d.revoked && d.authSource !== "cloud_account");
        if (!device) {
          // A new approval rotates the principal. Retired credentials with
          // this verified LAN key have no remaining authorization to retain.
          if (item.deviceKey) state.devices = state.devices.filter(d =>
            !d.revoked || d.authSource === "cloud_account" || d.deviceKey !== item.deviceKey);
          if (state.devices.filter(d => !d.revoked).length >= 100) throw deviceError("DEVICE_LIMIT", 409);
          device = { id: randomUUID(), createdAt: this.now(), revoked: false };
          state.devices.push(device);
        }
        delete device.workspaceFiles;
        device.name = item.name;
        this.linkDevice(state, device, item.deviceKey, item.deviceIcon);
        device.refreshExpiresAt = this.now() + 30 * 86400_000;
        return this.issue(device, state.serverId);
      });
      this.pending.delete(pairingId);
      return result;
    } catch (error) { item.status = "approved"; throw error; }
  }

  bindDeviceKey(deviceId, proof, reportedIcon) {
    const key = verifyDeviceKey(proof, "bind", this.state.serverId, deviceId);
    const current = this.state.devices.find(d => d.id === deviceId && !d.revoked);
    const icon = current?.authSource === "cloud_account" ? mobileIcon(reportedIcon) : deviceIcon(reportedIcon);
    if (current?.deviceKey === key && (!icon || current.deviceIcon === icon)) return { bound: true };
    return this.change(state => {
      const device = state.devices.find(d => d.id === deviceId && !d.revoked);
      if (!device || (device.deviceKey && device.deviceKey !== key)) throw deviceError("DEVICE_IDENTITY_CONFLICT", 409);
      if (device.deviceKey === key) {
        // A metadata-only refresh must never change access to other hosts.
        recordIcon(state.devices.filter(d => !d.revoked && d.deviceKey === key), icon);
      } else {
        this.linkDevice(state, device, key, icon);
      }
      return { bound: true };
    });
  }

  linkDevice(state, device, key, report) {
    if (!key) {
      if (report) device.deviceIcon = report;
      return;
    }
    device.deviceKey = key;
    const peers = state.devices.filter(d => !d.revoked && d.deviceKey === key);
    if (peers.some(d => d.remoteAccess)) for (const peer of peers) peer.remoteAccess = true;
    recordIcon(peers, report);
  }

  rememberHostIcon(route, icon) {
    return this.change(state => {
      // Another response, a revocation or a new enrollment may have won the queue.
      const current = state.hostShares?.find(s => s.key === route.key);
      if (!current || current.deviceIcon === icon) return unchanged;
      recordHostIcon(state.hostShares, current, icon);
    });
  }

  setWorkspaceFiles(input) {
    if (!input || typeof input.deviceId !== "string" || typeof input.enabled !== "boolean" ||
        Object.keys(input).length !== 2) throw deviceError("INVALID_WORKSPACE_FILE_GRANT", 400);
    return this.change(state => {
      const device = state.devices.find(d => d.id === input.deviceId && !d.revoked);
      if (!device) throw deviceError("DEVICE_REVOKED", 403);
      // Grant one authenticated registration, never all routes reporting the same device key.
      if (input.enabled) device.workspaceFiles = true;
      else delete device.workspaceFiles;
    });
  }

  setRemoteAccess(input) {
    if (!input || typeof input.deviceId !== "string" || typeof input.enabled !== "boolean"
        || Object.keys(input).length !== 2) throw deviceError("INVALID_REMOTE_ACCESS", 400);
    return this.change(state => {
      const device = state.devices.find(d => d.id === input.deviceId && !d.revoked);
      if (!device) throw deviceError("DEVICE_REVOKED", 403);
      for (const peer of state.devices) {
        if (!peer.revoked && (peer === device || (device.deviceKey && peer.deviceKey === device.deviceKey))) {
          peer.remoteAccess = input.enabled;
        }
      }
      return { enabled: input.enabled };
    });
  }

  sameActiveDevice(deviceId, pairedDeviceId) {
    const active = id => this.state.devices.find(device =>
      device.id === id && !device.revoked && device.deviceKey);
    const current = active(deviceId);
    const previous = active(pairedDeviceId);
    return Boolean(current && previous && current.deviceKey === previous.deviceKey);
  }

  issueCloudGrant({ cloudDeviceId, name, deviceIcon: icon }) {
    if (!validCloudId(cloudDeviceId)) {
      throw deviceError("INVALID_CLOUD_DEVICE", 400);
    }
    if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
      throw deviceError("INVALID_DEVICE_NAME", 400);
    }
    cloudDeviceId = cloudDeviceId.toLowerCase();
    return this.change(state => {
      const now = this.now();
      let device = state.devices.find(item => item.authSource === "cloud_account" && item.cloudDeviceId === cloudDeviceId);
      if (!device) {
        if (state.devices.filter(d => !d.revoked).length >= 100) throw deviceError("DEVICE_LIMIT", 409);
        device = { id: randomUUID(), createdAt: now };
        state.devices.push(device);
      }
      device.name = name.trim();
      device.authSource = "cloud_account";
      device.cloudDeviceId = cloudDeviceId;
      device.lastOnlineValidatedAt = now;
      device.refreshExpiresAt = now + 24 * 60 * 60_000;
      device.revoked = false;
      if (mobileIcon(icon)) device.deviceIcon = icon;
      if (device.deviceKey) this.linkDevice(state, device, device.deviceKey);
      delete device.previousRefreshHash;
      delete device.previousRefreshExpiresAt;
      return { ...this.issue(device, state.serverId), cloudValidatedAt: now };
    });
  }

  // Only a trusted local relay or the desktop approval flow may register a Cloud peer.
  // Keep its identity shared with LAN grants without rotating their credentials.
  registerCloudRelayPeer({ cloudDeviceId, name, deviceIcon: icon }) {
    if (!validCloudId(cloudDeviceId)
        || typeof name !== "string" || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
      throw deviceError("INVALID_CLOUD_DEVICE", 400);
    }
    cloudDeviceId = cloudDeviceId.toLowerCase();
    return this.change(state => {
      let device = state.devices.find(item => item.authSource === "cloud_account" && item.cloudDeviceId === cloudDeviceId);
      if (!device) {
        if (state.devices.filter(d => !d.revoked).length >= 100) throw deviceError("DEVICE_LIMIT", 409);
        device = { id: randomUUID(), authSource: "cloud_account", cloudDeviceId, createdAt: this.now() };
        state.devices.push(device);
      }
      device.name = name.trim(); device.revoked = false;
      if (mobileIcon(icon)) device.deviceIcon = icon;
      if (device.deviceKey) this.linkDevice(state, device, device.deviceKey);
      device.lastOnlineValidatedAt = this.now();
      return { deviceId: device.id };
    });
  }

  authenticateCloudRelayPeer(cloudDeviceId) {
    if (typeof cloudDeviceId !== "string") throw deviceError("DEVICE_AUTH_REQUIRED");
    const device = this.state.devices.find(item => item.authSource === "cloud_account"
      && item.cloudDeviceId === cloudDeviceId.toLowerCase());
    if (!device || device.revoked) throw deviceError("DEVICE_REVOKED");
    return { deviceId: device.id, name: device.name, serverId: this.state.serverId };
  }

  syncCloudDevices(activeCloudDevices) {
    // A missing ID revokes access. Validate the complete membership before
    // applying any changes, independently of optional display metadata.
    if (!Array.isArray(activeCloudDevices)) throw deviceError("INVALID_CLOUD_DEVICES", 400);
    const active = new Map();
    for (const entry of activeCloudDevices) {
      if (!validCloudId(entry?.id)) throw deviceError("INVALID_CLOUD_DEVICES", 400);
      const id = entry.id.toLowerCase();
      if (active.has(id)) throw deviceError("INVALID_CLOUD_DEVICES", 400);
      active.set(id, mobileIcon(entry.deviceIcon));
    }
    return this.change(state => {
      const revoked = [];
      const fills = [];
      for (const device of state.devices) {
        if (device.authSource !== "cloud_account" || device.revoked) continue;
        if (active.has(device.cloudDeviceId)) {
          const icon = active.get(device.cloudDeviceId);
          if (icon && !device.deviceIcon) fills.push(device);
          continue;
        }
        device.messageGrantRevision = (device.messageGrantRevision ?? 0) + 1;
        device.revoked = true;
        delete device.accessHash;
        delete device.refreshHash;
        delete device.previousRefreshHash;
        delete device.previousRefreshExpiresAt;
        revoked.push(device.id);
      }
      if (!revoked.length && !fills.length) return unchanged;
      for (const device of fills) {
        device.deviceIcon ??= active.get(device.cloudDeviceId);
        if (device.deviceKey) recordIcon(state.devices.filter(d => !d.revoked && d.deviceKey === device.deviceKey));
      }
      return revoked;
    }).then((revoked = []) => {
      for (const id of revoked) for (const listener of this.listeners) listener(id);
      return { revoked };
    });
  }

  revokeCloudDevice(cloudDeviceId = null) {
    return this.change(state => {
      const revoked = [];
      for (const device of state.devices) {
        if (device.authSource !== "cloud_account" || device.revoked
            || (cloudDeviceId !== null && device.cloudDeviceId !== cloudDeviceId)) continue;
        device.messageGrantRevision = (device.messageGrantRevision ?? 0) + 1;
        device.revoked = true;
        delete device.accessHash;
        delete device.refreshHash;
        delete device.previousRefreshHash;
        delete device.previousRefreshExpiresAt;
        revoked.push(device.id);
      }
      return revoked;
    }).then(revoked => {
      for (const id of revoked) for (const listener of this.listeners) listener(id);
      return { revoked };
    });
  }

  issue(device, serverId, { preserveGrace = false } = {}) {
    const accessToken = token();
    const refreshToken = token();
    if (!preserveGrace && this.rotationGraceMs > 0 && device.refreshHash) {
      device.previousRefreshHash = device.refreshHash;
      device.previousRefreshExpiresAt = this.now() + this.rotationGraceMs;
    }
    device.accessHash = hash(accessToken);
    device.refreshHash = hash(refreshToken);
    device.accessExpiresAt = Math.min(device.refreshExpiresAt, this.now() + 15 * 60_000);
    return { serverId, deviceId: device.id, accessToken, refreshToken,
      accessExpiresAt: device.accessExpiresAt, refreshExpiresAt: device.refreshExpiresAt,
      ...(device.authSource === "cloud_account" ? { cloudValidatedAt: device.lastOnlineValidatedAt } : {}) };
  }

  refresh({ refreshToken }) {
    if (!validToken(refreshToken)) throw deviceError("INVALID_CREDENTIAL");
    return this.change(state => {
      const now = this.now();
      const tokenHash = hash(refreshToken);
      let isGrace = false;
      let device = state.devices.find(d => d.refreshHash === tokenHash);
      if (!device && this.rotationGraceMs > 0) {
        device = state.devices.find(d => d.previousRefreshHash === tokenHash && (d.previousRefreshExpiresAt ?? 0) > now);
        if (device) isGrace = true;
      }
      if (!device || device.revoked || device.refreshExpiresAt <= now) throw deviceError("INVALID_CREDENTIAL");
      return this.issue(device, state.serverId, { preserveGrace: isGrace });
    });
  }

  authenticate(accessToken) {
    const invalid = reason => Object.assign(deviceError("INVALID_CREDENTIAL"), { cause: new Error(reason) });
    if (!validToken(accessToken)) throw invalid("TOKEN_MISSING_OR_MALFORMED");
    const device = this.state.devices.find(d => d.accessHash === hash(accessToken));
    if (!device) throw invalid("TOKEN_NOT_RECOGNIZED");
    if (device.revoked) throw invalid("DEVICE_REVOKED");
    if (Math.min(device.accessExpiresAt, device.refreshExpiresAt) <= this.now()) throw invalid("ACCESS_TOKEN_EXPIRED");
    return { deviceId: device.id, name: device.name, serverId: this.state.serverId };
  }

  messageGrantRevision(deviceId) {
    const delegated = this.state.hostReadGrants?.find(g => g.principalId === deviceId && g.scope === "workspace");
    if (delegated) {
      if (!delegated.keyHash) throw deviceError("DEVICE_REVOKED", 403);
      return delegated.revision;
    }
    if (deviceId === "desktop-session-sync") return 0;
    const device = this.state.devices.find(item => item.id === deviceId);
    if (!device || device.revoked) throw deviceError("DEVICE_REVOKED", 403);
    return device.messageGrantRevision ?? 0;
  }

  canDeliverScheduledMessage(deviceId) {
    const device = this.state.devices.find(item => item.id === deviceId);
    return Boolean(device && !device.revoked && device.refreshExpiresAt > this.now());
  }

  async revoke(id) {
    await this.change(state => {
      const device = state.devices.find(d => d.id === id);
      if (!device) throw deviceError("DEVICE_NOT_FOUND", 404);
      device.messageGrantRevision = (device.messageGrantRevision ?? 0) + 1;
      device.revoked = true;
      delete device.accessHash;
      delete device.refreshHash;
      delete device.previousRefreshHash;
      delete device.previousRefreshExpiresAt;
    });
    for (const listener of this.listeners) listener(id);
  }

  async deleteRevoked(id) {
    if (typeof id !== "string" || !id.trim() || id.length > 200) throw deviceError("INVALID_DEVICE_ID", 400);
    await this.change(state => {
      const index = state.devices.findIndex(device => device.id === id);
      if (index < 0) throw deviceError("DEVICE_NOT_FOUND", 404);
      if (state.devices[index].revoked !== true) throw deviceError("DEVICE_NOT_REVOKED", 409);
      // Unknown identities fail closed for access, refresh and scheduled sends.
      // Keep conversation history and message deduplication records untouched.
      state.devices.splice(index, 1);
    });
  }

  list() {
    return { devices: this.state.devices.map(({ id, name, createdAt, revoked, deviceKey, cloudDeviceId, deviceIcon, workspaceFiles, remoteAccess = false, authSource = "local_pairing" }) =>
      ({ id, name, createdAt, revoked, authSource, remoteAccess, ...(workspaceFiles === true && !revoked && { workspaceFiles }), ...(deviceKey && { deviceKey }),
        ...(cloudDeviceId && { cloudDeviceId }),
        ...(deviceIcon && !revoked && { deviceIcon }) })),
      pending: [...this.pending].filter(([, p]) => p.expiresAt > this.now() && p.status === "pending")
        .map(([pairingId, p]) => ({ pairingId, name: p.name, expiresAt: p.expiresAt })) };
  }
}

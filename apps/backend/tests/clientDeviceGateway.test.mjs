import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import https from "node:https";
import http from "node:http";
import { ClientDeviceAuthority, restoreWorkspaceGrants, validHostGrant } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway, startConfiguredDeviceGateway } from "../src/application/clientDeviceGateway.mjs";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "corptie-device-test-"));
  let now = Date.now();
  const authority = new ClientDeviceAuthority(join(dir, "auth"), { now: () => now });
  await authority.initialize();
  return { dir, authority, advance: ms => { now += ms; }, close: () => rm(dir, { recursive: true, force: true }) };
}

function deviceProofFor(serverId) {
  const keys = generateKeyPairSync("ed25519");
  return (purpose, challenge) => {
    return { key: keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"),
      signature: sign(null, Buffer.from(["corptie-device-v1", purpose, serverId, challenge].join("\n")), keys.privateKey).toString("base64") };
  };
}

test("verified mobile identity groups Cloud with LAN while repeated pairing preserves its own principal", async t => {
  const f = await fixture();
  t.after(f.close);
  const a = f.authority;
  const proof = deviceProofFor(a.state.serverId);
  async function pair() {
    const invite = a.invite();
    const claim = a.claim({ ...invite, name: "iPhone", deviceProof: proof("pair", invite.pairingId) });
    a.approve(invite.pairingId, true);
    return a.exchange(claim);
  }
  const first = await pair();
  assert.equal((await pair()).deviceId, first.deviceId);
  assert.equal(a.list().devices.find(d => d.id === first.deviceId).workspaceFiles, undefined);
  const peer = await a.registerCloudRelayPeer({ cloudDeviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "iPhone" });
  assert.equal(a.sameActiveDevice(peer.deviceId, first.deviceId), false);
  assert.ok(a.list().devices.every(d => !Object.hasOwn(d, "remoteAccess") && !Object.hasOwn(d, "workspaceFiles")));
  const directory = [{ id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", deviceIcon: "ipad" }];
  await a.syncCloudDevices(directory);
  assert.equal(a.list().devices.find(d => d.id === first.deviceId).deviceIcon, undefined);
  assert.throws(() => a.bindDeviceKey(peer.deviceId, proof("bind", first.deviceId), "iphone"), { code: "INVALID_DEVICE_PROOF" });
  assert.equal(a.list().devices.find(d => d.id === peer.deviceId).deviceIcon, "ipad");
  await a.bindDeviceKey(peer.deviceId, proof("bind", peer.deviceId));
  assert.ok(a.list().devices.every(d => d.deviceIcon === "ipad"));
  const binding = proof("bind", first.deviceId);
  await a.bindDeviceKey(first.deviceId, binding, "iphone");
  assert.ok(a.list().devices.every(d => d.deviceIcon === "iphone"));
  const saved = a.state;
  await a.bindDeviceKey(first.deviceId, binding, "iphone");
  await a.bindDeviceKey(first.deviceId, binding, "../bad.svg");
  await a.bindDeviceKey(peer.deviceId, proof("bind", peer.deviceId), "mac-mini");
  await a.syncCloudDevices(directory);
  assert.equal(a.state, saved);
  const reopened = new ClientDeviceAuthority(join(f.dir, "auth"));
  await reopened.initialize();
  assert.ok(reopened.list().devices.every(d => d.deviceIcon === "iphone"));
  assert.notEqual(peer.deviceId, first.deviceId);
  assert.equal(a.sameActiveDevice(peer.deviceId, first.deviceId), true);
  assert.equal(a.list().devices.find(d => d.id === peer.deviceId).cloudDeviceId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(new Set(a.list().devices.map(d => d.deviceKey)).size, 1);
  const invite = a.invite();
  assert.throws(() => a.claim({ ...invite, name: "iPhone", deviceProof: proof("pair", "another-invite") }), { code: "INVALID_DEVICE_PROOF" });
  await a.revoke(first.deviceId);
  assert.equal(a.sameActiveDevice(peer.deviceId, first.deviceId), false);
  assert.equal(a.list().devices.find(d => d.id === first.deviceId).deviceIcon, undefined);
  assert.equal(a.list().devices.find(d => d.id === peer.deviceId).deviceIcon, "iphone");
  assert.notEqual((await pair()).deviceId, first.deviceId);
  assert.equal(a.list().devices.filter(d => d.authSource === "local_pairing").length, 1);
});

test("only revoked device records can be deleted; persisted deletion never restores credentials", async () => {
  const f = await fixture();
  try {
    const a = f.authority;
    const invitation = a.invite();
    const claim = a.claim({ ...invitation, name: "Old iPad" });
    a.approve(invitation.pairingId, true);
    const credentials = await a.exchange(claim);
    await assert.rejects(a.deleteRevoked(credentials.deviceId), { code: "DEVICE_NOT_REVOKED", status: 409 });
    await assert.rejects(a.deleteRevoked(null), { code: "INVALID_DEVICE_ID", status: 400 });
    await assert.rejects(a.deleteRevoked("missing"), { code: "DEVICE_NOT_FOUND", status: 404 });
    assert.equal(a.authenticate(credentials.accessToken).deviceId, credentials.deviceId);
    await a.revoke(credentials.deviceId);
    await a.deleteRevoked(credentials.deviceId);
    assert.equal(a.list().devices.length, 0);
    const restored = new ClientDeviceAuthority(join(f.dir, "auth"));
    await restored.initialize();
    assert.equal(restored.list().devices.length, 0);
    assert.throws(() => restored.authenticate(credentials.accessToken), { code: "INVALID_CREDENTIAL" });
    await assert.rejects(restored.refresh(credentials), { code: "INVALID_CREDENTIAL" });
    assert.equal(restored.canDeliverScheduledMessage(credentials.deviceId), false);
    const cloud = await a.registerCloudRelayPeer({ cloudDeviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Old phone" });
    await a.revoke(cloud.deviceId);
    await a.deleteRevoked(cloud.deviceId);
    assert.throws(() => a.authenticateCloudRelayPeer("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), { code: "DEVICE_REVOKED" });
  } finally { await f.close(); }
});

test("pairing requires local approval, exchanges once, rotates and revokes persisted credentials", async () => {
  const f = await fixture();
  try {
    const a = f.authority;
    const invite = a.invite();
    const claim = a.claim({ ...invite, name: "Test iPad" });
    await assert.rejects(a.exchange(claim), { code: "PAIRING_NOT_APPROVED" });
    assert.throws(() => a.claim({ ...invite, name: "Other" }), { code: "PAIRING_INVALID" });
    a.approve(invite.pairingId, true);
    const results = await Promise.allSettled([a.exchange(claim), a.exchange(claim)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const creds = results.find(r => r.status === "fulfilled").value;
    assert.deepEqual(Object.keys(a.authenticate(creds.accessToken)).sort(), ["deviceId", "name", "serverId"]);
    assert.equal(a.canDeliverScheduledMessage(creds.deviceId), true);
    assert.equal(a.authenticate(creds.accessToken).deviceId, creds.deviceId);
    const disk = await readFile(join(f.dir, "auth", "devices.json"), "utf8");
    assert.equal(disk.includes(creds.accessToken), false);
    assert.equal(disk.includes(creds.refreshToken), false);
    assert.equal((await stat(join(f.dir, "auth", "devices.json"))).mode & 0o777, 0o600);
    const rotated = await a.refresh(creds);
    f.advance(30_001);
    await assert.rejects(a.refresh(creds), { code: "INVALID_CREDENTIAL" });
    assert.throws(() => a.authenticate(creds.accessToken), { code: "INVALID_CREDENTIAL" });
    const restored = new ClientDeviceAuthority(join(f.dir, "auth"));
    await restored.initialize();
    assert.equal(restored.authenticate(rotated.accessToken).deviceId, creds.deviceId);
    await restored.revoke(creds.deviceId);
    assert.equal(restored.canDeliverScheduledMessage(creds.deviceId), false);
    assert.throws(() => restored.authenticate(rotated.accessToken), { code: "INVALID_CREDENTIAL" });
    await assert.rejects(restored.refresh(rotated), { code: "INVALID_CREDENTIAL" });
  } finally { await f.close(); }
});

test("authenticated relay peer shares LAN identity without rotating tokens; forged peer headers fail closed", async () => {
  const f = await fixture();
  try {
    const a = f.authority, cloudDeviceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const registered = await a.registerCloudRelayPeer({ cloudDeviceId, name: "Phone" });
    assert.equal(a.canDeliverScheduledMessage(registered.deviceId), true, "Cloud login needs no separate LAN pairing");
    const grant = await a.issueCloudGrant({ cloudDeviceId, name: "Phone" });
    assert.equal(registered.deviceId, grant.deviceId);
    assert.equal((await a.registerCloudRelayPeer({ cloudDeviceId, name: "Phone" })).deviceId, grant.deviceId);
    assert.equal(a.authenticate(grant.accessToken).deviceId, grant.deviceId);
    const gateway = new ClientDeviceGateway(a);
    const request = (token, encrypted = false, remoteAddress = "127.0.0.1") => ({
      headers: { authorization: `Bearer ${token}`, "x-corptie-relay-cloud-device-id": cloudDeviceId },
      socket: { encrypted, remoteAddress }
    });
    assert.equal(gateway.authenticateRequest(request(a.adminToken)).deviceId, grant.deviceId);
    assert.equal(gateway.authenticateRequest(request(a.adminToken)).pairedDevice, true);
    assert.equal(gateway.authenticateRequest({ headers: { authorization: "Bearer " + grant.accessToken }, socket: { encrypted: true } }).pairedDevice, true);
    assert.throws(() => gateway.authenticateRequest(request(a.adminToken, true)), { code: "DEVICE_AUTH_REQUIRED" });
    assert.throws(() => gateway.authenticateRequest(request(a.adminToken, false, "192.168.1.3")), { code: "DEVICE_AUTH_REQUIRED" });
    assert.throws(() => gateway.authenticateRequest(request(grant.accessToken)), { code: "DEVICE_AUTH_REQUIRED" });
    const second = await a.registerCloudRelayPeer({ cloudDeviceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "iPad" });
    assert.notEqual(second.deviceId, registered.deviceId);
    const restored = new ClientDeviceAuthority(join(f.dir, "auth")); await restored.initialize();
    assert.equal(restored.authenticateCloudRelayPeer(cloudDeviceId).deviceId, grant.deviceId);
    const originalRevision = a.messageGrantRevision(grant.deviceId);
    await a.revokeCloudDevice(cloudDeviceId);
    assert.throws(() => gateway.authenticateRequest(request(a.adminToken)), { code: "DEVICE_REVOKED" });
    assert.throws(() => a.messageGrantRevision(grant.deviceId), { code: "DEVICE_REVOKED" });
    assert.equal(a.canDeliverScheduledMessage(grant.deviceId), false);
    await a.registerCloudRelayPeer({ cloudDeviceId, name: "Phone" });
    assert.notEqual(a.messageGrantRevision(grant.deviceId), originalRevision);
  } finally { await f.close(); }
});

test("workspace restoration keeps active identities without reviving expired or revoked keys", () => {
  const grant = { scope: "workspace", keyHash: "active", revision: 2 };
  const grants = [{ ...grant, expires: null }, { ...grant, expires: 1 }, { ...grant, expires: 101 },
    { scope: "workspace", revision: 1 }, { keyHash: "read", expires: 101 }];
  restoreWorkspaceGrants({ hostReadGrants: grants }, () => 100);
  assert.deepEqual(grants[0], grant);
  assert.equal(grants[1].keyHash, undefined);
  assert.deepEqual(grants[2], grant);
  assert.equal(grants[3].keyHash, undefined);
  assert.equal(validHostGrant(grants[4], () => 102), false);
});

test("legacy per-feature grants are removed and never exposed after restart", async () => {
  const f = await fixture();
  try {
    const a = f.authority;
    const invite = a.invite();
    const claim = a.claim({ ...invite, name: "Test iPad" });
    a.approve(invite.pairingId, true);
    const creds = await a.exchange(claim);
    const file = join(f.dir, "auth", "devices.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    state.version = 1;
    state.devices[0].permissions = ["messages.read"];
    state.hostShares = [
      { deviceId: creds.deviceId, key: "legacy", expires: Date.now() + 60000 },
      { deviceId: state.serverId, scope: "workspace", key: "desktop", expires: Date.now() + 60000 }
    ];
    await writeFile(file, JSON.stringify(state));
    const restored = new ClientDeviceAuthority(join(f.dir, "auth"));
    await restored.initialize();
    assert.equal(restored.state.version, 4);
    assert.equal(restored.list().devices[0].remoteAccess, undefined);
    assert.deepEqual(restored.state.hostShares.map(s => s.key), ["desktop"]);
    assert.deepEqual(restored.state.pendingHostReleases.map(s => s.key), ["legacy"]);
    assert.equal(restored.list().devices[0].permissions, undefined);
    assert.equal(JSON.parse(await readFile(file, "utf8")).devices[0].permissions, undefined);
    assert.equal(restored.authenticate(creds.accessToken).deviceId, creds.deviceId);
  } finally { await f.close(); }
});

test("v3 pairings keep their principals, credentials and revocations independent of old switches", async t => {
  const f = await fixture();
  t.after(f.close);
  const a = f.authority;
  const paired = [];
  for (const name of ["Phone", "Tablet", "Removed"]) {
    const invite = a.invite();
    const claim = a.claim({ ...invite, name });
    a.approve(invite.pairingId, true);
    paired.push(await a.exchange(claim));
  }
  await a.revoke(paired[2].deviceId);
  const file = join(f.dir, "auth", "devices.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  const legacy = { ...original, version: 3, devices: original.devices.map((device, i) => ({
    ...device, workspaceFiles: i !== 0, remoteAccess: i !== 1
  })) };
  await writeFile(file, JSON.stringify(legacy));
  const restored = new ClientDeviceAuthority(join(f.dir, "auth"));
  await restored.initialize();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), original);
  for (const { deviceId, accessToken } of paired.slice(0, 2)) {
    assert.equal(restored.authenticate(accessToken).deviceId, deviceId);
  }
  assert.throws(() => restored.authenticate(paired[2].accessToken), { code: "INVALID_CREDENTIAL" });
});

test("v2 migration retains grants and credentials, then a verified reconnect fills the missing model", async t => {
  const f = await fixture();
  t.after(f.close);
  const invite = f.authority.invite();
  const claim = f.authority.claim({ ...invite, name: "iPhone" });
  f.authority.approve(invite.pairingId, true);
  const credentials = await f.authority.exchange(claim);
  const file = join(f.dir, "auth", "devices.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...original, version: 2 }));
  const restored = new ClientDeviceAuthority(join(f.dir, "auth"));
  await restored.initialize();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), original);
  assert.equal(restored.list().devices[0].deviceIcon, undefined);
  const { deviceId } = restored.authenticate(credentials.accessToken);
  const proof = deviceProofFor(original.serverId)("bind", deviceId);
  await restored.bindDeviceKey(deviceId, proof, "ipad");
  const reopened = new ClientDeviceAuthority(join(f.dir, "auth"));
  await reopened.initialize();
  assert.equal(reopened.authenticate(credentials.accessToken).deviceId, credentials.deviceId);
  assert.equal(reopened.list().devices[0].remoteAccess, undefined);
  assert.equal(reopened.list().devices[0].deviceIcon, "ipad");
});

test("denied and expired invitations and expired access tokens fail closed", async () => {
  const f = await fixture();
  try {
    const invite = f.authority.invite();
    const claim = f.authority.claim({ ...invite, name: "iPad" });
    f.authority.approve(invite.pairingId, false);
    await assert.rejects(f.authority.exchange(claim), { code: "PAIRING_DENIED" });
    f.advance(300_001);
    assert.throws(() => f.authority.pairing(invite.pairingId), { code: "PAIRING_EXPIRED" });
    const second = f.authority.invite();
    const request = f.authority.claim({ ...second, name: "iPad", deviceIcon: "ipad" });
    f.authority.approve(second.pairingId, true);
    const creds = await f.authority.exchange(request);
    assert.equal(f.authority.list().devices.find(d => d.id === creds.deviceId).deviceIcon, "ipad");
    const reopened = new ClientDeviceAuthority(join(f.dir, "auth"));
    await reopened.initialize();
    assert.equal(reopened.list().devices.find(d => d.id === creds.deviceId).deviceIcon, "ipad");
    assert.equal(creds.deviceIcon, undefined);
    f.advance(900_001);
    assert.equal(f.authority.canDeliverScheduledMessage(creds.deviceId), true);
    assert.throws(() => f.authority.authenticate(creds.accessToken), { code: "INVALID_CREDENTIAL" });
    assert.ok((await f.authority.refresh(creds)).accessToken);
    f.advance(31 * 86400_000);
    assert.equal(f.authority.canDeliverScheduledMessage(creds.deviceId), false);
  } finally { await f.close(); }
});

test("Cloud account LAN grants use a fixed 24-hour window and sync revocations", async () => {
  const f = await fixture();
  try {
    const cloudDeviceId = "11111111-1111-4111-8111-111111111111";
    const first = await f.authority.issueCloudGrant({ cloudDeviceId, name: "Account iPad", deviceIcon: "ipad" });
    assert.equal(f.authority.list().devices[0].deviceIcon, "ipad");
    assert.equal(first.refreshExpiresAt - first.cloudValidatedAt, 24 * 60 * 60_000);
    assert.equal(f.authority.list().devices[0].authSource, "cloud_account");
    f.advance(60 * 60_000);
    const rotated = await f.authority.refresh(first);
    assert.equal(rotated.refreshExpiresAt, first.refreshExpiresAt);
    f.advance(23 * 60 * 60_000 - 1);
    const last = await f.authority.refresh(rotated);
    assert.equal(last.accessExpiresAt, first.refreshExpiresAt);
    assert.equal(f.authority.authenticate(last.accessToken).deviceId, first.deviceId);
    f.advance(1);
    assert.throws(() => f.authority.authenticate(last.accessToken), { code: "INVALID_CREDENTIAL" });
    await assert.rejects(f.authority.refresh(last), { code: "INVALID_CREDENTIAL" });

    const secondId = "22222222-2222-4222-8222-222222222222";
    const second = await f.authority.issueCloudGrant({ cloudDeviceId: secondId, name: "Other iPad" });
    await f.authority.revokeCloudDevice(secondId);
    assert.throws(() => f.authority.authenticate(second.accessToken), { code: "INVALID_CREDENTIAL" });
    assert.equal(f.authority.list().devices.find(device => device.id === second.deviceId).revoked, true);

    const third = await f.authority.issueCloudGrant({
      cloudDeviceId: "33333333-3333-4333-8333-333333333333", name: "Third iPad"
    });
    await f.authority.syncCloudDevices([]);
    assert.throws(() => f.authority.authenticate(third.accessToken), { code: "INVALID_CREDENTIAL" });
  } finally { await f.close(); }
});

test("gateway is disabled by default and always disabled in preview", async () => {
  assert.equal(await startConfiguredDeviceGateway({ environment: {}, directory: "/unused", preview: false }), null);
  assert.equal(await startConfiguredDeviceGateway({ environment: { CORPTIE_REMOTE_ACCESS: "1" }, directory: "/unused", preview: true }), null);
  await assert.rejects(startConfiguredDeviceGateway({ environment: { CORPTIE_REMOTE_ACCESS: "1" }, directory: "/unused" }),
    { code: "REMOTE_TLS_CONFIGURATION_REQUIRED" });
});

test("real TLS route boundary and authenticated local approval", async () => {
  const f = await fixture();
  const approvalCalls = [];
  const reliableCalls = [];
  const projectCreations = [];
  const worktreeCalls = [];
  const usageReads = [];
  const providerWrites = [];
  const avatarPath = join(f.dir, "avatar.png");
  await writeFile(avatarPath, Buffer.from("89504e470d0a1a0a", "hex"));
  const gateway = new ClientDeviceGateway(f.authority, { readAPI: {
    list: (kind, query) => ({ schemaVersion: 1, items: [{ id: `${kind}:one` }], limit: query.get("limit") }),
    projectAvatar: async projectId => {
      if (projectId !== "work:one") throw Object.assign(new Error("AVATAR_NOT_FOUND"), { code: "AVATAR_NOT_FOUND", status: 404 });
      return { path: avatarPath, contentType: "image/png", size: 8, etag: '"8-1"' };
    }
  }, controlAPI: {
    list: async kind => ({ schemaVersion: 1, items: [{ id: `${kind}:one` }] }),
    repository: async id => ({ schemaVersion: 1, repository: { id } })
  }, worktreeAPI: {
    repositories: async () => ({repositories:[{id:"repo:one"}]}),
    diff: async (repositoryId, worktreeId, path) => ({repositoryId, worktreeId, path}),
    localState: async (repositoryId, worktreeId, input) => ({ schemaVersion: 1, repositoryId, worktreeId,
      state: input === null ? "missing" : "ready", scope: "worktreeLocal" }),
    repository: async (id, options) => ({ repository: { id }, inventory: { worktrees: [] }, options }),
    gitHubPushStatus: async (repositoryId, worktreeId) => ({ repositoryId, worktreeId, gitHubPush: { available: true } }),
    developmentService: async repositoryId => ({ repositoryId, service: { state: "stopped" } }),
    job: id => ({ job: { id, status: "running" } }),
    createPlan: async (repositoryId, input) => ({ job: { id: "job:one", repositoryId, input } }),
    createCandidate: async (repositoryId, input) => ({ candidate: { id: "candidate:one", repositoryId, input } }),
    startCandidate: async (repositoryId, input) => ({ job: { id: "job:started", repositoryId, input } }),
    deleteWorktree: async (repositoryId, worktreeId) => ({ result: { repositoryId, worktreeId } }),
    workspaceAction: async (repositoryId, worktreeId, action, input) => {
      worktreeCalls.push({ repositoryId, worktreeId, action, input }); return { ok: true };
    },
    developmentServiceAction: async (repositoryId, action, input) => ({ repositoryId, action, input }),
    jobAction: async (jobId, action, input) => ({ job: { id: jobId, action, input } })
  }, sessionAPI: {
    managementSettings: {
      read: async (path, query) => ({ path, roleId: query.get("roleId") }),
      write: async (path, input, deviceId) => ({ path, input, deviceId })
    },
    store: {
      getRuntimeState: key => f.state?.[key], setRuntimeState: (key, value) => { (f.state ??= {})[key] = value; },
      query: async (method, [days], { signal, cancelQueuedOnly }) => {
        assert.equal(method, "readTurnTokenReport");
        assert.equal(cancelQueuedOnly, true);
        assert.equal(signal.aborted, false);
        (f.usageRequests ??= []).push(days);
        return { days, status: "ready", buckets: [] };
      }
    },
    engineSettings: {
      readEngines: async serverId => ({ serverId, engines: [] }),
      quotas: async (serverId, refresh) => ({ serverId, refresh: !!refresh, groups: [] }),
      saveChanges: async (serverId, input, revalidate) => {
        revalidate();
        assert.equal(input.serverId, serverId);
        return { serverId, engines: [], outcomes: [] };
      }
    },
    providerSettings: {
      read: async providerId => ({ schemaVersion: 2, selectedProviderId: providerId }),
      save: async (input, revalidate) => {
        assert.ok(revalidate().deviceId);
        providerWrites.push(input);
        return { schemaVersion: 2, value: input.value };
      }
    },
    messageQueue(identity, sessionId, after) {
      return {sessionId, after};
    },
    setMessageQueuePaused(identity, sessionId, input, revalidate) {
      revalidate();
      return {sessionId, paused:input.paused};
    },
    cancelQueuedMessage(identity, sessionId, input) {
      assert.ok(identity.deviceId);
      assert.equal(sessionId, "session:test");
      assert.equal(input.operationId, "operation:queued");
      return { schemaVersion: 1, status: "cancelled" };
    },
    inspector: {
      store: {
        command: () => assert.fail("history is read-only"),
        query(method, args) {
          assert.equal(method, "coordinationProgressHistory");
          assert.deepEqual(args, ["session:test"]);
          return { shadowRole: "request", requestStatus: "running", turns: [{ turnId: "native:one", status: "running" }] };
        }
      },
      scope: (id, identity) => ({ sessionId: id, deviceId: identity.deviceId }),
      readScope: async (id, identity) => ({ sessionId: id === "logical:test" ? "session:test" : id, deviceId: identity.deviceId }),
      snapshot: async (_identity, id) => ({ schemaVersion: 1, sessionId: id, sections: {}, errors: {} })
    },
    commandCatalog(identity, sessionId) {
      return { schemaVersion: 1, sessionId, commands: [{ name: "goal" }] };
    },
    conversationCommand(identity, sessionId, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      return { schemaVersion: 1, sessionId, requestId: input.requestId, kind: "conversation_command", status: "completed" };
    },
    messages(identity, sessionId) { return { schemaVersion: 1, sessionId, items: [] }; },
    approval(identity, sessionId, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      approvalCalls.push({ sessionId, input });
      return { schemaVersion: 1, sessionId, itemId: input.itemId, status: "submitted" };
    },
    command(identity, sessionId, kind, input) {
      return { schemaVersion: 1, sessionId, kind, requestId: input.requestId, status: "dispatching" };
    },
    reliableMessage(identity, sessionId, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      reliableCalls.push(input);
      return { schemaVersion: 1, sessionId, kind: "send", requestId: input.requestId, status: "accepted" };
    },
    receipt(identity, requestId) { return { requestId, lookupKey: requestId, deviceId: identity.deviceId }; },
    capabilities() { return { schemaVersion: 1 }; },
    projectCreationOptions() { return { schemaVersion: 1, agents: [{ id: "agent:test", name: "Test" }] }; },
    chatCreation: {},
    chatCreationOptions() { return { schemaVersion: 1, agents: [{ id: "agent:test", name: "Test" }], providers: [] }; },
    createChat(identity, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      return { schemaVersion: 1, requestId: input.requestId, kind: "chat_create", status: "completed",
        entityResult: { sessionId: "session:new", title: input.title } };
    },
    createProject(identity, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      projectCreations.push(input);
      return { schemaVersion: 1, requestId: input.requestId, kind: "project_create", status: "completed",
        entityResult: { projectId: "project:new", name: input.name } };
    },
    createWorkerSession(identity, sessionId, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      return { schemaVersion: 1, sessionId, requestId: input.requestId, kind: "create_worker_session", status: "completed" };
    },
    workerSessionCreationOptions(identity, sessionId, query) {
      return { schemaVersion: 1, sourceSessionId: sessionId, providerId: query.get("providerId") };
    },
    session(id) { assert.equal(id, "session:test"); return { sessionId: id }; },
    taskCreation: { startup: async (sourceId, workerSessionId, operation) => {
      assert.equal(sourceId, "session:test");
      assert.equal(workerSessionId, "session:failed");
      return { workerSessionId, status: "failed", startupOperationId: operation ?? "startup:failed", canRetry: true };
    } },
    configuration(identity, sessionId, input) {
      return { schemaVersion: 1, sessionId, currentModel: input?.model ?? "current" };
    },
    readReceipt(identity, sessionId, input) {
      return { schemaVersion: 1, sessionId, lastAgentMessageSequence: 7, lastReadMessageSequence: input.throughSequence };
    },
    image(identity, sessionId, query) {
      if (query.get("path") !== "chat-resources/session/a.png") throw Object.assign(new Error("IMAGE_NOT_AVAILABLE"), { code: "IMAGE_NOT_AVAILABLE", status: 404 });
      return { data: Buffer.from("png-bytes"), contentType: "image/png", byteLength: 9 };
    },
    resource(identity, sessionId, query) {
      assert.ok(identity.deviceId);
      assert.equal(sessionId, "session:test");
      assert.equal(query.get("itemId"), "message:one");
      return { data: Buffer.from("csv-bytes"), mimeType: "text/csv", byteLength: 9, fileName: "latency.csv" };
    },
    async usage(identity, sessionId, options) {
      usageReads.push(options);
      return { schemaVersion: 1, sessionId, context: { usedTokens: 10, contextWindow: 100, remainingTokens: 90, usedPercent: 10 }, account: null };
    },
    entityCommands: {},
    workerSessionManagement(identity, workerSessionId) {
      return { schemaVersion: 1, workerSession: { id: workerSessionId }, actions: {} };
    },
    search(identity, query) {
      assert.ok(identity.deviceId);
      return { schemaVersion: 1, query: query.get("q"), indexState: "ready", items: [], nextCursor: null };
    },
    workerSessionDeletionNotification(identity, operationId) {
      assert.ok(identity.deviceId);
      return { notification: { schemaVersion: 1, id: operationId, status: "completed" } };
    },
    async workerSessionDeletionPlan(identity, workerSessionId) {
      return { schemaVersion: 1, workerSessionId, status: "safe" };
    },
    projectManagement(identity, projectId) {
      return { schemaVersion: 1, project: { id: projectId }, actions: {} };
    },
    workerSessionCommand(identity, workerSessionId, command, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      return { schemaVersion: 1, requestId: input.requestId, kind: `worker_session_${command}`, status: "completed", entityResult: { workerSessionId } };
    },
    projectCommand(identity, projectId, command, input, revalidate) {
      assert.equal(revalidate().deviceId, identity.deviceId);
      return { schemaVersion: 1, requestId: input.requestId, kind: `project_${command}`, status: "completed", entityResult: { projectId } };
    }
  } });
  const remoteAgent = new https.Agent({ keepAlive: true });
  let admin;
  try {
    const keyPath = join(f.dir, "key.pem"), certPath = join(f.dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
      "-out", certPath, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    const cert = await readFile(certPath);
    const address = await gateway.start({ key: await readFile(keyPath), cert });
    admin = http.createServer((req, res) => void (
      req.url.startsWith("/client/") ? gateway.handle(req, res) : gateway.handleAdmin(req, res)
    ));
    await new Promise(resolve => admin.listen(0, "127.0.0.1", resolve));
    const call = (path, { local = false, method = "GET", token, value, headers = {} } = {}) => new Promise((resolve, reject) => {
      const req = (local ? http : https).request({ host: "127.0.0.1", servername: "localhost",
        port: local ? admin.address().port : address.port, path, method, ca: cert, agent: local ? false : remoteAgent,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
          ...(value ? { "content-type": "application/json" } : {}) } }, res => {
        const chunks = [];
        res.on("data", chunk => { chunks.push(chunk); });
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          const json = /^application\/json/.test(res.headers["content-type"] ?? "");
          resolve({ status: res.statusCode, headers: res.headers, raw, body: json && raw.length ? JSON.parse(raw.toString("utf8")) : null });
        });
      });
      req.on("error", reject);
      req.end(value ? JSON.stringify(value) : undefined);
    });
    assert.equal((await call("/internal/client-devices", { local: true })).status, 403);
    const token = f.authority.adminToken;
    const relayIdentity = await call("/client/v1/me", { local: true, token });
    for (const action of ["backend-check", "backend-start", "backend-upgrade", "backend-upgrade-watch", "backend-upgrade-cancel", "backend-upgrade-force"]) {
      const path = "/internal/client-devices/" + action;
      for (const headers of [{}, { "x-corptie-local-client": "desktop", "x-corptie-host-key": "other" },
        { "x-corptie-local-client": "desktop", "x-corptie-relay-cloud-device-id": "cloud" }]) {
        assert.equal((await call(path, { local: true, token, headers, method: "POST", value: {} })).status, 403);
      }
    }
    assert.equal(relayIdentity.status, 200);
    assert.equal(relayIdentity.body.deviceId, "cloud-relay-connector");
    assert.equal((await call("/client/v1/me", { token })).status, 401);
    assert.equal((await call("/internal/client-devices", { local: true, token, headers: { origin: "https://evil.test" } })).status, 403);
    const invitation = (await call("/internal/client-devices/invite", { local: true, token, method: "POST" })).body;
    const claim = (await call("/client/v1/pairing/claim", { method: "POST", value: { ...invitation, name: "iPad" } })).body;
    assert.equal((await call("/client/v1/pairing/exchange", { method: "POST", value: claim })).status, 403);
    await call("/internal/client-devices/approve", { local: true, token, method: "POST", value: { pairingId: invitation.pairingId, approved: true } });
    const creds = (await call("/client/v1/pairing/exchange", { method: "POST", value: claim })).body;
    const engineRoute = "/client/v1/provider-settings/engines";
    const quotaRoute = "/client/v1/provider-settings/quotas";
    assert.equal((await call(engineRoute)).status, 401);
    const paired = { token: creds.accessToken };
    const binding = { ...paired, method: "POST", value: deviceProofFor(creds.serverId)("bind", creds.deviceId),
      headers: { "X-Corptie-Device-Icon": "ipad" } };
    assert.equal((await call("/client/v1/device-identity", { ...binding, token: "invalid" })).status, 401);
    assert.equal(f.authority.list().devices[0].deviceIcon, undefined);
    assert.equal((await call("/client/v1/device-identity", binding)).body.bound, true);
    const inventory = await call("/internal/client-devices", { local: true, token });
    assert.equal(inventory.body.devices.find(device => device.id === creds.deviceId).deviceIcon, "ipad");
    const usageRoute = "/client/v1/provider-settings/token-usage/";
    assert.equal((await call(usageRoute + "7")).status, 401);
    assert.equal((await call(usageRoute + "7", { local: true, token })).status, 403);
    assert.equal((await call(usageRoute + "7?target=other", paired)).status, 403);
    assert.ok((await call(usageRoute + "31", paired)).status >= 400);
    assert.ok((await call(usageRoute + "7", { ...paired, method: "POST" })).status >= 400);
    const stats = await call(usageRoute + "7", paired);
    assert.equal(stats.status, 200);
    assert.equal(stats.headers["cache-control"], "no-store");
    assert.deepEqual(stats.body, { schemaVersion: 1, serverId: creds.serverId, days: 7, status: "ready", buckets: [] });
    const localStats = await call(usageRoute + "1", { local: true, token, headers: { "X-Corptie-Local-Client": "desktop" } });
    assert.equal(localStats.status, 200);
    assert.deepEqual(f.usageRequests, [7, 1]);
    const settingsRolePath = "/client/v1/settings/roles/agent:demo";
    assert.equal((await call(settingsRolePath)).status, 401);
    assert.equal((await call(settingsRolePath, { local: true, token })).status, 403);
    assert.equal((await call(settingsRolePath + "?raw=1", paired)).status, 403);
    assert.equal((await call(settingsRolePath, { ...paired, method: "DELETE" })).status, 405);
    const role = await call(settingsRolePath, paired);
    assert.deepEqual(role.body, { schemaVersion: 1, value: { path: ["roles", "agent:demo"], roleId: null } });
    assert.equal(role.headers["cache-control"], "no-store");
    const memory = await call("/client/v1/settings/memory?roleId=agent%3Ademo", paired);
    assert.equal(memory.body.value.roleId, "agent:demo");
    const botUpdate = { ...paired, method: "POST", value: { enabled: true } };
    gateway.resourceWritesAllowed = false;
    assert.equal((await call("/client/v1/settings/gateway/bot1", botUpdate)).status, 403);
    assert.equal((await call("/client/v1/capabilities", paired)).body.inspectorWrite, false);
    gateway.resourceWritesAllowed = true;
    const bot = await call("/client/v1/settings/gateway/bot1", botUpdate);
    assert.equal(bot.body.value.deviceId, creds.deviceId);
    assert.deepEqual(bot.body.value.path, ["gateway", "bot1"]);
    const engines = await call(engineRoute, paired);
    assert.equal(engines.status, 200);
    assert.equal(engines.body.serverId, f.authority.state.serverId);
    const target = { serverId: engines.body.serverId };
    assert.equal((await call(engineRoute, { ...paired, method: "PUT", value: target })).status, 200);
    assert.equal((await call(quotaRoute, paired)).status, 200);
    assert.equal((await call(quotaRoute + "/refresh", { ...paired, method: "POST", value: target })).body.refresh, true);
    assert.equal((await call(quotaRoute + "/refresh", { ...paired, method: "POST", value: { serverId: "other" } })).status, 409);
    const providerRoute = "/client/v1/provider-settings/task-creation";
    assert.equal((await call(providerRoute)).status, 401);
    assert.equal((await call(providerRoute, { method: "PUT", value: {} })).status, 401);
    const providerRead = await call(`${providerRoute}?providerId=provider%3Ab`, { token: creds.accessToken });
    assert.equal(providerRead.status, 200);
    assert.equal(providerRead.body.selectedProviderId, "provider:b");
    assert.equal((await call(`${providerRoute}?unsafe=1`, { token: creds.accessToken })).status, 400);
    assert.equal((await call(`${providerRoute}?providerId=a&providerId=b`, { token: creds.accessToken })).status, 400);
    const values = { revision: "v1", permissions: { sandbox: "read-only", approvalPolicy: "on-request" },
      permissionOverrides: {}, value: { providerId: "provider:b", model: "model:new", reasoningLevel: "high" } };
    const save = value => call(providerRoute, { ...paired, method: "PUT", value });
    assert.equal((await save(values)).status, 409);
    assert.equal((await save({ ...values, serverId: "other" })).status, 409);
    gateway.sessionAPI.settingsReady = () => false;
    assert.equal((await save({ ...values, ...target })).status, 503);
    gateway.sessionAPI.settingsReady = () => true;
    gateway.resourceWritesAllowed = false;
    assert.equal((await save({ ...values, ...target })).status, 403);
    assert.equal((await call(providerRoute, paired)).body.readOnly, true);
    gateway.resourceWritesAllowed = true;
    assert.equal((await save({ ...values, ...target })).status, 200);
    assert.deepEqual(providerWrites, [values]);
    const budget = "/client/v1/settings/verification-budget";
    const before = { enabled: false, limit: 3 };
    gateway.verificationBudgetService = { defaults: () => before,
      setDefault: (limit, options) => { assert.deepEqual(options.before, before); return { limit, enabled: options.enabled }; } };
    assert.deepEqual((await call(budget, paired)).body, { ...target, ...before, readOnly: false });
    assert.equal((await call(budget, { ...paired, method: "POST", value: { ...target, limit: 7 } })).status, 400);
    const updated = await call(budget, { ...paired, method: "POST", value: { ...target, before, limit: 7, enabled: false } });
    assert.deepEqual(updated.body, { ...target, limit: 7, enabled: false, readOnly: false });
    gateway.verificationBudgetService = null;
    gateway.sessionAPI.foundationSettings = { read: canEditAPI => ({ canEditAPI, revision: "v1" }) };
    const model = "/client/v1/provider-settings/foundation-model";
    assert.equal((await call(model, paired)).body.canEditAPI, true);
    assert.equal((await call(model, { ...paired, method: "PUT", value: { serverId: "other" } })).status, 409);
    const deleteOptions = { local: true, token, method: "POST", value: { deviceId: creds.deviceId } };
    assert.equal((await call("/internal/client-devices/delete", { ...deleteOptions, token: undefined })).status, 403);
    assert.equal((await call("/internal/client-devices/delete", { ...deleteOptions, headers: { origin: "https://evil.test" } })).status, 403);
    assert.equal((await call("/internal/client-devices/delete", deleteOptions)).status, 409);
    gateway.cloudHostID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const plain = await call("/client/v1/me", { token: creds.accessToken });
    assert.equal(plain.body.deviceId, creds.deviceId);
    assert.equal(plain.body.cloudHostID, undefined);
    assert.equal(plain.body.hostCertificate, undefined);
    const routeHeaders = { "x-corptie-route-info": "1" };
    assert.equal((await call("/client/v1/me", { headers: routeHeaders })).status, 401);
    const route = await call("/client/v1/me", { token: creds.accessToken, headers: routeHeaders });
    assert.equal(route.body.serverId, f.authority.state.serverId);
    assert.equal(route.body.cloudHostID, gateway.cloudHostID);
    assert.equal(route.body.hostCertificate, gateway.certificate ?? null);
    const reliableRoute = "/client/v1/sessions/session%3Aone/message-deliveries";
    assert.equal((await call(reliableRoute, { method: "POST", value: {} })).status, 401);
    const reliable = await call(reliableRoute, { token: creds.accessToken, method: "POST",
      value: { schemaVersion: 1, requestId: "reliable_tls_request", createdAt: new Date().toISOString(), text: "hello" } });
    assert.equal(reliable.status, 202);
    assert.equal(reliable.body.status, "accepted");
    assert.equal(reliableCalls.length, 1);
    assert.equal((await call(`${reliableRoute}?unsafe=1`, { token: creds.accessToken, method: "POST", value: {} })).status, 403);
    assert.equal((await call("/client/v1/projects?limit=1")).status, 401);
    for (const kind of ["projects", "worker-sessions", "sessions"]) {
      const page = await call(`/client/v1/${kind}?limit=1`, { token: creds.accessToken });
      assert.equal(page.status, 200);
      assert.equal(page.body.items[0].id, kind === "worker-sessions" ? "workerSessions:one" : `${kind}:one`);
      assert.equal((await call(`/client/v1/${kind}`, { method: "POST", token: creds.accessToken, value: {} })).status, 404);
    }
    const avatarRoute = "/client/v1/projects/work%3Aone/avatar";
    assert.equal((await call(avatarRoute)).status, 401);
    const avatar = await call(avatarRoute, { token: creds.accessToken });
    assert.equal(avatar.status, 200);
    assert.equal(avatar.headers["content-type"], "image/png");
    assert.equal(avatar.headers["x-content-type-options"], "nosniff");
    assert.equal(avatar.raw.toString("hex"), "89504e470d0a1a0a");
    assert.equal((await call(avatarRoute, { token: creds.accessToken, headers: { "if-none-match": '"8-1"' } })).status, 304);
    assert.equal((await call("/client/v1/projects/work%3Atwo/avatar", { token: creds.accessToken })).status, 404);
    assert.equal((await call(`${avatarRoute}?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(avatarRoute, { token: creds.accessToken, method: "POST", value: {} })).status, 404);
    for (const path of ["/settings", "/state/snapshot", "/internal/client-devices", "/sessions/x/messages",
      "/client/v1/sessions/session%3Atest/user-message-navigation"]) {
      assert.equal((await call(path, { token: creds.accessToken })).status, 404);
    }
    assert.equal((await call("/client/v1/me", { token: creds.accessToken, headers: { "x-corptie-agent-id": "a" } })).status, 403);
    const messagesPath = "/client/v1/sessions/session%3Atest/messages";
    const composerPath = "/client/v1/sessions/session%3Atest/composer";
    assert.equal((await call(composerPath)).status, 401);
    assert.equal((await call(composerPath, { token: creds.accessToken })).body.currentModel, "current");
    assert.equal((await call(composerPath, { token: creds.accessToken, method: "POST", value: { model: "new" } })).body.currentModel, "new");
    assert.equal((await call(composerPath, { token: creds.accessToken, method: "DELETE" })).status, 404);
    assert.equal((await call("/client/v1/me", { token: creds.accessToken })).body.permissions, undefined);
    assert.equal((await call("/client/v1/control/agents", { token: creds.accessToken })).status, 200);
    assert.equal((await call("/client/v1/capabilities", { token: creds.accessToken })).body.controlRead, true);
    assert.equal((await call(messagesPath, { token: creds.accessToken })).status, 200);
    const inspectorPath = "/client/v1/sessions/session%3Atest/inspector";
    const historyPath = "/client/v1/sessions/logical%3Atest/coordination-history";
    assert.equal((await call(historyPath)).status, 401);
    assert.deepEqual((await call(historyPath, { token: creds.accessToken })).body,
      { shadowRole: "request", requestStatus: "running", turns: [{ turnId: "native:one", status: "running" }] });
    assert.equal((await call(historyPath + "?owner=other", { token: creds.accessToken })).status, 403);
    assert.equal((await call(inspectorPath)).status, 401);
    const inspector = await call(inspectorPath, { token: creds.accessToken });
    assert.equal(inspector.status, 200);
    assert.equal(inspector.body.sessionId, "session:test");
    assert.equal((await call(`${inspectorPath}?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call("/client/v1/sessions/%ZZ/inspector", { token: creds.accessToken })).status, 400);
    const approvalPath = "/client/v1/sessions/session%3Atest/approval";
    const approvalInput = { itemId: "approval:one", optionId: "allow" };
    assert.equal((await call(approvalPath, { method: "POST", value: approvalInput })).status, 401);
    const approvalResult = await call(approvalPath, { method: "POST", token: creds.accessToken, value: approvalInput });
    assert.equal(approvalResult.status, 202);
    assert.equal(approvalResult.body.status, "submitted");
    assert.deepEqual(approvalCalls, [{ sessionId: "session:test", input: approvalInput }]);
    assert.equal((await call(approvalPath, { token: creds.accessToken })).status, 404);
    for (const kind of ["automations", "repositories", "agents", "skills"]) {
      assert.equal((await call(`/client/v1/control/${kind}?limit=1`, { token: creds.accessToken })).body.items[0].id, `${kind}:one`);
      assert.equal((await call(`/client/v1/control/${kind}`, { method: "POST", token: creds.accessToken, value: {} })).status, 404);
    }
    assert.equal((await call("/client/v1/control/repositories/repo%3Aone", { token: creds.accessToken })).body.repository.id, "repo:one");
    assert.equal((await call("/client/v1/capabilities", { token: creds.accessToken })).body.controlRead, true);
    assert.equal((await call("/client/v1/capabilities", { token: creds.accessToken })).body.controlWrite, true);
    assert.equal((await call("/client/v1/worktrees/repositories/repo%3Aone", { token: creds.accessToken })).status, 200);
    const list = "/client/v1/worktrees/repositories";
    assert.equal((await call(list)).status, 401);
    assert.deepEqual((await call(list, {token:creds.accessToken})).body.repositories, [{id:"repo:one"}]);
    const diffPath = list + "/repo%3Aone/worktrees/tree%3Aone/diff";
    assert.equal((await call(diffPath)).status, 401);
    assert.deepEqual((await call(diffPath + "?path=folder%2Fa%2Bb", {token:creds.accessToken})).body,
      {repositoryId:"repo:one", worktreeId:"tree:one", path:"folder/a+b"});
    assert.equal((await call(diffPath + "?path=a&path=b", {token:creds.accessToken})).status, 403);
    const localPath = "/client/v1/worktrees/repositories/repo%3Aone/worktrees/tree%3Aone/local-state";
    assert.equal((await call(localPath)).status, 401);
    assert.equal((await call(localPath, { token: creds.accessToken })).body.state, "missing");
    const repairedLocal = await call(localPath, { token: creds.accessToken, method: "POST", value: {} });
    assert.equal(repairedLocal.body.state, "ready");
    assert.equal(repairedLocal.body.worktreeId, "tree:one");
    assert.equal((await call(localPath, { token: creds.accessToken, method: "DELETE" })).status, 404);
    const branchPath = "/client/v1/worktrees/repositories/repo%3Aone/branches";
    gateway.worktreeAPI.branches = async (repositoryId, target) => ({ repositoryId, target });
    assert.equal((await call(branchPath)).status, 401);
    assert.deepEqual((await call(branchPath + "?comparisonTarget=release", { token: creds.accessToken })).body,
      { repositoryId: "repo:one", target: "release" });
    assert.equal((await call(branchPath + "?unexpected=1", { token: creds.accessToken })).status, 403);
    gateway.worktreeAPI.branchAction = async (repositoryId, input) => ({ repositoryId, action: input.action });
    const cleanup = { method: "POST", value: { action: "delete_merged" } };
    assert.equal((await call(branchPath, cleanup)).status, 401);
    gateway.resourceWritesAllowed = false;
    assert.equal((await call(branchPath, { ...cleanup, token: creds.accessToken })).status, 403);
    gateway.resourceWritesAllowed = true;
    assert.deepEqual((await call(branchPath, { ...cleanup, token: creds.accessToken })).body,
      { repositoryId: "repo:one", action: "delete_merged" });
    const candidatePath = "/client/v1/worktrees/repositories/repo%3Aone/integration-candidates";
    const candidate = await call(candidatePath, { token: creds.accessToken, method: "POST", value: {} });
    assert.equal(candidate.status, 200);
    assert.equal(candidate.body.candidate.id, "candidate:one");
    const repositoryJobsPath = "/client/v1/worktrees/repositories/repo%3Aone/integration-jobs";
    assert.equal((await call(repositoryJobsPath, { token: creds.accessToken })).status, 404);
    const workerSessionScope = { version: 1, rootWorkerSessionId: "session:one", action: "sync_main",
      expectedHierarchyRevision: 2, expectedBindingRevision: 3 };
    const startedJob = await call(repositoryJobsPath, {
      token: creds.accessToken, method: "POST", value: { idempotencyKey: "start:one", workerSessionScope, syncStrategy: "merge" }
    });
    assert.equal(startedJob.status, 202);
    assert.equal(startedJob.body.job.id, "job:started");
    assert.deepEqual(startedJob.body.job.input.workerSessionScope, workerSessionScope);
    assert.equal(startedJob.body.job.input.syncStrategy, "merge");
    gateway.worktreeAPI.startCandidate = async () => {
      throw Object.assign(new Error("Resolve blocking Worktree risks."), {
        code: "PREFLIGHT_RISKS_UNRESOLVED",
        statusCode: 409,
        retryable: false
      });
    };
    const blockedStart = await call(repositoryJobsPath, {
      token: creds.accessToken, method: "POST", value: { idempotencyKey: "start:blocked" }
    });
    assert.deepEqual(blockedStart.body, {
      code: "PREFLIGHT_RISKS_UNRESOLVED",
      error: "Resolve blocking Worktree risks.",
      retryable: false
    });
    assert.equal(blockedStart.status, 409);
    gateway.worktreeAPI.startCandidate = async () => {
      throw Object.assign(new Error("busy"),{code:"TASK_HIERARCHY_BUSY",statusCode:409,
        diagnosis:{workerSessionId:"session:one",reason:"UNSETTLED_DELIVERY",rawPayload:"secret"},
        busyContext:{sessionTitle:"Busy Session",reason:"UNSETTLED_DELIVERY",count:3,rawPayload:"secret"}});
    };
    const busyStart=await call(repositoryJobsPath,{token:creds.accessToken,method:"POST",value:{idempotencyKey:"start:busy"}});
    assert.equal(busyStart.status,409);
    assert.deepEqual(busyStart.body.busyContext,{sessionTitle:"Busy Session",reason:"UNSETTLED_DELIVERY",count:3});
    assert.deepEqual(busyStart.body.diagnosis, { workerSessionId: "session:one", reason: "UNSETTLED_DELIVERY" });
    gateway.worktreeAPI.startCandidate = async () => {
      throw Object.assign(new Error("Review new changes"), { code: "PLAN_REFRESH_REQUIRED", statusCode: 409,
        candidate: { id: "candidate:two" }, diff: { added: ["feature"] } });
    };
    const refresh = await call(repositoryJobsPath, { token: creds.accessToken, method: "POST",
      value: { idempotencyKey: "start:refresh" } });
    assert.equal(refresh.status, 409);
    assert.equal(refresh.body.candidate.id, "candidate:two");
    assert.deepEqual(refresh.body.diff, { added: ["feature"] });
    gateway.worktreeAPI.startCandidate=async()=>{throw Object.assign(new Error("private"),{statusCode:500,
      busyContext:{sessionTitle:"secret",reason:"UNSETTLED_DELIVERY"}});};
    const internal=await call(repositoryJobsPath,{token:creds.accessToken,method:"POST",value:{idempotencyKey:"start:internal"}});
    assert.equal(internal.status,500);
    assert.equal(internal.body.busyContext,undefined);
    const fullGitError = "Git failed\n" + "diagnostic\n".repeat(2_000) + "password=private-value\nFINAL_GIT_DETAIL";
    gateway.worktreeAPI.startCandidate = async () => { throw Object.assign(new Error(fullGitError), {
      code: "GIT_FAILED", statusCode: 500
    }); };
    const fullFailure = await call(repositoryJobsPath, { token: creds.accessToken, method: "POST", value: {} });
    assert.equal(fullFailure.status, 500);
    assert.match(fullFailure.body.error, /FINAL_GIT_DETAIL/);
    assert.doesNotMatch(fullFailure.body.error, /private-value/);
    const deniedFailure = await call(repositoryJobsPath, { method: "POST", value: {} });
    assert.equal(deniedFailure.status, 401);
    assert.doesNotMatch(JSON.stringify(deniedFailure.body), /FINAL_GIT_DETAIL/);

    assert.equal((await call(messagesPath, { token: creds.accessToken })).body.sessionId, "session:test");
    const readReceiptPath = "/client/v1/sessions/session%3Atest/read-receipt";
    assert.equal((await call(readReceiptPath, { method: "POST", value: { throughSequence: 7 } })).status, 401);
    const acknowledged = await call(readReceiptPath, { token: creds.accessToken, method: "POST", value: { throughSequence: 7 } });
    assert.equal(acknowledged.status, 200);
    assert.equal(acknowledged.body.lastReadMessageSequence, 7);
    assert.equal((await call(readReceiptPath, { token: creds.accessToken })).status, 404);
    assert.equal((await call(`${readReceiptPath}?x=1`, { token: creds.accessToken, method: "POST", value: { throughSequence: 7 } })).status, 403);
    const imagePath = "/client/v1/sessions/session%3Atest/images?path=chat-resources%2Fsession%2Fa.png";
    assert.equal((await call(imagePath)).status, 401);
    const image = await call(imagePath, { token: creds.accessToken });
    assert.equal(image.status, 200);
    assert.equal(image.headers["content-type"], "image/png");
    assert.equal(image.headers["x-content-type-options"], "nosniff");
    assert.equal(image.raw.toString(), "png-bytes");
    const resourcePath = "/client/v1/sessions/session%3Atest/resources?itemId=message%3Aone&path=%2Ftmp%2Flatency.csv";
    assert.equal((await call(resourcePath)).status, 401);
    const resource = await call(resourcePath, { token: creds.accessToken });
    assert.equal(resource.status, 200);
    assert.equal(resource.raw.toString(), "csv-bytes");
    assert.equal(resource.headers["cache-control"], "no-store");
    assert.equal(resource.headers["x-content-type-options"], "nosniff");
    assert.match(resource.headers["content-disposition"], /latency.csv/);
    assert.equal((await call("/client/v1/sessions/session%3Atest/images?path=other.png", { token: creds.accessToken })).status, 404);
    // Query strings are only tolerated on GET; other verbs never reach the route.
    assert.equal((await call(imagePath, { token: creds.accessToken, method: "POST", value: {} })).status, 403);
    assert.equal((await call("/client/v1/sessions/session%3Atest/images", { token: creds.accessToken, method: "DELETE" })).status, 404);
    const usagePath = "/client/v1/sessions/session%3Atest/usage";
    assert.equal((await call(usagePath)).status, 401);
    const usage = await call(usagePath, { token: creds.accessToken });
    assert.equal(usage.status, 200);
    assert.equal(usage.body.context.usedTokens, 10);
    assert.equal((await call(`${usagePath}?freshAccount=1`, { token: creds.accessToken })).status, 200);
    assert.deepEqual(usageReads, [{ freshAccount: false }, { freshAccount: true }]);
    assert.equal((await call(`${usagePath}?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(`${usagePath}?freshAccount=0`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(`${usagePath}?freshAccount=1&freshAccount=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(usagePath, { token: creds.accessToken, method: "POST", value: {} })).status, 404);
    const commandsPath = "/client/v1/sessions/session%3Atest/conversation-commands";
    assert.equal((await call(commandsPath, { token: creds.accessToken })).body.commands[0].name, "goal");
    const commandInput = { requestId: "command_123", name: "goal", arguments: "test" };
    assert.equal((await call(commandsPath, { token: creds.accessToken, method: "POST", value: commandInput })).body.status, "completed");
    assert.equal((await call("/internal/client-devices/permissions", { local: true, token, method: "POST",
      value: { deviceId: creds.deviceId, permissions: [] } })).status, 404);
    const createPath = "/client/v1/sessions/session%3Atest/worker-sessions";
    const recoveryPath = "/client/v1/sessions/session%3Atest/session-startup";
    assert.equal((await call(`${recoveryPath}?workerSessionId=session%3Afailed`)).status, 401);
    assert.equal((await call(`${recoveryPath}?workerSessionId=session%3Afailed`, { token: creds.accessToken })).body.status, "failed");
    assert.equal((await call(recoveryPath, { token: creds.accessToken, method: "POST",
      value: { workerSessionId: "session:failed", startupOperationId: "startup:failed" } })).status, 200);
    assert.equal((await call(recoveryPath, { token: creds.accessToken, method: "POST",
      value: { workerSessionId: "session:failed", providerId: "forged" } })).status, 400);
    const newChatPath = "/client/v1/chats/create";
    assert.equal((await call(newChatPath)).status, 401);
    assert.equal((await call(newChatPath, { token: creds.accessToken })).body.schemaVersion, 1);
    const newChat = await call(newChatPath, { token: creds.accessToken, method: "POST",
      value: { requestId: "chat_create_1", title: "Chat", agentId: "agent:test", providerId: "provider:a" } });
    assert.equal(newChat.status, 200);
    assert.equal(newChat.body.entityResult.sessionId, "session:new");
    const creationHeaders = { accept: "application/json; profile=corptie-creation" };
    const chatResult = await call(newChatPath, { token: creds.accessToken, method: "POST", headers: creationHeaders,
      value: { requestId: "chat_create_2", title: "Chat", agentId: "agent:test", providerId: "provider:a" } });
    assert.equal(chatResult.status, 200);
    assert.equal(chatResult.body.receipt.entityResult.sessionId, "session:new");
    assert.equal(chatResult.body.session, null);
    assert.equal((await call(`${newChatPath}?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(newChatPath, { token: creds.accessToken, method: "DELETE" })).status, 404);
    const newProjectPath = "/client/v1/projects/create";
    const browsePath = "/client/v1/projects/browse-directory";
    assert.equal((await call(browsePath, { method: "POST", value: {} })).status, 401);
    const settingsPath = "/client/v1/settings/project-directories";
    assert.equal((await call(settingsPath)).status, 401);
    const settings = await call(settingsPath, { method: "POST", token: creds.accessToken, value: { roots: [f.dir] } });
    assert.equal(settings.status, 200);
    assert.deepEqual((await call(settingsPath, { token: creds.accessToken })).body.roots, settings.body.roots);
    const browse = await call(browsePath, { method: "POST", token: creds.accessToken, value: {} });
    assert.equal(browse.status, 200);
    assert.ok(browse.body.directories.includes("auth"));
    assert.equal(browse.body.parent, dirname(settings.body.roots[0]));
    assert.equal((await call(newProjectPath)).status, 401);
    assert.equal((await call(newProjectPath, { token: creds.accessToken })).body.agents[0].id, "agent:test");
    const newProject = await call(newProjectPath, { token: creds.accessToken, method: "POST", value: { requestId: "project_create_1", name: "Project" } });
    assert.equal(newProject.status, 202);
    assert.equal(newProject.body.kind, "project_create");
    const createWithBranch = { token: creds.accessToken, method: "POST", headers: creationHeaders,
      value: { requestId: "project_create_2", name: "Project",
        maintenance: { mode: "local", branch: "release", expectedHead: "abc" } } };
    gateway.resourceWritesAllowed = false;
    assert.equal((await call(newProjectPath, createWithBranch)).status, 403);
    assert.equal(projectCreations.length, 1);
    gateway.resourceWritesAllowed = true;
    const projectResult = await call(newProjectPath, createWithBranch);
    assert.equal(projectCreations.length, 2);
    assert.deepEqual(projectCreations[1], createWithBranch.value);
    assert.equal(projectResult.status, 201);
    assert.deepEqual(projectResult.body.project, { id: "project:new", name: "Project" });
    assert.equal(projectResult.body.receipt.requestId, "project_create_2");
    assert.equal((await call(`${newProjectPath}?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(newProjectPath, { token: creds.accessToken, method: "DELETE" })).status, 404);
    const createInput = { requestId: "create_123", title: "Task" };
    const queuePath = "/client/v1/sessions/session%3Atest/message-queue";
    assert.equal((await call(queuePath)).status, 401);
    assert.equal((await call(queuePath, {method:"POST",value:{paused:true}})).status, 401);
    assert.equal((await call(queuePath + "?raw=true", { token:creds.accessToken })).status, 403);
    assert.deepEqual((await call(queuePath + "?after=session%3A40", { token:creds.accessToken })).body,
      {sessionId:"session:test",after:"session:40"});
    assert.deepEqual((await call(queuePath, { method:"POST", token:creds.accessToken, value:{paused:true,generation:0} })).body,
      {sessionId:"session:test",paused:true});
    const cancelPath = "/client/v1/sessions/session%3Atest/cancel-queued-message";
    // Route coverage is independent of the production burst-limit test.
    assert.equal((await call(cancelPath, { method: "POST", value: {} })).status, 401);
    assert.equal((await call(cancelPath, { token: creds.accessToken })).status, 404);
    const cancelled = await call(cancelPath, { token: creds.accessToken, method: "POST",
      value: { operationId: "operation:queued" } });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, "cancelled");
    const created = await call(createPath, { token: creds.accessToken, method: "POST", value: createInput });
    assert.equal(created.status, 202);
    assert.equal(created.body.kind, "create_worker_session");
    assert.equal(created.body.sessionId, "session:test");
    const choices = await call(`${createPath}?providerId=provider%3Atest`, { token: creds.accessToken });
    assert.equal(choices.status, 200);
    assert.equal(choices.body.providerId, "provider:test");
    assert.equal((await call(`${createPath}?project=other`, { token: creds.accessToken, method: "POST", value: createInput })).status, 403);
    // Pairing approval exposes every client feature supported by the server.
    assert.equal((await call("/client/v1/search?q=history")).status, 401);
    assert.equal((await call("/client/v1/search?q=history", { token: creds.accessToken })).body.query, "history");
    assert.equal((await call("/client/v1/search", { token: creds.accessToken, method: "POST", value: {} })).status, 404);
    const operationPath = "/client/v1/worker-session-deletion-operations/operation%3Aone";
    assert.equal((await call("/client/v1/task-deletion-operations/operation%3Aone", { token: creds.accessToken })).status, 404);
    assert.equal((await call(operationPath)).status, 401);
    assert.equal((await call(operationPath, { token: creds.accessToken })).body.notification.id, "operation:one");
    assert.equal((await call(operationPath, { token: creds.accessToken, method: "POST", value: {} })).status, 404);
    assert.equal((await call(operationPath + "?unsafe=1", { token: creds.accessToken })).status, 403);
    const workerSessionPath = "/client/v1/worker-sessions/session%3Aone";
    const projectPath = "/client/v1/projects/work%3Aone";
    const capabilities = (await call("/client/v1/capabilities", { token: creds.accessToken })).body;
    assert.equal(capabilities.workerSessionManagement, true);
    assert.equal(capabilities.projectManagement, true);
    assert.equal(capabilities.inspectorWrite, true);
    assert.equal((await call(`${workerSessionPath}/management`, { token: creds.accessToken })).body.workerSession.id, "session:one");
    assert.equal((await call(`${workerSessionPath}/deletion`, { token: creds.accessToken })).body.status, "safe");
    assert.equal((await call(`${workerSessionPath}/management?x=1`, { token: creds.accessToken })).status, 403);
    assert.equal((await call(`${workerSessionPath}/management`, { token: creds.accessToken, method: "POST", value: {} })).status, 404);
    assert.equal((await call(`${workerSessionPath}/archive`, { token: creds.accessToken })).status, 404);
    assert.equal((await call(`${workerSessionPath}/complete`, { token: creds.accessToken, method: "POST", value: { requestId: "complete_123" } })).status, 404);
    const archived = await call(`${workerSessionPath}/archive`, { token: creds.accessToken, method: "POST", value: { requestId: "archive_123", archived: true } });
    assert.equal(archived.status, 202);
    assert.equal(archived.body.kind, "worker_session_archive");
    assert.deepEqual(archived.body.entityResult, { workerSessionId: "session:one" });
    assert.equal((await call(`${workerSessionPath}/delete`, { token: creds.accessToken, method: "POST", value: { requestId: "delete_1234", mode: "safe" } })).body.kind, "worker_session_delete");
    assert.equal((await call(`${projectPath}/management`, { token: creds.accessToken })).body.project.id, "work:one");
    const projectUpdate = await call(`${projectPath}/update`, { token: creds.accessToken, method: "POST", value: { requestId: "update_work1", name: "New" } });
    assert.equal(projectUpdate.status, 202, JSON.stringify(projectUpdate.body));
    assert.equal(projectUpdate.body.kind, "project_update");
    assert.equal((await call(`${projectPath}/deletion`, { token: creds.accessToken })).status, 404);
    const sent = await call(messagesPath, { token: creds.accessToken, method: "POST", value: { requestId: "request_123", text: "test" } });
    assert.equal(sent.status, 202);
    assert.equal(sent.body.kind, "send");
    assert.equal((await call("/client/v1/sessions/session%3Atest/stop", { token: creds.accessToken, method: "POST", value: { requestId: "stop_12345" } })).body.kind, "stop");
    const syncReceipt = await call("/client/v1/commands/request_123?protocol=session-sync-v1", { token: creds.accessToken });
    assert.equal(syncReceipt.status, 200);
    assert.equal(syncReceipt.body.requestId, "request_123");
    assert.equal(syncReceipt.body.lookupKey, "0615dc2be09b02eece14c810f0e94ab1f0b601850c6d12c1ea9bb02ba82f6082");
    assert.equal((await call("/client/v1/commands/request_123?protocol=other", { token: creds.accessToken })).status, 403);
    assert.equal((await call("/client/v1/commands/request_123", { token: creds.accessToken })).body.requestId, "request_123");
    assert.equal((await call("/client/v1/events")).status, 401);
    const stream = await new Promise((resolve, reject) => {
      const req = https.get({ host: "127.0.0.1", servername: "localhost", port: address.port,
        path: "/client/v1/events", ca: cert, agent: false,
        headers: { authorization: `Bearer ${creds.accessToken}` } }, res => {
        res.once("data", chunk => {
          assert.match(chunk.toString(), /event: reset/);
          resolve(res);
        });
      });
      req.on("error", reject);
      req.setTimeout(3000, () => req.destroy(new Error("stream timeout")));
    });
    const pairedDevice = () => gateway.deviceInventory().devices.find(device => device.id === creds.deviceId);
    assert.equal(pairedDevice().activeRoute, "lan");
    const update = new Promise(resolve => stream.once("data", chunk => resolve(chunk.toString())));
    gateway.events.invalidate({ sessionId: "session:test", inventory: true }); gateway.events.flush();
    assert.match(await update, /session:test/);
    const streamClosed = new Promise(resolve => stream.once("close", resolve));
    const authenticatedSockets = [...gateway.sockets].filter(([, owner]) => owner === creds.deviceId).map(([socket]) => socket);
    assert.ok(authenticatedSockets.length > 0);
    // Keep authorization revocation independent of this fixture's command budget.
    await call("/internal/client-devices/revoke", { local: true, token, method: "POST", value: { deviceId: creds.deviceId } });
    assert.ok(authenticatedSockets.every(socket => socket.destroyed));
    await streamClosed;
    assert.equal(pairedDevice().activeRoute, undefined);
    remoteAgent.destroy();
    // Isolate revoked-token authentication from the read budget consumed above.
    assert.equal((await call("/client/v1/me", { token: creds.accessToken })).status, 401);
    assert.equal((await call(usageRoute + "7", paired)).status, 401);
    assert.deepEqual(f.usageRequests, [7, 1]);
    // This route-boundary fixture exercises more than a minute's command
    // budget; deletion assertions are independent of the limiter test.
    assert.equal((await call("/internal/client-devices/delete", deleteOptions)).status, 200);
    assert.equal(f.authority.list().devices.some(device => device.id === creds.deviceId), false);
  } finally {
    remoteAgent.destroy();
    await gateway.close();
    if (admin) await new Promise(resolve => admin.close(resolve));
    await f.close();
  }
});

test("refresh token rotation grace period allows replaying previous refresh token during grace window", async () => {
  const f = await fixture();
  try {
    const invite = f.authority.invite();
    const claim = f.authority.claim({ ...invite, name: "iPad Grace" });
    f.authority.approve(invite.pairingId, true);
    const initial = await f.authority.exchange(claim);

    // First rotation
    const firstRotation = await f.authority.refresh(initial);
    assert.ok(firstRotation.accessToken);
    assert.notEqual(firstRotation.refreshToken, initial.refreshToken);

    // Replay initial token within grace window (e.g. 5 seconds later due to dropped response)
    f.advance(5_000);
    const replayed = await f.authority.refresh(initial);
    assert.equal(replayed.deviceId, initial.deviceId);
    assert.ok(f.authority.authenticate(replayed.accessToken));

    // After grace window expires, initial token fails closed
    f.advance(30_001);
    await assert.rejects(f.authority.refresh(initial), { code: "INVALID_CREDENTIAL" });

    // But the replayed (current) token can still refresh normally
    const subsequent = await f.authority.refresh(replayed);
    assert.equal(subsequent.deviceId, initial.deviceId);
  } finally { await f.close(); }
});

test("paired session fork uses the confirmed source and returns only the new session identifier", async () => {
  const calls = [];
  let identity = { deviceId: "paired-test" };
  const gateway = new ClientDeviceGateway({ checkAdmin: () => false, authenticate: () => identity }, { sessionAPI: {
    session: async id => {
      if (id === "revoked") identity = { deviceId: "replacement" };
      return { sessionId: id === "logical" ? "source" : id };
    },
    fork: {
      preview: async (id, item, actor) => {
        calls.push([id, item, actor]);
        return { sourceBindingId: id, sourceItemId: item };
      },
      create: async (id, input, actor) => {
        calls.push([id, input, actor]);
        return { session: { id: "target", external: { private: true } } };
      }
    }
  } });
  const server = http.createServer((req, res) => void gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const path = `http://127.0.0.1:${server.address().port}/client/v1/sessions/logical/fork`;
    const headers = { authorization: "Bearer test", "content-type": "application/json" };
    const preview = await fetch(path + "?itemId=reply", { headers });
    assert.deepEqual(await preview.json(), { sourceBindingId: "source", sourceItemId: "reply" });
    const input = { itemId: "reply", requestId: "fork-test", sourceBindingId: "source", title: "Branch" };
    assert.equal((await fetch(path + "?itemId=reply&actorId=forged", { headers })).status, 400);
    for (const forged of [{ actorId: "user:local" }, { actor: { actorId: "user:local" } }, { deviceId: "other" }]) {
      const rejected = await fetch(path, { method: "POST", headers, body: JSON.stringify({ ...input, ...forged }) });
      assert.equal(rejected.status, 400);
    }
    const created = await fetch(path, { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { sessionID: "target" });
    const changed = path.replace("/logical/", "/revoked/");
    assert.equal((await fetch(changed + "?itemId=reply", { headers })).status, 403);
    identity = { deviceId: "paired-test" };
    assert.equal((await fetch(changed, { method: "POST", headers, body: JSON.stringify(input) })).status, 403);
    gateway.resourceWritesAllowed = false;
    assert.equal((await fetch(path, { method: "POST", headers, body: JSON.stringify(input) })).status, 403);
    const actor = { actorId: "user:paired-device:paired-test" };
    assert.deepEqual(calls, [["source", "reply", actor], ["source", input, actor]]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("creation keeps the authenticated relay origin after socket close but still enforces peer revocation", () => {
  let revoked = false;
  const gateway = Object.create(ClientDeviceGateway.prototype);
  gateway.authority = { checkAdmin: token => token === "a".repeat(43), authenticateCloudRelayPeer: id => {
    if (revoked) throw Object.assign(new Error("revoked"), { code: "DEVICE_REVOKED" });
    return { deviceId: id };
  } };
  const request = { method: "POST", url: "/client/v1/chats/create", socket: { remoteAddress: "127.0.0.1" },
    headers: { authorization: "Bearer " + "a".repeat(43), "x-corptie-relay-cloud-device-id": "device:test" } };
  const authenticate = gateway.creationAuthenticator(request);
  request.socket.remoteAddress = undefined;
  assert.equal(authenticate().deviceId, "device:test");
  revoked = true;
  assert.throws(authenticate, { code: "DEVICE_REVOKED" });
});

test("Windows Cloud requires a locally approved peer for requests, subscriptions and revocation", async () => {
  const f = await fixture();
  try {
    const a = f.authority, peer = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await a.registerCloudRelayPeer({cloudDeviceId:peer, name:"Mac"});
    const gateway = new ClientDeviceGateway(a);
    gateway.windowsCloudPeers = new Set();
    const request = url => ({url, method:"GET", socket:{remoteAddress:"127.0.0.1"},
      headers:{authorization:"Bearer " + a.adminToken, "x-corptie-relay-cloud-device-id":peer}});
    const check = url => gateway.authenticateRequest(request(url));
    assert.throws(() => check("/client/v1/me"), {code:"HOST_ACCESS_DENIED"});
    gateway.windowsCloudPeers.add(peer);
    assert.equal(check("/client/v1/projects").cloudWorkspace, true);
    for (const path of ["resources", "settings/roles/bot", "control/automations", "worktrees/repositories"]) {
      assert.equal(check("/client/v1/" + path).pairedDevice, true);
    }
    assert.equal(check("/api/session-sync").desktopOwner, undefined);
    assert.throws(() => check("/client/v1/host-grants/owner-endpoint"), {code:"HOST_ACCESS_DENIED"});
    const recheck = gateway.creationAuthenticator(request("/client/v1/projects"));
    gateway.windowsCloudPeers.clear();
    assert.throws(recheck, {code:"HOST_ACCESS_DENIED"});
    gateway.windowsCloudPeers.add(peer);
    const phone = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await a.registerCloudRelayPeer({cloudDeviceId:phone, name:"Phone"});
    await a.syncCloudDevices([{id: phone}]);
    assert.throws(recheck, {code:"DEVICE_REVOKED"});
    assert.throws(() => check("/api/session-sync"), {code:"DEVICE_REVOKED"});
    assert.equal(a.authenticateCloudRelayPeer(phone).name, "Phone");
    await a.registerCloudRelayPeer({cloudDeviceId:peer, name:"Mac"});
    await a.revokeCloudDevice(peer);
    assert.throws(() => check("/api/session-sync"), {code:"DEVICE_REVOKED"});
  } finally { await f.close(); }
});

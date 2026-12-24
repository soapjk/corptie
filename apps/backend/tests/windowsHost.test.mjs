import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Readable } from "node:stream";
import { runHostCommand, serveWindowsHost } from "../src/runtime/windowsHostProcess.mjs";
import { windowsLocalPath, hostDisplayPath } from "../src/runtime/windowsHostDirectories.mjs";
import { windowsHostSubsystem, maxHostHeaderBytes, parseWindowsHealth } from "../src/runtime/windowsHostProtocol.mjs";
import { SshWorkspaceTransport } from "../src/runtime/sshWorkspaceTransport.mjs";
import { BackendUpgradeService } from "../src/application/backendUpgradeService.mjs";

const token = () => randomBytes(32).toString("base64url");
const grantInput = () => ({ gatewayId: randomUUID(), key: token(), deviceId: randomUUID(), scope: "workspace" });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windows-host-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const project = join(root, "项目 A");
  const second = join(root, "Code B");
  const hidden = join(root, "private");
  await Promise.all([state, second, hidden, join(project, "nested")].map(path => mkdir(path, { recursive: true })));
  const local = (action, params = {}) => runHostCommand(state, { action, ...params }, true);
  const enabled = await local("enable", { roots: [project, second] });
  assert.equal(enabled.status, 200, enabled.detail);
  const serverId = enabled.body.serverId;
  const control = (action, fields, id = serverId) => runHostCommand(state, {
    serverId: id, protocol: windowsHostSubsystem, action, input: { action, ...fields }
  });
  const request = (grant, path, method = "GET", input, extra = {}) => runHostCommand(state, {
    serverId, protocol: windowsHostSubsystem, action: "workspace", http: { path, method, input, headers: {
      "x-corptie-host-key": grant.key, "x-corptie-target-host": serverId,
      "x-corptie-gateway": grant.gatewayId, "x-corptie-device": grant.deviceId, ...extra
    } }
  });
  return { root, state, project, second, hidden, serverId, control, local, request };
}

test("Windows drive paths round-trip to Apple pickers and reject ambiguous or special names", () => {
  assert.equal(hostDisplayPath(windowsLocalPath("D:/项目 A/repo")), "D:/项目 A/repo");
  assert.equal(hostDisplayPath(windowsLocalPath("C:\\")), "C:/");
  for (const path of ["x", "/root", "\\root", "C:temp", "\\\\server\\share", "//?/C:/path", "C://Code",
    "C:/Code/..", "C:/./foo", "C:/abc. ", "C:/test.", "C:/NUL.txt", "C:/con", "C:/lpt1", "C:/path:stream", "C:/x\u0000"]) {
    assert.throws(() => windowsLocalPath(path), { code: "INVALID_DIRECTORY" }, path);
  }
  assert.equal(hostDisplayPath(null), null);
});

test("on-demand Windows grants survive concurrent SSH processes, remain read-only and enforce target, principal and revocation", async t => {
  const f = await fixture(t);
  const grants = Array.from({ length: 4 }, grantInput);
  const receipts = await Promise.all(grants.map(grant => f.control("enroll", grant)));
  for (const receipt of receipts) assert.equal(receipt.status, 200);
  const [first, other] = grants;
  const info = await f.local("grants");
  assert.equal(info.body.length, 4);
  assert.equal(JSON.stringify(info).includes(first.key), false);
  assert.equal((await f.request(first, "/client/v1/me")).body.deviceId, receipts[0].body.principalId);
  assert.equal((await f.request(first, "/client/v1/capabilities")).body.readOnly, true);
  assert.equal((await f.request(first, "/client/v1/projects/create", "POST", { name: "no" })).status, 403);
  assert.equal((await f.request(first, "/client/v1/provider-settings/engines", "PUT", {})).status, 403);
  assert.equal((await f.request(first, "/internal/client-devices")).status, 403);
  assert.equal((await f.request(first, "/client/v1/me", "GET", null, { authorization: "Bearer " + token() })).status, 403);
  assert.equal((await f.request({ ...first, key: other.key }, "/client/v1/me")).status, 403);
  assert.equal((await f.control("enroll", first, randomUUID())).status, 403);
  assert.equal((await f.control("enable", { roots: [f.hidden] })).status, 403);
  assert.equal((await f.local("revoke", first)).status, 200);
  assert.equal((await f.request(first, "/client/v1/me")).status, 403);
  assert.equal((await f.request(other, "/client/v1/me")).status, 200);
  const invitation = (await f.local("invite")).body;
  const changed = await f.local("enable", { roots: [f.second] });
  assert.equal(changed.body.serverId, f.serverId);
  assert.equal((await f.request(other, "/client/v1/me")).status, 403);
  assert.equal((await f.control("redeem", { ...grantInput(), code: invitation.code })).status, 403);
  assert.equal((await f.local("disable")).status, 200);
  assert.equal((await f.local("health")).body.deviceGatewayReady, false);
  assert.equal((await f.control("enroll", first)).status, 409);
});

test("both SSH grant modes enforce configured roots including replaced roots, junctions, and a different account", async t => {
  const f = await fixture(t);
  const g = grantInput();
  await f.control("enroll", g);
  const browse = path => f.request(g, "/client/v1/projects/browse-directory", "POST", { path });
  await symlink(f.hidden, join(f.project, "escape"), "junction");
  const options = await f.request(g, "/client/v1/projects/create");
  assert.deepEqual(options.body.directoryRoots, [f.project, f.second].map(hostDisplayPath));
  assert.deepEqual((await browse()).body, { schemaVersion: 1, path: hostDisplayPath(f.project), parent: null, directories: ["nested"] });
  assert.equal((await browse(join(f.project, "nested"))).body.parent, hostDisplayPath(f.project));
  assert.equal((await browse(f.second)).body.parent, null);
  assert.equal((await browse(f.hidden)).status, 403);
  assert.equal((await browse(join(f.project, "escape"))).status, 403);
  assert.equal((await browse("relative")).status, 400);
  const read = { gatewayId: g.gatewayId, deviceId: randomUUID(), hostId: f.serverId, key: token() };
  const code = (await f.local("invite")).body.code;
  assert.equal((await f.control("redeem", { ...read, code })).status, 200);
  assert.equal((await f.control("redeem", { ...read, key: token(), code })).status, 403);
  assert.equal((await f.request(read, "/client/v1/projects/create")).status, 403);
  assert.equal((await f.control("read", { ...read, operation: "directory", value: f.second })).status, 200);
  assert.equal((await f.control("read", { ...read, operation: "directory", value: f.hidden })).status, 403);
  assert.equal((await f.control("release", read)).status, 200);
  assert.equal((await f.control("read", { ...read, operation: "projects", value: "" })).status, 403);
  await rename(f.project, join(f.root, "old"));
  await mkdir(f.project);
  assert.equal((await browse(f.project)).status, 403);
  assert.equal((await runHostCommand(f.hidden, { action: "health" })).status, 500);
});

test("control envelopes are bounded, reject admin input, and refuse different server identities", async () => {
  for (const line of ["{", "invalid\n", "x".repeat(maxHostHeaderBytes) + "\n",
    JSON.stringify({ protocol: windowsHostSubsystem, action: "enable", serverId: randomUUID() }) + "\n"]) {
    await assert.rejects(serveWindowsHost("not-used", Readable.from([Buffer.from(line)]), new PassThrough()));
  }
  const probe = { service: "corptie-backend", serverId: randomUUID(), ok: true, protocol: windowsHostSubsystem,
    platform: "win32", version: "0.1", readOnly: true, storeReady: true, deviceGatewayReady: true, maintenance: false };
  assert.equal(parseWindowsHealth(JSON.stringify(probe), probe.serverId).readOnly, true);
  assert.throws(() => parseWindowsHealth(JSON.stringify({ ...probe, readOnly: null })));
  assert.throws(() => parseWindowsHealth(JSON.stringify(probe), randomUUID()));
  assert.throws(() => parseWindowsHealth(JSON.stringify({ ...probe, protocol: "v0" })));
});

test("a Windows reference cannot execute arbitrary SSH argv, run the Linux upgrade, or route to a different host", async () => {
  const hostIdentity = "pinned";
  const transport = new SshWorkspaceTransport({
    resolveConnection: () => ({ hostIdentity, configPath: "/config", knownHostsPath: "/pins",
      hostAlias: "fixture", hostKeyAlias: "key", windowsServerId: randomUUID() }),
    spawnProcess() { assert.fail("must not launch"); }
  });
  await assert.rejects(transport.execute({ connectionRef: "win", expectedHostIdentity: hostIdentity, cwd: "/", argv: ["true"] }),
    { code: "SSH_PLATFORM_UNSUPPORTED" });
  await assert.rejects(transport.openBackendChannel({ connectionId: "win", hostIdentity, hostId: randomUUID() }),
    { code: "SSH_HOST_IDENTITY_CHANGED" });
  const upgrade = new BackendUpgradeService(transport);
  assert.equal((await upgrade.inspect({ connectionId: "win", expectedHostIdentity: hostIdentity }, null)).state, "unsupported_platform");
});

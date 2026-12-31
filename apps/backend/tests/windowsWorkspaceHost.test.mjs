import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { BackendDataRootOwnership } from "../src/runtime/backendDataRootOwnership.mjs";
import { workspaceLayout, workspaceEnvironment } from "../src/runtime/windowsWorkspaceControl.mjs";
import { captureHostRoots } from "../src/runtime/windowsHostDirectories.mjs";
import { manageWindowsHost, serveWindowsHost } from "../src/runtime/windowsHostProcess.mjs";
import { parseWindowsHealth, windowsHostHeader } from "../src/runtime/windowsHostProtocol.mjs";
import { forwardWorkspace, workspaceEndpoint } from "../src/runtime/windowsWorkspaceChannel.mjs";
import { startWindowsWorkspaceHost } from "../src/runtime/windowsWorkspaceHost.mjs";

const secret = () => randomBytes(32).toString("base64url");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "execution-host-"));
  const authority = new ClientDeviceAuthority(directory);
  await authority.initialize();
  const gateway = new ClientDeviceGateway(authority);
  const host = await startWindowsWorkspaceHost({ directory, gateway, shutdown: () => host.close() });
  t.after(async () => {
    host.close();
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  });
  const serverId = authority.state.serverId;
  const exchange = exchangeWith(directory);
  return { directory, gateway, serverId, exchange, host };
}

test("Windows migration ignores an idle listener, counts active operations and denies new work under maintenance", { timeout: 10000 }, async t => {
  const { host, gateway, serverId, exchange } = await fixture(t);
  assert.equal(host.busy, false);
  const gatewayId = randomUUID();
  const input = { action: "enroll", gatewayId, deviceId: gatewayId, scope: "workspace", key: secret() };
  const request = windowsHostHeader(serverId, "enroll", input);
  let calls = 0;
  gateway.hostRelay.enroll = async () => {
    calls++;
    assert.equal(host.busy, true);
    return { hostId: serverId };
  };
  assert.equal(JSON.parse(await exchange(request)).status, 200);
  assert.equal(host.busy, false);
  const header = windowsHostHeader(serverId, "workspace");
  gateway.handle = async (_request, response) => {
    assert.equal(host.busy, true);
    response.end("done");
  };
  const http = "GET /client/v1/me HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nx-corptie-host-key: " +
    input.key + "\r\nx-corptie-target-host: " + serverId + "\r\n\r\n";
  assert.match(await exchange(header, http), /^HTTP\/1.1 200 /);
  gateway.maintenance = { active:true };
  const health = JSON.parse(await exchange(""));
  assert.equal(health.maintenance, true);
  assert.equal(host.busy, false);
  assert.equal(JSON.parse(await exchange(request)).status, 503);
  assert.equal(calls, 1);
  gateway.maintenance.active = false;
  assert.equal(JSON.parse(await exchange(request)).status, 200);
  assert.equal(calls, 2);
  assert.equal(host.busy, false);
});

test("resident SSH control pins host identity, strips local flags and reuses the in-memory authority", { timeout: 10000 }, async t => {
  const { directory, gateway, serverId, exchange } = await fixture(t);
  const health = parseWindowsHealth(await exchange(""), serverId);
  assert.equal(health.readOnly, false);
  const gatewayId = randomUUID();
  const input = { action: "enroll", gatewayId, deviceId: gatewayId, scope: "workspace", key: secret() };
  const denied = JSON.parse(await exchange(windowsHostHeader(randomUUID(), "enroll", input)));
  assert.equal(denied.status, 403);
  assert.equal(gateway.hostRelay.incoming().length, 0);
  const enrolled = JSON.parse(await exchange(windowsHostHeader(serverId, "enroll", input)));
  assert.equal(enrolled.status, 200);
  assert.equal(enrolled.body.hostId, serverId);
  const endpoint = await workspaceEndpoint(directory);
  const forged = { ...JSON.parse(windowsHostHeader(serverId, "workspace")), action: "disable", local: true };
  await assert.rejects(exchange(JSON.stringify(forged) + "\n"), /Invalid action/);
  assert.equal(gateway.hostRelay.incoming().length, 1);
  const file = join(directory, "devices.json");
  const before = await readFile(file, "utf8");
  const line = windowsHostHeader(serverId, "workspace");
  async function get(path, extra) {
    const request = "GET " + path + " HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n" + extra + "\r\n";
    return exchange(line, request);
  }
  const headers = "x-corptie-host-key: " + input.key + "\r\nx-corptie-target-host: " + serverId
    + "\r\nx-corptie-gateway: " + gatewayId + "\r\nx-corptie-device: " + gatewayId + "\r\n";
  assert.match(await get("/client/v1/me", headers), /^HTTP\/1.1 200 /);
  for (const path of ["/internal/client-devices", "/client/v1/host-grants/owner-endpoint", "/api/state"]) {
    assert.match(await get(path, headers), /^HTTP\/1.1 403 /);
  }
  assert.match(await get("/client/v1/me", "Authorization: Bearer " + gateway.authority.adminToken + "\r\n"), /^HTTP\/1.1 403 /);
  assert.match(await get("/client/v1/me", headers.replace(input.key, secret())), /^HTTP\/1.1 403 /);
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(readFile(join(directory, "access.sqlite")), { code: "ENOENT" });
  for (const field of ["client", "server"]) {
    await assert.rejects(forwardWorkspace({ ...endpoint, [field]: secret() }, { action: "health" }, null, new PassThrough()));
  }
  const output = new PassThrough();
  const packet = text(output);
  await forwardWorkspace(endpoint, { local: true, action: "revoke", gatewayId, deviceId: gatewayId }, null, output);
  assert.equal(JSON.parse(await packet).body.revoked, true);
  assert.match(await get("/client/v1/me", headers), /^HTTP\/1.1 403 /);
});

function exchangeWith(directory) {
  return async (line, http = "") => {
    const output = new PassThrough();
    const body = text(output);
    const input = http ? new PassThrough() : Readable.from([Buffer.from(line)]);
    if (http) input.write(line + http);
    try {
      await serveWindowsHost(directory, input, output);
      return await body;
    } finally { input.destroy(); }
  };
}

async function setup(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "host-policies-")));
  const repo = join(directory, "code");
  const other = join(directory, "other");
  await Promise.all([repo, other, join(repo, "subfolder")].map(path => mkdir(path, { recursive: true })));
  const layout = workspaceLayout(directory);
  const devices = join(layout.dataRoot, "client-devices");
  const manage = (action, fields = {}) => manageWindowsHost(directory, "workspace", { action, ...fields });
  const exchange = exchangeWith(directory);
  let listener, gateway;
  async function stop() {
    listener?.close();
    await gateway?.close();
    gateway = null;
    listener = null;
  }
  async function start(paths = [repo], health) {
    const authority = new ClientDeviceAuthority(devices);
    await authority.initialize();
    gateway = new ClientDeviceGateway(authority);
    listener = await startWindowsWorkspaceHost({ directory, gateway,
      roots: await captureHostRoots(paths), health, shutdown: () => listener?.close() });
    return authority.state.serverId;
  }
  t.after(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  return { directory, repo, other, layout, devices, start, stop, manage, exchange };
}

const grant = () => {
  const gatewayId = randomUUID();
  return { action: "enroll", gatewayId, deviceId: gatewayId, scope: "workspace", key: secret() };
};

function httpRequest(serverId, input, path, body) {
  const content = body ? JSON.stringify(body) : "";
  return [(body ? "POST " : "GET ") + path + " HTTP/1.1", "Host: localhost", "Connection: close",
    "x-corptie-host-key: " + input.key, "x-corptie-target-host: " + serverId,
    "x-corptie-gateway: " + input.gatewayId, "x-corptie-device: " + input.deviceId,
    "Content-Type: application/json", "Content-Length: " + Buffer.byteLength(content), "", content].join("\r\n");
}

test("the same pinned read-only grant browses before, during and after execution without acquiring write access",
  { timeout: 30000 }, async t => {
    const f = await setup(t);
    const local = (action, fields = {}) => manageWindowsHost(f.directory, "directory", { action, ...fields });
    const readerId = (await local("enable", { roots: [f.repo] })).body.serverId;
    const reader = grant();
    const control = async (id, input) => JSON.parse(await f.exchange(windowsHostHeader(id, input.action, input)));
    const request = (id, key, path, body) =>
      f.exchange(windowsHostHeader(id, "workspace"), httpRequest(id, key, "/client/v1/" + path, body));
    assert.equal((await control(readerId, reader)).status, 200);
    async function readOnly() {
      const probe = await f.exchange(windowsHostHeader(readerId, "health"));
      assert.equal(parseWindowsHealth(probe, readerId).readOnly, true);
      const browse = await request(readerId, reader, "projects/browse-directory", { path: f.repo });
      assert.match(browse, /^HTTP\/1.1 200 /);
      assert.match(browse, /subfolder/);
      assert.match(await request(readerId, reader, "projects/create", { name: "no" }), /^HTTP\/1.1 403 /);
      assert.match(await request(readerId, reader, "projects/browse-directory", { path: f.other }), /^HTTP\/1.1 403 /);
    }
    await readOnly();
    let maintenance = false;
    const id = await f.start([f.other], () => ({ storeReady: !maintenance, deviceGatewayReady: true, maintenance }));
    assert.notEqual(readerId, id);
    const writer = grant();
    assert.equal((await control(id, writer)).status, 200);
    assert.equal(parseWindowsHealth(await f.exchange(""), id).readOnly, false);
    maintenance = true;
    const status = (await f.manage("health")).body;
    assert.equal(status.maintenance, true);
    assert.equal(status.storeReady, false);
    maintenance = false;
    assert.match(await request(id, reader, "me"), /^HTTP\/1.1 403 /);
    assert.match(await request(readerId, writer, "me"), /^HTTP\/1.1 403 /);
    await readOnly();
    await f.stop();
    assert.equal(parseWindowsHealth(await f.exchange(""), readerId).readOnly, true);
    assert.match(await request(id, writer, "me"), /^HTTP\/1.1 403 /);
    await readOnly();
    assert.equal((await f.manage("grants")).body.length, 1);
    assert.equal((await f.manage("disable")).body.serverId, id);
    assert.equal((await f.manage("grants")).body.length, 0);
    assert.equal((await local("grants")).body.length, 1);
    assert.equal(await f.start([f.other]), id);
    assert.match(await request(id, writer, "me"), /^HTTP\/1.1 403 /);
    assert.match(await request(readerId, reader, "me"), /^HTTP\/1.1 200 /);
  });

test("offline revocation respects the owner lock, preserves admin credentials and expires unused invites on disable", async t => {
  const f = await setup(t);
  await assert.rejects(f.manage("invite"), { code: "WORKSPACE_OFFLINE" });
  await assert.rejects(f.manage("disable"), { code: "ENOENT" });
  await assert.rejects(manageWindowsHost(f.directory, undefined, { action: "disable" }), /Choose/);
  const id = await f.start();
  const key = grant();
  const target = { gatewayId: key.gatewayId, deviceId: key.deviceId };
  assert.equal(JSON.parse(await f.exchange(windowsHostHeader(id, "enroll", key))).status, 200);
  assert.equal((await f.manage("invite")).status, 200);
  await f.stop();
  const token = await readFile(join(f.devices, "admin-token"), "utf8");
  const owner = await BackendDataRootOwnership.acquire({ stateDirectory: f.layout.stateDirectory });
  try {
    await assert.rejects(f.manage("revoke", target), { code: "BACKEND_DATA_ROOT_IN_USE" });
  } finally { await owner.release(); }
  assert.equal((await f.manage("grants")).body.length, 1);
  await assert.rejects(f.manage("revoke", { ...target, deviceId: randomUUID() }), { code: "HOST_GRANT_NOT_FOUND" });
  assert.equal((await f.manage("revoke", target)).body.revoked, true);
  assert.equal((await f.manage("grants")).body.length, 0);
  const pending = () => readdir(join(f.devices, "host-read-invites"));
  assert.equal((await pending()).length, 1);
  assert.equal((await f.manage("disable")).body.enabled, false);
  assert.deepEqual(await pending(), []);
  assert.equal(await readFile(join(f.devices, "admin-token"), "utf8"), token);
  await assert.rejects(readFile(join(f.directory, "access.sqlite")), { code: "ENOENT" });
});

test("offline revocation after Windows relocation only mutates the selected data root", async t => {
  const { cp, writeFile } = await import("node:fs/promises");
  const f = await setup(t);
  const id = await f.start();
  const key = grant();
  const target = { gatewayId: key.gatewayId, deviceId: key.deviceId };
  assert.equal(JSON.parse(await f.exchange(windowsHostHeader(id, "enroll", key))).status, 200);
  await f.stop();
  const original = await readFile(join(f.devices,"devices.json"));
  const path = join(f.directory,"CorptieData","Data");
  await mkdir(join(path,"database"),{recursive:true});
  await writeFile(join(path,"database","corptie.sqlite"),"fixture");
  await cp(f.devices,join(path,"client-devices"),{recursive:true});
  const [root] = await captureHostRoots([path]);
  await writeFile(join(f.layout.dataRoot,"data-root.json"),JSON.stringify({
    schemaVersion:1, operationId:"data_root_migration:"+randomUUID(),
    dataRoot:path, windowsIdentity:root.identity
  }));
  assert.equal((await f.manage("grants")).body.length,1);
  assert.equal((await f.manage("revoke",target)).body.revoked,true);
  assert.equal((await f.manage("grants")).body.length,0);
  assert.deepEqual(await readFile(join(f.devices,"devices.json")),original);
});

test("changing the root set keeps the backend and account identity but invalidates execution grants", async t => {
  const f = await setup(t);
  const roots = await captureHostRoots([f.repo, f.other, f.repo]);
  assert.equal(roots.length, 2);
  const env = { CORPTIE_PROVIDER: "preserved", CORPTIE_BACKEND_PORT: "49152" };
  Object.assign(env, workspaceEnvironment(f.directory, roots, env));
  assert.equal(env.CORPTIE_PROVIDER, "preserved");
  assert.equal(env.CORPTIE_BACKEND_PORT, "49152");
  assert.equal(env.CORPTIE_DEFAULT_WORKSPACE, f.repo);
  assert.equal(env.CORPTIE_HOME, f.layout.dataRoot);
  assert.equal(env.CORPTIE_DATA_ROOT, workspaceEnvironment(f.directory, roots.slice(1), {}).CORPTIE_DATA_ROOT);
  assert.notEqual(env.CORPTIE_DATA_ROOT, workspaceLayout(f.directory, "development").dataRoot);
  assert.throws(() => workspaceEnvironment(f.directory, roots, { CORPTIE_DB_PATH: "other" }));
  const id = await f.start([f.repo, f.other]);
  const key = grant();
  assert.equal(JSON.parse(await f.exchange(windowsHostHeader(id, "enroll", key))).status, 200);
  await f.stop();
  assert.equal(await f.start([f.repo, f.other]), id);
  assert.equal((await f.manage("grants")).body.length, 1);
  await f.stop();
  assert.equal(await f.start([f.other]), id);
  assert.equal((await f.manage("grants")).body.length, 0);
  assert.equal((await f.manage("disable")).body.enabled, false);
});

test("the shared installation payload includes host runtime files and excludes user data and build caches", async t => {
  const { copyBackendPayload } = await import("../scripts/backend-payload.mjs");
  const { writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "win-payload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source"), stage = join(root, "stage");
  for (const folder of ["src", "scripts", "resources", "node_modules", "native", "native/target", "client-devices"]) {
    await mkdir(join(source, folder), { recursive: true });
  }
  const included = ["package.json", "package-lock.json", "scripts/windows-host.ps1", "src/server.mjs",
    "src/windows-host.mjs", "src/windows-workspace.mjs", "node_modules/fixture", "native/corptie_native.node"];
  const excluded = ["workspace.endpoint", "access.sqlite", "client-devices/devices.json", "native/target/cache"];
  for (const name of [...included, ...excluded]) await writeFile(join(source, name), "fixture");
  await copyBackendPayload(source, stage);
  for (const name of included) assert.equal(await readFile(join(stage, name), "utf8"), "fixture");
  for (const name of excluded) await assert.rejects(readFile(join(stage, name)), { code: "ENOENT" });
});

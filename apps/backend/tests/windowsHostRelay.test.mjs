import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { SshConnectionService } from "../src/application/sshConnectionService.mjs";
import { handleSshWorkspaceHttpRequest } from "../src/application/sshWorkspaceHttpApi.mjs";
import { SshWorkspaceTransport } from "../src/runtime/sshWorkspaceTransport.mjs";
import { runHostCommand } from "../src/runtime/windowsHostProcess.mjs";

const run = promisify(execFile);
const loopback = "127.0.0.1";

async function stageSubsystem(folder) {
  const backend = fileURLToPath(new URL("../", import.meta.url));
  const installer = await readFile(join(backend, "scripts/windows-host.ps1"), "utf8");
  const files = installer.match(/\$files = @\(([^)]+)\)/)[1];
  for (const [, path] of files.matchAll(/"([^"]+)"/g)) {
    const dest = join(folder, path);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(backend, path), dest);
  }
  const runner = join(folder, "test-subsystem.mjs");
  // The real entry point uses the Windows login profile. This fixture forces
  // an isolated directory, leaving the developer's home and sshd untouched.
  await writeFile(runner, [
    'import { serveWindowsHost } from "./src/runtime/windowsHostProcess.mjs";',
    'import { fileURLToPath } from "node:url";',
    'await serveWindowsHost(fileURLToPath(new URL("./", import.meta.url)), process.stdin, process.stdout);',
    'process.stdin.pause();'
  ].join("\n"));
  return runner;
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function sshLoopback(t, root, runner) {
  const reservation = createServer();
  const port = await listen(reservation);
  const user = userInfo().username;
  const hostKey = join(root, "host");
  const identity = join(root, "client");
  const configPath = join(root, "config");
  const knownHostsPath = join(root, "known_hosts");
  for (const path of [hostKey, identity]) await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  await writeFile(configPath, [
    "Host win-fixture", "Hostname 127.0.0.1", "User " + user, "Port " + port,
    'IdentityFile "' + identity + '"', "IdentitiesOnly yes", "IdentityAgent none", ""
  ].join("\n"));
  await writeFile(knownHostsPath, "[" + loopback + "]:" + port + " " + await readFile(hostKey + ".pub", "utf8"));
  const daemonConfig = join(root, "sshd_config");
  await writeFile(daemonConfig, [
    "ListenAddress " + loopback, "Port " + port, "HostKey " + hostKey, "PidFile " + join(root, "pid"),
    "AuthorizedKeysFile " + identity + ".pub", "AllowUsers " + user, "AuthenticationMethods publickey",
    "UsePAM no", "PermitUserRC no", "PermitTTY no", "DisableForwarding yes", "PasswordAuthentication no",
    "KbdInteractiveAuthentication no", "Subsystem corptie-host-v1 " + process.execPath + " " + runner, ""
  ].join("\n"));
  await new Promise(resolve => reservation.close(resolve));
  const daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", daemonConfig], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => {
    if (daemon.exitCode === null && !daemon.signalCode) { daemon.kill(); await once(daemon, "exit"); }
  });
  await new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(new Error("SSH fixture timeout: " + log)), 5000);
    daemon.once("error", reject);
    daemon.once("exit", () => { clearTimeout(timer); reject(new Error(log)); });
    daemon.stderr.on("data", chunk => {
      log += chunk;
      if (log.includes("Server listening")) { clearTimeout(timer); resolve(); }
    });
  });
  const records = new Map();
  const repository = { registerConnection: r => { records.set(r.connectionId, r); return r; }, connection: id => records.get(id) };
  const settings = { repository, configPath, knownHostsPath, referenceDirectory: join(root, "references") };
  const connections = new SshConnectionService(settings);
  const hostAlias = "win-fixture";
  const fingerprint = (await connections.inspectAlias(hostAlias)).keys[0].fingerprint;
  // Exercise the real OpenSSH failure (including its exit code and
  // diagnostic), without ever curling the developer's backend.
  const legacy = new SshConnectionService({ ...settings, run(binary, args, options) {
    if (args.includes("-s")) return run(binary, [...args.slice(0, -1), "absent-fixture"], options);
    if (binary === "/usr/bin/ssh" && !args.includes("-G")) assert.equal(args.at(-1), "true");
    return run(binary, args, options);
  } });
  const unix = await legacy.register({ hostAlias, fingerprint, label: "Unix", verifyConnection: "yes" });
  assert.equal((await legacy.resolve(unix.connectionId)).windowsServerId, undefined);
  const command = 'ssh -i "' + identity + '" -p ' + port + ' -o IdentitiesOnly=yes ' + user + '@' + loopback;
  assert.deepEqual(await connections.testConnection({ command, fingerprint }), { connected: true, serviceDetected: true });
  const transport = new SshWorkspaceTransport({ resolveConnection: id => connections.resolve(id) });
  return { connections, repository, transport };
}

async function exercise(t, useSSH) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "win-relay-")));
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    await rm(root, { recursive: true, force: true });
  });
  const host = join(root, "host-runtime");
  const runner = await stageSubsystem(host);
  const repo = join(root, "Windows Repo");
  await mkdir(join(repo, "中文目录"), { recursive: true });
  const initialized = await runHostCommand(host, { action: "enable", roots: [repo] }, true);
  assert.equal(initialized.status, 200, initialized.detail);
  const { serverId } = initialized.body;
  let saved, service;
  if (useSSH) {
    service = await sshLoopback({ after: action => cleanup.push(action) }, root, runner);
  } else {
    saved = { connectionId: "win", label: "Windows", hostIdentity: "pinned" };
    const transport = new SshWorkspaceTransport({
      resolveConnection: () => ({ ...saved, hostAlias: "windows", hostKeyAlias: "key", configPath: "/config",
        knownHostsPath: "/pins", windowsServerId: serverId }),
      spawnProcess(binary, args, options) {
        assert.equal(binary, "/usr/bin/ssh");
        assert.equal(args.at(-1), "corptie-host-v1");
        assert.ok(args.includes("-s"));
        assert.ok(!args.join(" ").includes("python"));
        return spawn(process.execPath, [runner], options);
      }
    });
    service = { repository: { connection: () => saved }, transport };
  }
  const auth = new ClientDeviceAuthority(join(root, "gateway"));
  await auth.initialize();
  const gateway = new ClientDeviceGateway(auth, { getSshWorkspaceServices: () => service });
  const server = createServer(async (request, response) => {
    if (request.url.startsWith("/ssh/")) return handleSshWorkspaceHttpRequest({
      request, response, url: new URL(request.url, "http://localhost"), ...service
    });
    if (request.url.startsWith("/internal/")) return gateway.handleAdmin(request, response);
    return gateway.handle(request, response);
  });
  const port = await listen(server);
  cleanup.unshift(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await gateway.close();
  });
  async function call(path, body, principal) {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(12000),
      headers: { authorization: "Bearer " + auth.adminToken, "content-type": "application/json", "x-corptie-local-client": "desktop",
        ...(principal && { "x-corptie-host-principal": principal }) },
      body: JSON.stringify(body)
    });
    const value = await response.json();
    return { status: response.status, body: value };
  }
  if (useSSH) {
    const hostAlias = "win-fixture";
    const review = await call("/ssh/connections/inspect", { hostAlias });
    const input = { hostAlias, fingerprint: review.body.keys[0].fingerprint };
    assert.deepEqual((await call("/ssh/connections/test", input)).body, { connected: true, serviceDetected: true });
    const register = await call("/ssh/connections", { ...input, label: "Windows", verifyConnection: "yes" });
    assert.equal(register.status, 201, JSON.stringify(register));
    saved = register.body.connection;
    assert.equal((await service.connections.resolve(saved.connectionId)).windowsServerId, serverId);
  }
  const connection = { connectionId: saved.connectionId };
  const health = await call("/ssh/connections/backend-health", connection);
  assert.equal(health.body.ready, true, JSON.stringify(health));
  const grant = await call("/internal/client-devices/open-desktop-host", connection);
  assert.deepEqual(grant, { status: 200, body: { hostId: serverId } });
  const { hosts } = (await call("/client/v1/hosts")).body;
  assert.equal(hosts[0].scope, "workspace");
  const base = "/client/v1/hosts/" + serverId + "/api/client/v1/projects";
  assert.deepEqual((await call(base + "?limit=10")).body, { schemaVersion: 1, items: [], hasMore: false, nextCursor: null });
  const options = await call(base + "/create", undefined, hosts[0].principalId);
  assert.equal(options.status, 200, JSON.stringify(options));
  assert.equal(options.body.directoryBrowsing, true);
  assert.deepEqual(options.body.directoryRoots, [repo]);
  const browse = await call(base + "/browse-directory", { path: repo, checkProjectRoot: true });
  assert.deepEqual(browse.body.directories, ["中文目录"]);
  assert.equal((await call(base + "/browse-directory", { path: root })).status, 403);
  assert.equal((await call(base + "/create", { name: "no-write" })).status, 403);
  assert.equal((await call(base + "/create", undefined, randomUUID())).status, 403);
  assert.equal((await call("/internal/client-devices/unshare-host", { hostId: serverId, deviceId: auth.state.serverId })).body.targetConfirmed, true);
  // Removing a route hides the workspace-only API. The read relay still
  // recognizes directory requests, but must reject the old grant.
  const missing = await call(base + "/create");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "ROUTE_NOT_AVAILABLE");
  assert.equal((await call(base + "/browse-directory", { path: repo })).status, 403);
  assert.deepEqual((await call("/client/v1/hosts")).body.hosts, []);
  assert.deepEqual((await runHostCommand(host, { action: "grants" }, true)).body, []);
  assert.equal((await runHostCommand(host, { action: "disable" }, true)).status, 200);
  assert.equal((await call("/ssh/connections/backend-health", connection)).body.ready, false);
}

test("Mac device gateway to isolated Windows subsystem over real child stdio", { timeout: 30000 }, t => exercise(t, false));
test("Mac adds and browses a host using pinned OpenSSH on loopback", {
  skip: process.env.CORPTIE_RUN_SSH_LOOPBACK !== "1", timeout: 60000
}, t => exercise(t, true));

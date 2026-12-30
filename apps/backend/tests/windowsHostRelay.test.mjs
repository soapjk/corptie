import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { SshConnectionService } from "../src/application/sshConnectionService.mjs";
import { handleSshWorkspaceHttpRequest } from "../src/application/sshWorkspaceHttpApi.mjs";
import { SshWorkspaceTransport } from "../src/runtime/sshWorkspaceTransport.mjs";
import { WebSocket } from "ws";
import { startWindowsWorkspaceHost } from "../src/runtime/windowsWorkspaceHost.mjs";
import { captureHostRoots, hostDirectoryPolicy, hostDisplayPath } from "../src/runtime/windowsHostDirectories.mjs";
import { clientProjectCreationOptions } from "../src/application/clientEntityCommands.mjs";
import { runHostCommand } from "../src/runtime/windowsHostProcess.mjs";

const run = promisify(execFile);
const loopback = "127.0.0.1";

async function stageSubsystem(folder) {
  const backend = fileURLToPath(new URL("../", import.meta.url));
  // Preserve the installed directory layout without copying unrelated native
  // binaries into this ephemeral, loopback-only SSH fixture.
  await cp(join(backend, "src"), join(folder, "src"), { recursive: true });
  await cp(join(backend, "package.json"), join(folder, "package.json"));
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

async function exercise(t, useSSH, execution = false) {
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
  let { serverId } = initialized.body;
  let target, sends = 0;
  if (execution) {
    const oldId = serverId;
    const authority = new ClientDeviceAuthority(join(root, "execution"));
    await authority.initialize();
    serverId = authority.state.serverId;
    assert.notEqual(serverId, oldId);
    const store = { hostDirectories: hostDirectoryPolicy(await captureHostRoots([repo])), listAgents: () => [] };
    target = new ClientDeviceGateway(authority, {
      readAPI: { list: async () => ({ schemaVersion: 1, items: [], hasMore: false, nextCursor: null }) },
      sessionAPI: {
        store,
        createProject(identity, input, authenticate) {
          assert.equal(authenticate().deviceId, identity.deviceId);
          return { name: input.name, principal: identity.deviceId };
        },
        projectCreationOptions(identity) {
          return clientProjectCreationOptions({ store, entityCommands: this }, identity);
        },
        createProjectWorkerSession(identity, projectId, input, authenticate) {
          assert.equal(authenticate().deviceId, identity.deviceId);
          assert.equal(identity.sshWorkspace, true);
          assert.equal(identity.desktopOwner, undefined);
          return { projectId, title: input.title, principal: identity.deviceId };
        },
        reliableMessage(identity, id, input, authenticate) {
          sends++;
          assert.equal(authenticate().deviceId, identity.deviceId);
          assert.equal(id, "session-win");
          assert.equal(input.text, "model");
          return { messageId: "received-on-windows" };
        },
        command(identity, id, operation) { return { id, operation, principal: identity.deviceId }; }
      }
    });
    const active = await startWindowsWorkspaceHost({ directory: host, gateway: target });
    cleanup.push(async () => { active.close(); await target.close(); });
  }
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
  server.on("upgrade", (request, socket, head) => gateway.upgrade(request, socket, head));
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
  assert.deepEqual(options.body.directoryRoots, [hostDisplayPath(repo)]);
  const browse = await call(base + "/browse-directory", { path: repo, checkProjectRoot: true });
  assert.deepEqual(browse.body.directories, ["中文目录"]);
  assert.equal((await call(base + "/browse-directory", { path: root })).status, 403);
  if (execution) {
    const principal = hosts[0].principalId;
    const path = "/client/v1/hosts/" + serverId + "/api";
    assert.deepEqual(await call(base + "/create", { name: "Model" }, principal),
      { status: 202, body: { name: "Model", principal } });
    const session = await call(base + "/work:test/worker-sessions", { title: "First" }, principal);
    assert.deepEqual(session, { status: 202, body: { projectId: "work:test", title: "First", principal } });
    assert.equal((await call(base + "/work:test/worker-sessions", { title: "stale" }, randomUUID())).status, 403);
    const headers = { authorization: "Bearer " + auth.adminToken, "x-corptie-local-client": "desktop",
      "x-corptie-host-principal": principal };
    const ws = new WebSocket("ws://127.0.0.1:" + port + path + "/session-sync", "corptie.session.v1",
      { headers, handshakeTimeout: 5000 });
    cleanup.unshift(() => ws.terminate());
    await once(ws, "open");
    async function exchange(frame) {
      const next = once(ws, "message");
      ws.send(JSON.stringify(frame));
      return JSON.parse((await next)[0].toString());
    }
    assert.equal((await exchange({ type: "hello","version":1,"interactionVersion":1 })).type, "ready");
    const receipt = await exchange({ type: "command", commandId: "windows-command", sessionId: "session-win",
      operation: "send", params: { clientMessageId: "windows-message", text: "model" } });
    assert.equal(receipt.messageId, "received-on-windows", JSON.stringify(receipt));
    assert.equal(sends, 1);
    assert.deepEqual(await call(path + "/client/v1/sessions/session-win/stop", {}, principal),
      { status: 202, body: { id: "session-win", operation: "stop", principal } });
    const events = await fetch("http://127.0.0.1:" + port + path + "/client/v1/events",
      { headers, signal: AbortSignal.timeout(10000) });
    assert.equal(events.status, 200);
    const reader = events.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(), /event: reset/);
    const closed = once(ws, "close");
    const ended = reader.read().then(value => value.done, () => true);
    await target.hostRelay.revokeIncoming({ gatewayId: auth.state.serverId, deviceId: auth.state.serverId });
    await closed;
    assert.equal(await ended, true);
    assert.equal((await call(base + "/create", undefined, principal)).status, 403);
    assert.equal(sends, 1);
    return;
  }
  assert.equal((await call(base + "/create", { name: "no-write" })).status, 403);
  assert.equal((await call(base + "/create", undefined, randomUUID())).status, 403);
  await auth.change(state => { state.hostShares = []; });
  await gateway.hostRelay.retryReleases();
  const missing = await call(base + "/create");
  assert.equal(missing.status, 403);
  assert.equal(missing.body.code, "HOST_ACCESS_DENIED");
  assert.equal((await call(base + "/browse-directory", { path: repo })).status, 403);
  assert.deepEqual((await call("/client/v1/hosts")).body.hosts, []);
  assert.deepEqual((await runHostCommand(host, { action: "grants" }, true)).body, []);
  assert.equal((await runHostCommand(host, { action: "disable" }, true)).status, 200);
  assert.equal((await call("/ssh/connections/backend-health", connection)).body.ready, false);
}

test("Mac to resident Windows host uses the shared gateway for creation, send, stop, SSE and live revocation",
  { timeout: 30000 }, t => exercise(t, false, true));

test("Mac device gateway to isolated Windows subsystem over real child stdio", { timeout: 30000 }, t => exercise(t, false));
test("Mac adds and browses a host using pinned OpenSSH on loopback", {
  skip: process.env.CORPTIE_RUN_SSH_LOOPBACK !== "1", timeout: 60000
}, t => exercise(t, true));

test("Mac creates and controls a task through pinned OpenSSH and the resident workspace gateway", {
  skip: process.env.CORPTIE_RUN_SSH_LOOPBACK !== "1", timeout: 60000
}, t => exercise(t, true, true));

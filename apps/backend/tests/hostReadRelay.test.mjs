import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { WebSocket } from "ws";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { HostReadRelay } from "../src/application/hostReadRelay.mjs";
import { deviceIcon, localDeviceIcon, linuxIcon, macIcon } from "../src/application/deviceIcon.mjs";
import { SshWorkspaceTransport } from "../src/runtime/sshWorkspaceTransport.mjs";
import { proxyWorkspace, workspacePath } from "../src/application/hostWorkspaceRelay.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { clientProjectCreationOptions } from "../src/application/clientEntityCommands.mjs";

function workspaceFixture(childScript) {
  const route = { hostId: "target", gatewayId: "gateway", deviceId: "desktop", key: "test", hostIdentity: "pinned" };
  const exits = [];
  const transport = new SshWorkspaceTransport({
    resolveConnection: async () => ({ hostIdentity: route.hostIdentity, hostAlias: "test", hostKeyAlias: "test",
      configPath: "/config", knownHostsPath: "/pins" }),
    spawnProcess(_binary, _args, options) {
      // Real child stdio exercises Duplex.from's abort during HTTP teardown.
      const child = spawn(process.execPath, ["-e", childScript], options);
      exits.push(once(child, "close"));
      return child;
    }
  });
  const relay = (req, res, head, authorize = () => {}) => proxyWorkspace({ req, res, route, path: req.url, head,
    open: r => transport.openBackendChannel(r), authorize, track() {} });
  return { relay, exits };
}

test("device families use local hardware or distribution ID, never display names or ID_LIKE", () => {
  for (const [model, family] of [["Macmini9,1", "mac-mini"], ["Mac16,10", "mac-mini"], ["Mac16,9", "mac-studio"],
    ["Mac14,8", "mac-pro"], ["Mac16,2", "imac"], ["Mac17,4", "macbook-air"], ["MacBookPro18,1", "macbook-pro"],
    ["Mac17,5", "macbook-neo"], ["Mac99,1", "mac"]]) assert.equal(macIcon(model), family);
  for (const id of ["ubuntu", "centos", "debian", "fedora", "arch", "rocky", "rhel", "almalinux", "linuxmint"]) {
    assert.equal(linuxIcon('ID_LIKE=debian\nID="' + id + '"\n'), id);
    assert.equal(deviceIcon(id), id);
  }
  assert.equal(linuxIcon("ID=opensuse-tumbleweed"), "opensuse");
  assert.equal(linuxIcon("ID_LIKE=ubuntu\nID=custom"), "linux");
  assert.equal(linuxIcon(""), "linux");
  assert.equal(deviceIcon("../../windows"), undefined);
});

test("an authorized upstream session sync rejection keeps HTTP 426 across SSH", { timeout: 10000 }, async t => {
  const { relay } = workspaceFixture(`
    process.stdin.once("data", () => process.stdout.write("HTTP/1.1 426 Upgrade Required\\r\\nContent-Length: 0\\r\\n\\r\\n"));
  `);
  const server = http.createServer();
  server.on("upgrade", relay);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ws = new WebSocket("ws://127.0.0.1:" + server.address().port + "/session-sync", "corptie.session.v1");
  ws.on("error", () => {});
  const [, response] = await once(ws, "unexpected-response");
  assert.equal(response.statusCode, 426);
  response.destroy();
  ws.terminate();
});

test("SSH EOF before HTTP or WebSocket headers fails only that workspace request", { timeout: 10000 }, async t => {
  const errors = t.mock.method(console, "error", () => {});
  const { relay, exits } = workspaceFixture(`
    process.stdin.once("data", () => process.stderr.write("private-canary: Permission denied", () => process.exit(255)));
  `);
  const server = http.createServer((req, res) => req.url === "/health" ? res.end("ok") : relay(req, res));
  server.on("upgrade", relay);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = "127.0.0.1:" + server.address().port;
  const response = await fetch("http://" + address + "/client/v1/projects");
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: "HOST_CONNECTION_LOST" });
  const ws = new WebSocket("ws://" + address + "/session-sync", "corptie.session.v1");
  const closed = new Promise(resolve => ws.once("close", resolve));
  const [error] = await once(ws, "error");
  assert.equal(error.code, "ECONNRESET");
  await closed;
  await Promise.all(exits);
  assert.equal(exits.length, 2);
  const log = errors.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(log, /SSH_AUTHENTICATION_FAILED/);
  assert.match(log, /"exitCode":255/);
  assert.doesNotMatch(log, /private-canary/);
  assert.equal(await (await fetch("http://" + address + "/health")).text(), "ok");
});

test("cancelling or revoking access while SSH opens releases the channel before HTTP owns it", { timeout: 5000 }, async () => {
  const { relay, exits } = workspaceFixture("setTimeout(() => process.exit(1), 3000)");
  const req = { headers: {}, method: "GET", url: "/client/v1/projects" };
  await relay(req, { destroyed: true });
  const denied = new Error("access revoked");
  await assert.rejects(relay(req, {}, undefined, () => { throw denied; }), denied);
  assert.equal(exits.length, 2);
  for (const [, signal] of await Promise.all(exits)) assert.equal(signal, "SIGTERM");
});

test("SSH enrollment binds the expected host and principal independently of the returned deadline", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-enroll-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authority = new ClientDeviceAuthority(dir);
  await authority.initialize();
  const saved = { hostIdentity: "pinned", label: "linux" };
  const relay = new HostReadRelay(authority, () => ({ repository: { connection: async () => saved } }));
  t.after(() => relay.close());
  const gatewayId = authority.state.serverId;
  const hostId = randomUUID();
  const request = { deviceId: gatewayId, connectionId: "saved", hostId };
  const grant = { scope: "workspace", principalId: randomUUID(), hostId, expires: Date.now() + 86400000, deviceIcon: "ubuntu" };
  for (const other of [gatewayId, "invalid", randomUUID()]) {
    relay.contact = async () => ({ ...grant, hostId: other });
    await assert.rejects(relay.open(request), { code: "HOST_IDENTITY_INVALID" });
  }
  relay.contact = async () => ({ ...grant, principalId: "invalid" });
  await assert.rejects(relay.open(request), { code: "HOST_GRANT_INVALID" });
  relay.contact = async () => grant;
  assert.deepEqual(await relay.open(request), { hostId });
  assert.equal(Object.hasOwn(authority.state.hostShares[0], "expires"), false);
  relay.contact = () => assert.fail("the existing pinned route should be reused");
  assert.deepEqual(await relay.open(request), { hostId });
  const reopened = new ClientDeviceAuthority(dir);
  await reopened.initialize({ existingGrantsOnly: true });
  const restarted = new HostReadRelay(reopened, null);
  t.after(() => restarted.close());
  assert.equal(restarted.list()[0].deviceIcon, "ubuntu");
});

test("a reused SSH grant learns its icon on the first stream and keeps it across restarts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-host-icon-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authority = new ClientDeviceAuthority(dir);
  await authority.initialize();
  const hostId = randomUUID(), deviceId = authority.state.serverId;
  const saved = { connectionId: "saved", hostIdentity: "original", label: "Build" };
  let reported = "ubuntu", status = 200;
  const target = http.createServer((req, res) => {
    res.writeHead(status, { "Content-Type": "text/event-stream", "X-Corptie-Device-Icon": reported,
      "X-Private-Header": "not-for-forwarding" });
    res.end("event: stream-ready\ndata: {}\n\n");
  });
  const ssh = { repository: { connection: async () => saved },
    transport: { openBackendChannel: () => net.connect(target.address().port, "127.0.0.1") } };
  const relay = new HostReadRelay(authority, () => ssh);
  const gateway = http.createServer((req, res) => relay.proxy(req, res, hostId, req.url, () => ({ deviceId })));
  for (const server of [target, gateway]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  t.after(() => relay.close());
  const request = { deviceId, connectionId: saved.connectionId };
  relay.contact = async () => ({ hostId, principalId: randomUUID(), scope: "workspace" });
  await relay.open(request);
  assert.equal(relay.list()[0].deviceIcon, undefined);
  const saves = t.mock.method(authority, "save");
  const read = async (path = "/client/v2/events?inventoryMode=complete") => {
    const response = await fetch("http://127.0.0.1:" + gateway.address().port + path);
    assert.equal(response.status, status);
    assert.match(await response.text(), /stream-ready/);
    assert.equal(response.headers.has("x-private-header"), false);
    await authority.tail;
    return response.headers.get("x-corptie-device-icon");
  };
  assert.equal(await read(), "ubuntu");
  assert.equal(relay.list()[0].deviceIcon, "ubuntu");
  assert.equal(await read(), "ubuntu");
  assert.equal(await read("/client/v1/projects"), null);
  reported = "../bad.svg";
  assert.equal(await read(), null);
  reported = "debian";
  status = 403;
  assert.equal(await read(), null);
  assert.equal(relay.list()[0].deviceIcon, "ubuntu");
  assert.equal(saves.mock.callCount(), 1);
  status = 200;
  assert.equal(await read(), "debian");
  assert.equal(saves.mock.callCount(), 2);
  await relay.close();

  const reopened = new ClientDeviceAuthority(dir);
  await reopened.initialize();
  const restarted = new HostReadRelay(reopened, () => ssh);
  t.after(() => restarted.close());
  restarted.contact = () => assert.fail("reading the saved icon must not contact the host");
  assert.equal((await restarted.directory(deviceId))[0].deviceIcon, "debian");
  assert.deepEqual(await restarted.open(request), { hostId });
  const oldRoute = restarted.workspaceRoute(hostId, deviceId);
  saved.hostIdentity = "replacement";
  restarted.contact = async () => ({ hostId, principalId: randomUUID(), scope: "workspace", deviceIcon: "../invalid" });
  await restarted.open(request);
  await reopened.rememberHostIcon(oldRoute, "ubuntu");
  assert.equal(restarted.list()[0].deviceIcon, undefined);
});

test("trusted devices inherit live SSH workspaces with independent principals and revocable streams", async t => {
  async function host(options) {
    const dir = await mkdtemp(join(tmpdir(), "corptie-relay-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const authority = new ClientDeviceAuthority(dir);
    await authority.initialize();
    const gateway = new ClientDeviceGateway(authority, options);
    const server = http.createServer((req, res) => req.url.startsWith("/internal/")
      ? gateway.handleAdmin(req, res) : gateway.handle(req, res));
    server.on("upgrade", (req, socket, head) => gateway.upgrade(req, socket, head));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await gateway.close(); });
    const port = server.address().port;
    async function call(path, body, peer, principal, accept) {
      const headers = { "content-type": "application/json" };
      if (accept) headers.accept = accept;
      if (principal) headers["x-corptie-host-principal"] = principal;
      if (peer || path.startsWith("/internal/")) headers.authorization = "Bearer " + authority.adminToken;
      if (peer === "desktop") headers["x-corptie-local-client"] = "desktop";
      else if (peer) headers["x-corptie-relay-cloud-device-id"] = peer;
      const response = await fetch("http://127.0.0.1:" + port + path,
        { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }
    return { authority, gateway, port, call, relay: gateway.hostRelay };
  }
  const root = await realpath(await mkdtemp(join(tmpdir(), "relay-projects-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  let settings = { roots: [root] };
  const a = await host({ readAPI: { list: async (kind, params) => ({ items: ["A"], cursor: params.get("cursor") }) },
    controlAPI: { list: async kind => ({ kind, items: [{ id: "one" }] }), resourceRevision: () => 1 },
    worktreeAPI: {},
    sessionAPI: {
      managementSettings: {
        read: async route => ({ route }),
        write: async (route, input, principal, revalidate) => {
          revalidate();
          return { route, input, principal };
        }
      },
      capabilities: (identity, owner, options) => ({ owner, workspace: options.workspace, principal: identity.deviceId }),
      configuration: (identity, owner, input, authenticate, provider) => {
        assert.equal(identity.sshWorkspace, true);
        assert.equal(identity.deviceId, authenticate().deviceId);
        return { owner, input, provider, principal: identity.deviceId };
      },
      projectCommand(identity, projectId, action, input, authenticate) {
        assert.equal(identity.sshWorkspace, true);
        assert.equal(identity.deviceId, authenticate().deviceId);
        return { projectId, action, name: input.name, principal: identity.deviceId };
      },
      manageChat(id, action, input, authenticate) {
        return { id, action, title: input.title, principal: authenticate().deviceId };
      },
      projectWorkerSessionOptions: async (identity, projectId, query) => ({ projectId, providerId: query.get("providerId"), principal: identity.deviceId }),
      createProjectWorkerSession: async (identity, projectId, input, authenticate) => {
        assert.equal(identity.deviceId, authenticate().deviceId);
        return { projectId, title: input.title, principal: identity.deviceId };
      },
      entityCommands: { projectGit: async (action, input, identity, authenticate) => {
        assert.equal(identity.deviceId,authenticate().deviceId);
        return {schemaVersion:1,action,branch:input.maintenance?.branch};
      }},
      projectCreationOptions(identity) {
        return clientProjectCreationOptions({ store: this.store, entityCommands: this }, identity);
      },
      createProject: async (identity, input, authenticate) => ({ project: input.name, principal: authenticate().deviceId }),
      reliableMessage: async (identity, sessionId, input, authenticate) => {
        assert.equal(identity.deviceId, authenticate().deviceId);
        assert.equal(sessionId, "session-on-A");
        assert.equal(input.text, "hello A");
        return { messageId: "accepted-on-A" };
      },
      session: async sessionId => ({ sessionId }),
      fork: { preview: async (sessionId, itemId, actor) => ({ sessionId, itemId, actor: actor.actorId }) },
      store: { getRuntimeState: () => settings, setRuntimeState: (_, next) => { settings = next; }, listAgents: () => [] }
    } });
  a.gateway.resourceAPI = {
    list: async () => ({ items: [{ id: "artifact:one" }] }),
    command: async (identity, id, input) => {
      identity.revalidate();
      return { id, input, principal: identity.deviceId };
    }
  };
  const saved = { connectionId: "saved", hostIdentity: "pinned", label: "A" };
  const configPath = process.env.CORPTIE_TEST_RELAY_SSH_CONFIG;
  const pinnedTransport = configPath && new SshWorkspaceTransport({ spawnProcess: (binary, args, options) => {
    const adapted = [...args];
    adapted[adapted.length - 1] = adapted.at(-1).replace("47321", String(a.port));
    return spawn(binary, adapted, options);
  }, resolveConnection: async () => ({
    configPath, knownHostsPath: configPath + ".known_hosts", hostAlias: "relay-fixture",
    hostKeyAlias: "relay-fixture", hostIdentity: saved.hostIdentity
  }) });
  let reachable = true;
  const ssh = { repository: { connection: async () => saved }, transport: {
    async openBackendChannel(route) {
      if (pinnedTransport) return pinnedTransport.openBackendChannel(route);
      return net.connect(a.port, "127.0.0.1");
    },
    async execute(input) {
      if (!reachable) return { state: "unknown" };
      const { expectedHostIdentity, argv, stdin } = input;
      assert.equal(expectedHostIdentity, "pinned");
      const adapted = [...argv.slice(0, -1), argv.at(-1).replace("47321", String(a.port))];
      if (pinnedTransport) return pinnedTransport.execute({ ...input, argv: adapted });
      const child = spawn(adapted[0], adapted.slice(1));
      const output = [];
      child.stdout.on("data", data => output.push(data));
      child.stdin.end(stdin);
      const [exitCode] = await once(child, "close");
      return { state: "completed", exitCode, stdout: Buffer.concat(output).toString() };
    }
  } };
  const mac = await host({ getSshWorkspaceServices: () => ssh });
  const phone = randomUUID(), other = randomUUID();
  const { deviceId } = await mac.authority.registerCloudRelayPeer({ cloudDeviceId: phone, name: "Phone", deviceIcon: "iphone" });
  assert.equal(mac.authority.list().devices.find(d => d.id === deviceId).deviceIcon, "iphone");
  const second = await mac.authority.registerCloudRelayPeer({ cloudDeviceId: other, name: "Other" });
  const hostId = a.authority.state.serverId;
  const path = "/client/v1/hosts/" + hostId + "/api/client/v1/projects";
  const list = async (peer = phone) => (await mac.call("/client/v1/hosts", undefined, peer)).body.hosts;
  assert.equal((await mac.call("/internal/client-devices/host-read-invite", {})).status, 404);
  assert.equal((await mac.call("/internal/client-devices/share-host", { deviceId, connectionId: "saved" })).status, 404);
  assert.deepEqual(await list(), []);
  const desktop = await mac.call("/internal/client-devices/open-desktop-host", { connectionId: "saved" }, "desktop");
  assert.deepEqual(desktop, { status: 200, body: { hostId } });
  const desktopHosts = await list("desktop");
  assert.equal(desktopHosts[0].hostIdentity, saved.hostIdentity);
  const principal = desktopHosts[0].principalId;
  assert.deepEqual(await list(), [], "saving a credential does not publish the host");
  assert.equal((await mac.call(path, undefined, phone)).status, 403);
  const publish = async () => {
    const session = new AbortController();
    const stream = await fetch("http://127.0.0.1:" + mac.port + "/internal/client-devices/connected-host", {
      method: "POST", headers: { authorization: "Bearer " + mac.authority.adminToken,
        "content-type": "application/json", "x-corptie-local-client": "desktop" },
      body: JSON.stringify({ hostId, principalId: principal }), signal: session.signal
    });
    assert.equal(stream.status, 200);
    // Keep the desktop publication alive, like BackendTransport.holdConnection.
    // An unreferenced response body may be cancelled by fetch before the SSH upgrade.
    const reader = stream.body.getReader();
    assert.equal((await reader.read()).done, false);
    return async () => {
      const closed = once(mac.relay.connected.get(hostId).response, "close");
      await reader.cancel();
      session.abort();
      await closed;
    };
  };
  const disconnect = await publish();
  assert.equal((await mac.call(path, undefined, other)).status, 403, "each route must be enrolled first");
  const [otherWorkspace] = await list(other);
  assert.equal((await mac.call(path, undefined, other, otherWorkspace.principalId)).status, 200);
  assert.equal((await list()).length, 1);
  await disconnect();
  assert.deepEqual(await list(), []);
  assert.equal((await mac.call(path, undefined, phone)).status, 403);
  const finish = await publish();
  const [workspace] = (await mac.call("/client/v1/hosts", undefined, phone)).body.hosts;
  assert.equal(workspace.scope, "workspace");
  assert.equal(workspace.deviceIcon, await localDeviceIcon);
  assert.ok(workspace.principalId);
  assert.notEqual(workspace.principalId, otherWorkspace.principalId);
  const capabilities = path.replace(/projects$/, "capabilities");
  assert.equal(a.authority.canDeliverScheduledMessage(workspace.principalId), true);
  assert.equal(a.authority.canDeliverScheduledMessage(otherWorkspace.principalId), true);
  assert.equal(a.authority.canDeliverScheduledMessage(randomUUID()), false);
  const remoteFeatures = (await mac.call(capabilities, undefined, phone, workspace.principalId)).body;
  const localFeatures = (await a.call("/client/v1/capabilities", undefined, "desktop")).body;
  assert.deepEqual(remoteFeatures, localFeatures);
  for (const key of ["resourceLibrary", "worktreeSync", "controlRead", "controlWrite"]) {
    assert.equal(remoteFeatures[key], true);
  }
  const resources = path.replace(/projects$/, "resources");
  assert.deepEqual(await mac.call(resources, undefined, phone, workspace.principalId),
    { status: 200, body: { items: [{ id: "artifact:one" }] } });
  assert.deepEqual(await mac.call(resources + "/artifact:one/commands", { action: "keep" }, phone, workspace.principalId),
    { status: 200, body: { id: "artifact:one", input: { action: "keep" }, principal: workspace.principalId } });
  assert.equal((await mac.call(resources, undefined, other, workspace.principalId)).status, 403);
  for (const kind of ["agents", "skills", "automations"]) {
    assert.deepEqual(await mac.call(path.replace(/projects$/, "control/" + kind), undefined, phone),
      { status: 200, body: { kind, items: [{ id: "one" }] } });
  }
  const proxy = path.replace(/projects$/, "settings/proxy");
  assert.deepEqual((await mac.call(proxy, undefined, phone)).body.value, { route: ["proxy"] });
  assert.deepEqual((await mac.call(proxy, { enabled: true }, phone)).body.value,
    { route: ["proxy"], input: { enabled: true }, principal: workspace.principalId });
  const deleteProject = path + "/work:first/delete";
  assert.deepEqual(await mac.call(deleteProject, {}, phone, workspace.principalId),
    { status: 202, body: { projectId: "work:first", action: "delete", principal: workspace.principalId } });
  assert.equal((await mac.call(deleteProject, {}, "desktop", workspace.principalId)).status, 403);
  assert.deepEqual(await mac.call(deleteProject, {}, "desktop", principal),
    { status: 202, body: { projectId: "work:first", action: "delete", principal } });
  const updateProject = path + "/work:first/update";
  const renameChat = path.replace(/projects$/, "chats/chat:first/rename");
  assert.deepEqual(await mac.call(updateProject, { name: "Edited" }, phone, workspace.principalId),
    { status: 202, body: { projectId: "work:first", action: "update", name: "Edited", principal: workspace.principalId } });
  assert.deepEqual(await mac.call(renameChat, { title: "Title" }, phone, workspace.principalId),
    { status: 200, body: { id: "chat:first", action: "rename", title: "Title", principal: workspace.principalId } });
  assert.equal((await mac.call(updateProject, { name: "Denied" }, phone, principal)).status, 403);
  assert.equal((await mac.call(renameChat, { title: "Denied" }, other, workspace.principalId)).status, 403);
  const created = await mac.call(path + "/create", { name: "on A" }, phone);
  assert.deepEqual(created, { status: 202, body: { project: "on A", principal: workspace.principalId } });
  assert.deepEqual(await mac.call(path + "/create", { name: "other" }, other),
    { status: 202, body: { project: "other", principal: otherWorkspace.principalId } });
  assert.equal(desktopHosts[0].hostId, hostId);
  assert.notEqual(principal, workspace.principalId);
  assert.equal(workspace.connectionId, undefined);
  assert.equal(workspace.hostIdentity, undefined);
  assert.equal((await mac.call(path, undefined, phone, principal)).status, 403);
  assert.equal((await mac.call(path + "/browse-directory", { path: "/" }, phone)).status, 200);
  assert.equal((await mac.call(path + "/git/options", { maintenance: { branch: "develop" } }, phone)).status, 200);
  assert.equal((await mac.call(path + "/git/unknown", {}, phone)).status, 403);
  const owner = "logical:one";
  const sessionURL = "/client/v1/hosts/" + hostId + "/api/client/v1/sessions/" + owner;
  const preview = "/client/v1/sessions/" + owner + "/fork?itemId=msg";
  for (const [peer, key] of [[phone, workspace.principalId], ["desktop", principal]]) {
    assert.deepEqual(await mac.call(sessionURL + "/fork?itemId=msg", undefined, peer, key),
      { status: 200, body: { sessionId: owner, itemId: "msg", actor: "user:paired-device:" + key } });
  }
  assert.equal((await a.call(preview, undefined, "desktop")).status, 200);
  assert.deepEqual(await mac.call(sessionURL + "/capabilities", undefined, "desktop", principal,
    "application/json; profile=corptie-workspace-session"), { status: 200, body: { owner, workspace: true, principal } });
  assert.deepEqual(await mac.call(sessionURL + "/composer?providerId=engine", undefined, "desktop", principal),
    { status: 200, body: { owner, provider: "engine", input: null, principal } });
  const command = { expectedRoutingVersion: 7, serviceTier: "priority" };
  assert.deepEqual(await mac.call(sessionURL + "/composer", command, "desktop", principal),
    { status: 200, body: { owner, provider: null, input: command, principal } });
  assert.equal((await mac.call(sessionURL + "/composer", command, "desktop", workspace.principalId)).status, 403);
  assert.equal((await mac.call(sessionURL + "/composer?providerId=engine&other=true", undefined, "desktop", principal)).status, 403);
  const workerSessionURL = path + "/work:first/worker-sessions";
  assert.deepEqual(await mac.call(workerSessionURL, undefined, "desktop", principal),
    { status: 200, body: { projectId: "work:first", providerId: null, principal } });
  assert.equal((await mac.call(workerSessionURL, undefined, "desktop", workspace.principalId)).status, 403);
  assert.equal((await mac.call(workerSessionURL, { title: "stale" }, "desktop", workspace.principalId)).status, 403);
  assert.deepEqual(await mac.call(workerSessionURL + "?providerId=engine", undefined, "desktop", principal),
    { status: 200, body: { projectId: "work:first", providerId: "engine", principal } });
  assert.deepEqual(await mac.call(workerSessionURL, { title: "First" }, "desktop", principal),
    { status: 202, body: { projectId: "work:first", title: "First", principal } });
  assert.equal((await mac.call(path, undefined, "desktop")).status, 200);
  const folders = "/client/v1/settings/project-directories";
  const forwarded = "/client/v1/hosts/" + hostId + "/api" + folders;
  assert.deepEqual((await mac.call(path + "/create", undefined, "desktop")).body.directoryRoots, [root]);
  assert.deepEqual(await mac.call(forwarded, undefined, phone, workspace.principalId), await a.call(folders, undefined, "desktop"));
  const nextRoot = await mkdtemp(join(root, "settings-"));
  assert.equal((await mac.call(forwarded, { roots: [nextRoot] }, phone, principal)).status, 403);
  assert.deepEqual(settings.roots, [root]);
  assert.equal((await mac.call(forwarded, { roots: [nextRoot] }, phone, workspace.principalId)).status, 200);
  assert.deepEqual((await a.call(folders, undefined, "desktop")).body.roots, [nextRoot]);
  assert.deepEqual((await mac.call(path + "/create", undefined, other, otherWorkspace.principalId)).body.directoryRoots, [nextRoot]);
  assert.equal((await mac.call(path + "/browse-directory", {}, phone, workspace.principalId)).body.path, nextRoot);
  for (const action of ["options","refresh","switch-preview","switch","port-preview","port"]) {
    const routed = await mac.call(path+"/git/"+action,{maintenance:{branch:"develop"}},"desktop");
    assert.equal(routed.status,200);
    assert.deepEqual(routed.body,{schemaVersion:1,action,branch:"develop"});
  }
  assert.equal((await mac.call(path+"/git/unknown",{},"desktop")).status,403);
  const outside = await mac.call(path + "/browse-directory", { path: "/" }, "desktop");
  assert.equal(outside.status, 200);
  assert.equal(outside.body.path, "/");
  assert.equal(outside.body.parent, null);
  execFileSync("git", ["-C", root, "init", "--quiet"]);
  const nested = await mkdtemp(join(root, "nested-"));
  const picker = await mac.call(path + "/browse-directory", { path: nested, checkProjectRoot: true }, "desktop");
  assert.equal(picker.body.path, nested);
  assert.deepEqual(picker.body.gitRestriction, { kind: "subdirectory", mainPath: root });
  const ordinary = await a.call("/client/v1/projects/browse-directory", { path: "/" }, "desktop");
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.body.path, outside.body.path);
  assert.equal(ordinary.body.parent, null);
  const forged = await a.call("/client/v1/projects/browse-directory", { path: "/", sshWorkspace: true });
  assert.equal(forged.status, 401);
  assert.equal(mac.relay.workspaceRoute(hostId, deviceId)?.principalId, workspace.principalId);
  const ws = new WebSocket("ws://127.0.0.1:" + mac.port + "/client/v1/hosts/" + hostId + "/api/session-sync", "corptie.session.v1",
    { headers: { authorization: "Bearer " + mac.authority.adminToken, "x-corptie-relay-cloud-device-id": phone,
      "x-corptie-host-principal": workspace.principalId }, handshakeTimeout: 5000 });
  await once(ws, "open");
  async function exchange(frame) {
    const next = once(ws, "message");
    ws.send(JSON.stringify(frame));
    return JSON.parse((await next)[0].toString());
  }
  assert.equal((await exchange({ type: "hello","version":1,"interactionVersion":1 })).type, "ready");
  const receipt = await exchange({ type: "command", commandId: "test-message", sessionId: "session-on-A", operation: "send",
    params: { clientMessageId: "test-client-message", text: "hello A" } });
  assert.equal(receipt.messageId, "accepted-on-A");
  const events = await fetch("http://127.0.0.1:" + mac.port + "/client/v1/hosts/" + hostId + "/api/client/v1/events", {
    headers: { authorization: "Bearer " + mac.authority.adminToken, "x-corptie-relay-cloud-device-id": phone },
    signal: AbortSignal.timeout(10000)
  });
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /event: reset/);
  const closed = once(ws, "close");
  reachable = false;
  await mac.authority.revoke(deviceId);
  await closed;
  assert.equal((await mac.call("/client/v1/hosts", undefined, phone)).status, 401);
  assert.equal((await mac.call(resources, undefined, phone)).status, 401);
  assert.equal((await mac.call(path + "/create", { name: "revoked" }, phone)).status, 401);
  assert.equal((await list("desktop")).length, 1);
  await mac.relay.retryReleases();
  assert.equal(mac.authority.state.pendingHostReleases.length, 1);
  reachable = true;
  await mac.relay.retryReleases();
  assert.equal(mac.authority.state.pendingHostReleases.length, 0);
  assert.throws(() => a.authority.messageGrantRevision(workspace.principalId), { code: "DEVICE_REVOKED" });
  assert.equal(a.authority.canDeliverScheduledMessage(workspace.principalId), false);
  assert.equal(a.authority.canDeliverScheduledMessage(otherWorkspace.principalId), true);
  assert.equal((await list(other))[0].principalId, otherWorkspace.principalId);
  const grants = (await a.call("/internal/client-devices")).body.incomingHostGrants;
  const grant = grants.find(g => g.deviceId === second.deviceId);
  assert.equal(Object.hasOwn(grant, "expires"), false);
  assert.ok(a.authority.messageGrantRevision(otherWorkspace.principalId) > 0);
  await a.call("/internal/client-devices/revoke-incoming-host", { gatewayId: grant.gatewayId, deviceId: second.deviceId });
  assert.throws(() => a.authority.messageGrantRevision(otherWorkspace.principalId), { code: "DEVICE_REVOKED" });
  assert.equal(a.authority.canDeliverScheduledMessage(otherWorkspace.principalId), false);
  assert.equal((await mac.call(path + "/create", { name: "revoked" }, other)).status, 403);
  await finish();
});

test("trusted clients share business routes without access to internal controls", () => {
  for (const [method, suffix] of [
    ["GET", "sessions/logical:one/fork?itemId=item"],
    ["GET", "worker-sessions/task/deletion"], ["POST", "worker-sessions/task/update"],
    ["POST", "worker-sessions/task/archive"], ["POST", "worker-sessions/task/delete"],
    ["GET", "worker-sessions/task/artifacts"], ["POST", "worker-sessions/task/artifacts/a/publish"],
    ["GET", "worker-sessions/task/execution-checklist"], ["POST", "worker-sessions/task/execution-checklist"],
    ["GET", "worker-sessions/task/verification-budgets"], ["POST", "worker-sessions/task/verification-budgets/b/extend"],
    ["GET", "child-progress/notices"], ["GET", "child-deliveries/job"],
    ["POST", "child-deliveries/job/retry"], ["POST", "child-deliveries/job/withdraw"]
  ]) assert.equal(workspacePath(method, "/client/v1/" + suffix), true, suffix);
  for (const suffix of ["hosts", "auth/refresh", "host-grants/owner-endpoint", "pairing/claim", "child-deliveries/job/other"]) {
    for (const method of ["POST", "GET"]) assert.equal(workspacePath(method, "/client/v1/" + suffix), false, suffix);
  }
  assert.equal(workspacePath("GET", "/client/v1/projects/p/session-hierarchy?limit=50"), true);
  assert.equal(workspacePath("GET", "/client/v1/sessions/logical:one/coordination-history"), true);
  assert.equal(workspacePath("POST", "/client/v1/sessions/logical:one/coordination-history"), false);
  assert.equal(workspacePath("POST", "/client/v1/sessions/logical:one/composer"), true);
  assert.equal(workspacePath("POST", "/client/v1/sessions/logical:one/update"), true);
  assert.equal(workspacePath("DELETE", "/client/v1/sessions/logical:one/messages/message:a"), true);
  assert.equal(workspacePath("DELETE", "/client/v1/sessions/logical:one/messages"), false);
  assert.equal(workspacePath("POST", "/client/v1/projects/p/session-hierarchy"), false);
  assert.equal(workspacePath("POST", "/client/v1/projects/%2e%2e/worker-sessions"), false);
  for (const route of ["management", "deletion", "startup-recovery"]) {
    assert.equal(workspacePath("GET", "/client/v1/sessions/logical:one/" + route), true);
  }
  for (const route of ["archive", "delete", "startup-recovery"]) {
    assert.equal(workspacePath("POST", "/client/v1/sessions/logical:one/" + route), true);
    assert.equal(workspacePath("POST", "/client/v1/sessions/a%2Fb/" + route), false);
  }
  assert.equal(workspacePath("POST", "/client/v1/worker-sessions/logical:one/restart"), true);
  assert.equal(workspacePath("GET", "/client/v1/worker-session-deletion-operations/job"), true);
  assert.equal(workspacePath("POST", "/client/v1/chats/chat:one/delete"), true);
  assert.equal(workspacePath("GET", "/client/v1/chats/chat:one/delete"), false);
  assert.equal(workspacePath("POST", "/client/v1/session-cleanups"), true);
  assert.equal(workspacePath("POST", "/client/v1/projects/p/delete"), true);
  assert.equal(workspacePath("GET", "/client/v1/projects/p/delete"), false);
  assert.equal(workspacePath("POST", "/client/v1/projects/%2e%2e/delete"), false);
  assert.equal(workspacePath("POST", "/client/v1/session-cleanups/preview"), true);
  assert.equal(workspacePath("POST", "/client/v1/session-cleanups/notices"), true);
  for (const route of ["child-delivery", "child-deliveries"]) {
    const path = "/client/v1/sessions/logical:one/" + route;
    for (const method of ["GET", "POST"]) {
      assert.equal(workspacePath(method, path), true);
    }
  }
  for (const [method, path] of [
    ["GET", ""], ["GET", "/projects"], ["GET", "/artifact:report?version=2"],
    ["GET", "/artifact%3Areport/read?version=2&referenceId=reference%3Aone"],
    ["POST", ""], ["POST", "/artifact:report/commands"]
  ]) {
    const endpoint = "/client/v1/resources" + path;
    assert.equal(workspacePath(method, endpoint), true);
  }
  for (const path of ["artifact:report/local-file", "artifact:report/reveal", "artifact:report%2Fsecret/read", "artifact:report/commands"]) {
    assert.equal(workspacePath("GET", "/client/v1/resources/" + path), false);
  }
  assert.equal(workspacePath("POST", "/client/v1/resources/artifact:one/read"), false);
  const trees = "/client/v1/worktrees/repositories";
  for (const [method,suffix] of [
    ["GET",""], ["GET","/r/worktrees/t/diff?path=dir%2Ffoo%2Bbar"], ["GET","/r/worktrees/t/local-state"],
    ["POST","/r/integration-candidates"], ["POST","/r/workspaces/t/actions/commit-prepare"],
    ["POST","/r/worktrees/t/delete"], ["POST","/r/branches"]
  ]) {
    assert.equal(workspacePath(method, trees + suffix), true, suffix);
  }
  assert.equal(workspacePath("POST", trees + "/r/worktrees/t/diff"), false);
  assert.equal(workspacePath("POST", trees + "/r/workspaces/t/actions/shell"), false);
  const job = "/client/v1/worktrees/jobs/job:one/actions/";
  assert.equal(workspacePath("POST", job + "retry"), true);
  assert.equal(workspacePath("POST", job + "confirm"), false);
  assert.equal(workspacePath("POST", "/internal/client-devices/share-host"), false);
});

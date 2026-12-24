import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import timers, { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { backendReleaseSource, compareBackendRelease } from "../src/application/backendBuildInfo.mjs";
import { BackendRuntimeMaintenance } from "../src/application/backendRuntimeMaintenance.mjs";
import { BackendUpgradeService, handleBackendUpgrade } from "../src/application/backendUpgradeService.mjs";
import { archiveName, assertUpgradeReady, parseLauncher, replaceRelease, verifyManifest, waitForUpgradeTarget } from "../src/runtime/backendUpgradeRunner.mjs";
import { bundleLinuxArchive, colimaProxyArgs, releaseMetadata, signLinuxArchive } from "../../../scripts/package-backend-release.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const { build, source } = releaseMetadata("0.5.4", "b".repeat(40), {
  CORPTIE_BACKEND_UPDATE_BASE_URL: "https://releases.invalid/backend",
  CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: key
});
const installed = { ...build, commit: "a".repeat(40), buildId: "previous", schemaVersion: build.schemaVersion - 1 };
const normal = "interruptPendingApprovals", force = "interruptAll";
const host = { connectionId: "ssh-connection:" + randomUUID(), expectedHostIdentity: "ssh-host:" + "1".repeat(64) };
const serverId = randomUUID();
const archive = Buffer.from([0, 1, 2, 0xff, 4, 5]);
const manifest = { ...build, platform: "linux", libc: "glibc", arch: "x64",
  sha256: createHash("sha256").update(archive).digest("hex"), size: archive.length, supersedes: ["previous"] };
function envelope(value = manifest) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { payload: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64") };
}

test("the shipped inspection bootstrap runs without a remote project or application dependencies", async () => {
  // Run the same argv that would be sent over SSH in an empty home. Never
  // contact an existing local service, even when a developer has one running.
  const service = new BackendUpgradeService({
    async execute({ argv }) {
      const [, mode, flag, sourceText, payload] = argv;
      const offline = 'globalThis.fetch = async () => { throw { cause: { code: "ECONNREFUSED" } }; };\n';
      const { stdout } = await promisify(execFile)(process.execPath, [mode, flag, offline + sourceText, payload],
        { cwd: tmpdir(), env: { HOME: join(tmpdir(), randomUUID()) }, timeout: 10000 });
      return { state: "completed", exitCode: 0, stdout };
    }
  }, { build, source });
  const result = await service.inspect(host, null);
  assert.ok(["not_installed", "unsupported_platform"].includes(result.state));
});

test("build order is explicit even at the same marketing version", () => {
  assert.equal(compareBackendRelease(build, build), "current");
  assert.equal(compareBackendRelease(installed, build), "release_conflict");
  assert.equal(compareBackendRelease(installed, build, ["previous"]), "available");
  assert.equal(compareBackendRelease({ ...installed, version: "0.12.0" }, build, ["previous"]), "newer");
  assert.equal(compareBackendRelease({ ...installed, schemaVersion: build.schemaVersion + 1 }, build), "newer");
  assert.equal(compareBackendRelease({ ...installed, channel: "development" }, build), "channel_mismatch");
  assert.equal(compareBackendRelease({}, build), "requires_adoption");
  assert.equal(compareBackendRelease(installed, {}), "release_unavailable");
  assert.throws(() => releaseMetadata(build.version, build.commit, {
    CORPTIE_BACKEND_UPDATE_BASE_URL: "http://releases.invalid", CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: key
  }));
});

test("signature binds platform, target, digest and predecessor list", () => {
  const signed = envelope();
  assert.deepEqual(verifyManifest(signed, key, build, "x64"), manifest);
  assert.throws(() => verifyManifest({ ...signed, payload: envelope({ ...manifest, supersedes: [] }).payload },
    key, build, "x64"), { upgradeCode: "invalid_signature" });
  assert.throws(() => verifyManifest(signed, key, build, "arm64"), { upgradeCode: "release_conflict" });
  assert.throws(() => verifyManifest(signed, key, installed, "x64"), { upgradeCode: "release_conflict" });
  assert.throws(() => verifyManifest(envelope({ ...manifest, size: 0 }), key, build, "x64"));
  assert.throws(() => archiveName("../other", "arm64"));
  assert.throws(() => archiveName(build.buildId, "ppc64"));
});

test("the host signs only for its configured key and publishes an immutable Linux x64 pair", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-backend-sign-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "input"), seed = join(dir, "seed");
  await writeFile(file, archive);
  await writeFile(seed, privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("base64"), { mode: 0o600 });
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  await assert.rejects(signLinuxArchive(file, dir, { build, source: { ...source, publicKey: other.toString("base64") } }, seed),
    /does not match/);
  const name = join(dir, archiveName(build.buildId, "x64"));
  await signLinuxArchive(file, dir, { build, source }, seed);
  const signed = JSON.parse(await readFile(name + ".json", "utf8"));
  const metadata = verifyManifest(signed, key, build, "x64");
  assert.equal(metadata.sha256, manifest.sha256);
  assert.equal(metadata.size, archive.length);
  await writeFile(file, "replacement");
  await assert.rejects(signLinuxArchive(file, dir, { build, source }, seed), { code: "EEXIST" });
  assert.deepEqual(await readFile(name), archive);
  assert.deepEqual(JSON.parse(await readFile(name + ".json", "utf8")), signed);
});

const launcher = [
  "#!/bin/sh", "set -eu", 'release="$HOME/.local/share/corptie/releases/previous"',
  'git_root="$release/git-linux-2.56.1/usr"', 'export PATH="$git_root/bin:$PATH"',
  'export GIT_EXEC_PATH="$git_root/lib/git-core"', 'export GIT_TEMPLATE_DIR="$git_root/share/git-core/templates"',
  "export CORPTIE_ENV=production", 'export CORPTIE_DATA_ROOT="$HOME/.local/share/corptie/data"',
  'cd "$release/apps/backend"', 'exec "$release/node" src/server.mjs', ""
].join("\n");

test("legacy release pointer preserves the pinned Git and data paths over consecutive upgrades", () => {
  const next = replaceRelease(launcher, build.buildId);
  assert.equal(parseLauncher(next).release, build.buildId);
  assert.equal(parseLauncher(replaceRelease(next, "again")).git, parseLauncher(launcher).git);
  assert.ok(next.includes('export CORPTIE_DATA_ROOT="$HOME/.local/share/corptie/data"'));
  assert.throws(() => replaceRelease(launcher, "../../outside"));
  assert.throws(() => parseLauncher(launcher + "exit 1\n"), { upgradeCode: "launcher_unsupported" });
  assert.throws(() => parseLauncher(launcher.replace("production", "development")));
});

test("maintenance drains earlier requests, blocks new work and expires without a supervisor", async () => {
  const gate = new BackendRuntimeMaintenance();
  const response = new EventEmitter();
  assert.ok(gate.admit({ method: "POST", url: "/client/v1/projects" }, response));
  let inspections = 0;
  const preparing = gate.prepare("first", () => { inspections++; return []; }, { leaseMs: 15 });
  assert.equal(inspections, 0);
  assert.equal(gate.admit({ method: "POST" }, response), false);
  assert.ok(gate.admit({ method: "GET", url: "/health" }, response));
  assert.ok(gate.admit({ method: "GET", url: "/client/v1/host-grants/owner-endpoint" }, response));
  await assert.rejects(gate.guard(() => true)(), { code: "BACKEND_MAINTENANCE" });
  assert.equal(await gate.guard(() => true, { skip: true })(), undefined);
  assert.equal((await gate.prepare("other", () => [])).state, "busy");
  response.emit("finish");
  response.emit("close");
  assert.equal((await preparing).state, "prepared");
  assert.equal(inspections, 1);
  gate.release("other");
  assert.ok(gate.active);
  await delay(30);
  assert.equal(await gate.guard(() => true)(), true);
  assert.equal((await gate.prepare("busy", async () => [{ kind: "agent_work_queue", count: 1 }])).state, "busy");
  assert.equal(gate.active, false);
  assert.equal((await gate.prepare("timeout", () => new Promise(() => {}), { timeoutMs: 5 })).state, "busy");
  assert.equal(gate.active, false);
  gate.stopping();
  assert.equal((await gate.prepare("stopping", () => [])).state, "busy");
});

function fixture({ remote = {}, bytes = archive, signed = envelope(), lost = false, activation,
  updateSource = source, download, workload, owner } = {}) {
  const calls = [], requests = [], activationPolicies = [];
  const info = { state: "inspected", arch: "x64", current: installed, manager: "standalone",
    release: "previous", pid: 123, ownershipId: "owner", serverId, ...remote };
  const execute = async ({ connectionRef, expectedHostIdentity, fresh, argv, inputStream, onOutput }) => {
    assert.equal(connectionRef, host.connectionId);
    assert.equal(expectedHostIdentity, host.expectedHostIdentity);
    assert.equal(fresh, true);
    assert.equal(argv[0], "node");
    const input = JSON.parse(Buffer.from(argv.at(-1), "base64url"));
    assert.ok(!JSON.stringify(input).includes("sig=temporary"));
    calls.push(input.action);
    const ok = value => ({ state: "completed", exitCode: 0, stdout: JSON.stringify(value) + "\n" });
    if (input.action === "inspect") return ok(info);
    if (input.action === "wait") {
      assert.equal(input.current.pid, info.pid);
      assert.equal(input.current.serverId, info.serverId);
      return ok(await waitForUpgradeTarget(input, { ...info, ...workload?.() }, owner ?? (() => assert.fail("unexpected stop"))));
    }
    if (input.action === "discard") return ok({ state: "cancelled" });
    if (input.action === "stage") {
      const chunks = [];
      for await (const chunk of inputStream) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), archive);
      return ok({ state: "staged" });
    }
    assert.equal(input.action, "activate");
    activationPolicies.push(input.workloadPolicy);
    assert.equal(input.expectedServerId, serverId);
    assert.equal(input.current.release, "previous");
    onOutput({ data: Buffer.from('{"state":"back') });
    onOutput({ data: Buffer.from('ing_up"}\n') });
    if (lost) return { state: "interrupted", exitCode: null };
    return ok(activation ?? { state: "completed", serverId });
  };
  const fetcher = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    assert.ok(url.startsWith(source.baseURL + "/" + archiveName(build.buildId, "x64")));
    return new Response(url.endsWith(".json") ? JSON.stringify(signed) : bytes);
  };
  const service = new BackendUpgradeService({ execute, executeTransfer: execute },
    { build, source: updateSource, fetcher: download ?? fetcher });
  return { service, calls, info, requests, activationPolicies };
}

test("Colima resolves the proxy from the VM root even when the checkout is not mounted", () => {
  const settings = "  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n";
  const args = colimaProxyArgs(settings, (command, argv, options) => {
    assert.equal(command, "colima");
    assert.deepEqual(argv, ["ssh", "--", "getent", "hosts", "host.lima.internal"]);
    assert.equal(options.cwd, "/");
    return "192.168.5.2   host.lima.internal\n";
  });
  assert.deepEqual(args, ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
    .flatMap(name => ["-e", name + "=http://192.168.5.2:7890"]));
  assert.throws(() => colimaProxyArgs(settings, () => ""), /Cannot resolve Colima host proxy/);
});

test("Colima skips gateway lookup for disabled or non-loopback proxies", () => {
  const unexpected = () => assert.fail("Unexpected Colima invocation");
  assert.deepEqual(colimaProxyArgs("HTTPSEnable : 0\nHTTPSPort : 7890\nHTTPSProxy : 127.0.0.1", unexpected), []);
  assert.deepEqual(colimaProxyArgs("HTTPSEnable : 1\nHTTPSPort : 7890\nHTTPSProxy : proxy.example", unexpected), []);
});

test("local production upgrades use the bundled pair without network access or a persistent signing seed", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-local-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "input");
  const pkg = join(dir, "package.json");
  await writeFile(file, archive);
  await writeFile(pkg, JSON.stringify({ name: "@corptie/backend" }));
  await bundleLinuxArchive(file, dir, build);
  const staged = JSON.parse(await readFile(pkg, "utf8"));
  assert.deepEqual(staged.corptieRelease, build);
  const updates = staged.corptieBackendUpdates;
  assert.deepEqual(Object.keys(updates).sort(), ["bundled", "publicKey"]);
  const updateSource = backendReleaseSource(updates, dir);
  const name = archiveName(build.buildId, "x64");
  assert.deepEqual((await readdir(join(dir, "releases"))).sort(), [name, name + ".json"]);
  const local = join(dir, "releases", name);
  const remote = { current: { ...installed, version: "0.5.3" } };
  const { service, calls, requests } = fixture({ updateSource, remote });
  const check = () => service.inspect(host, serverId);
  const offer = await check();
  assert.equal(offer.state, "available");
  assert.ok(!JSON.stringify(offer).includes(dir));
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {})).state, "completed");
  assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "activate"]);
  const retry = await check();
  await writeFile(local, Buffer.alloc(archive.length));
  assert.equal((await service.run(host, serverId, retry.inspectionId, randomUUID(), normal, () => {})).state, "invalid_archive");
  assert.equal(calls.filter(action => action === "activate").length, 1);
  await rm(local);
  assert.equal((await check()).state, "release_unavailable");
  await symlink(file, local);
  assert.equal((await check()).state, "invalid_archive");
  await writeFile(local + ".json", JSON.stringify(envelope()));
  assert.equal((await check()).state, "invalid_signature");
  await rm(local + ".json");
  assert.equal((await check()).state, "release_unavailable");
  assert.deepEqual(requests, []);
});

const githubSource = { ...source, baseURL: "https://github.com/soapjk/corptie/releases/download/v" + build.version };
const assetHost = "https://release-assets.githubusercontent.com/github-production-release-asset/";

test("pinned GitHub assets follow one short-lived redirect per file without exposing it to SSH", async () => {
  const urls = [];
  const name = archiveName(build.buildId, "x64");
  const { service, calls } = fixture({ updateSource: githubSource, async download(url, options) {
    urls.push(url);
    if (url.startsWith(githubSource.baseURL + "/")) {
      assert.equal(options.redirect, "manual");
      return Response.redirect(assetHost + (url.endsWith(".json") ? "manifest" : "archive") + "?sig=temporary", 302);
    }
    assert.equal(options.redirect, "error");
    assert.equal(options.headers?.authorization, undefined);
    return new Response(url.includes("manifest") ? JSON.stringify(envelope()) : archive);
  } });
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.ok(!JSON.stringify(offer).includes("temporary"));
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {})).state, "completed");
  assert.deepEqual(urls, [githubSource.baseURL + "/" + name + ".json", assetHost + "manifest?sig=temporary",
    githubSource.baseURL + "/" + name, assetHost + "archive?sig=temporary"]);
  assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "activate"]);
});

test("untrusted redirects cannot supply a manifest or an archive", async () => {
  for (const location of ["http://release-assets.githubusercontent.com/github-production-release-asset/file",
    "https://release-assets.githubusercontent.com.evil.invalid/file", "https://release-assets.githubusercontent.com@evil.invalid/file",
    assetHost + "../other", "https://127.0.0.1/file", "https://github.com/other/repo", assetHost + "asset#fragment"]) {
    let attempts = 0;
    const { service } = fixture({ updateSource: githubSource, async download() {
      attempts++;
      return Response.redirect(location, 302);
    } });
    assert.equal((await service.inspect(host, serverId)).state, "release_unavailable");
    assert.equal(attempts, 1);
  }
  const { service, calls } = fixture({ updateSource: githubSource, async download(url) {
    return url.endsWith(".json") ? new Response(JSON.stringify(envelope())) : Response.redirect("https://evil.invalid/file");
  } });
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {})).state, "release_unavailable");
  assert.deepEqual(calls, ["inspect", "wait"]);
});

test("one confirmation binds a device and streams a single activation even on repeated submission", async () => {
  const { service, calls, requests } = fixture();
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.equal(requests.length, 1);
  assert.equal(JSON.stringify(offer).includes("releases.invalid"), false);
  const id = randomUUID(), phases = [];
  const submit = () => service.run(host, serverId, offer.inspectionId, id, normal, p => phases.push(p.state));
  assert.equal((await service.run({ ...host, connectionId: "changed" },
    serverId, offer.inspectionId, id, normal, () => {})).state, "inspection_changed");
  const first = submit();
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {})).state, "in_progress");
  const [a, b] = await Promise.all([first, submit()]);
  assert.equal(a.state, "completed");
  assert.deepEqual(b, a);
  assert.ok(phases.includes("backing_up"));
  assert.ok(phases.indexOf("verifying") < phases.indexOf("activating"));
  assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "activate"]);
  assert.deepEqual(await submit(), a);
  assert.equal(requests.length, 2);
  assert.equal(service.cancel(host, id).state, "cancel_unavailable");
});

const occupied = { state: "busy", blockers: [{ kind: "active_session_turns", count: 2 }] };

test("force drains requests and keeps the maintenance lease, but never overrides a store or supervisor conflict", async () => {
  const gate = new BackendRuntimeMaintenance();
  const options = { workloadPolicy: force };
  const response = new EventEmitter();
  assert.equal(gate.admit({ method: "POST" }, response), true);
  const pending = gate.prepare("one", async () => occupied.blockers, options);
  assert.equal(gate.admit({ method: "POST" }, new EventEmitter()), false);
  response.emit("finish");
  assert.equal((await pending).state, "prepared");
  assert.equal((await gate.prepare("two", () => [], options)).state, "busy");
  assert.equal(gate.active, true);
  gate.release("one");
  const queue = { state: "busy", blockers: [{ kind: "agent_work_queue", count: 1 }] };
  // An installed owner that reports only counts must still support explicit
  // interruption. A bare busy state never proves the owner drained requests.
  for (const expected of ["inspected", "prepared"]) {
    assert.doesNotThrow(() => assertUpgradeReady(queue, expected, force));
    assert.throws(() => assertUpgradeReady(queue, expected, normal), { upgradeCode: "busy" });
    assert.throws(() => assertUpgradeReady({ state: "busy" }, expected, force), { upgradeCode: "busy" });
  }
  for (const kind of ["store_busy", "inspection_timeout", "future_blocker"]) {
    const blockers = [...queue.blockers, { kind, count: 1 }];
    const response = await gate.prepare("blocked", () => blockers, options);
    assert.throws(() => assertUpgradeReady(response, "prepared", force), { upgradeCode: "busy" });
    assert.equal(gate.active, false);
  }
  gate.stopping();
  assert.equal(gate.admit({ method: "POST" }, new EventEmitter()), false);
});

test("forcing from the start checks the host twice and does not interrupt approvals before verification", async () => {
  const { service, calls, activationPolicies } = fixture({ workload: () => occupied, remote: { canInterruptApprovals: true } });
  const { inspectionId } = await service.inspect(host, serverId);
  const operation = randomUUID(), events = [];
  const result = await service.run(host, serverId, inspectionId, operation, force, p => events.push(p.state));
  assert.equal(result.state, "completed");
  assert.ok(!events.includes("waiting_for_idle"));
  assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "activate"]);
  assert.deepEqual(activationPolicies, [force]);
  assert.equal((await service.run(host, serverId, inspectionId, operation, normal, () => {})).state, "inspection_changed");
  assert.equal(service.force(host, serverId, inspectionId, operation).state, "force_unavailable");
});

test("a confirmed wait is upgraded in place before or after staging, with bounded private details", async () => {
  for (const staged of [false, true]) {
    const detail = { project: "Corptie\n", session: "队列", reason: "receipt_pending", elapsedSeconds: 42,
      text: "private message", path: "/secret" };
    const queue = { state: "busy", blockers: [{ kind: "agent_work_queue", count: 9, details: Array(9).fill(detail) }] };
    let checks = 0;
    const { service, calls, activationPolicies } = fixture({ workload: () => staged && !checks++ ? {} : queue });
    const { inspectionId } = await service.inspect(host, serverId);
    const operationId = randomUUID(), events = [];
    const result = await service.run(host, serverId, inspectionId, operationId, normal, event => {
      if (event.state !== "waiting_for_idle") return;
      events.push(event);
      assert.equal(event.canForce, true);
      assert.equal(event.blockers[0].details.length, 6);
      assert.deepEqual(event.blockers[0].details[0], { project: "Corptie", session: "队列", reason: "receipt_pending", elapsedSeconds: 42 });
      assert.ok(!JSON.stringify(event).includes("private message"));
      for (const args of [[{ ...host, connectionId: "replacement" }, serverId, inspectionId, operationId],
          [host, randomUUID(), inspectionId, operationId], [host, serverId, randomUUID(), operationId],
          [host, serverId, inspectionId, randomUUID()]]) {
        assert.equal(service.force(...args).state, "force_unavailable");
      }
      assert.equal(service.force(host, serverId, inspectionId, operationId).state, "force_accepted");
      assert.equal(service.force(host, serverId, inspectionId, operationId).state, "force_unavailable");
    });
    assert.equal(result.state, "completed");
    assert.equal(events.length, 1);
    assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "activate"]);
    assert.deepEqual(activationPolicies, [force]);
  }
});

test("force refuses changed targets, maintenance conflicts and corrupt packages, and respects cancellation", async () => {
  for (const [workload, expected] of [[{ state: "busy" }, "busy"],
    [{ ...occupied, ownershipId: "replaced" }, "inspection_changed"],
    [{ state: "busy", blockers: [{ kind: "store_busy", count: 1 }] }, "busy"],
    [{ state: "recovery_required" }, "recovery_required"]]) {
    const checks = [occupied, workload];
    const { service, calls } = fixture({ workload: () => checks.shift() });
    const { inspectionId } = await service.inspect(host, serverId);
    const result = await service.run(host, serverId, inspectionId, randomUUID(), force, () => {});
    assert.equal(result.state, expected);
    assert.deepEqual(calls, ["inspect", "wait", "stage", "wait", "discard"]);
  }
  for (const cancel of [false, true]) {
    const { service, calls } = fixture({ workload: () => occupied, bytes: Buffer.alloc(archive.length) });
    const { inspectionId } = await service.inspect(host, serverId);
    const operation = randomUUID();
    const result = await service.run(host, serverId, inspectionId, operation, force, event => {
      if (cancel && event.state === "transferring") service.cancel(host, operation);
    });
    assert.equal(result.state, cancel ? "cancelled" : "invalid_archive");
    assert.ok(!calls.includes("activate"));
  }
});

test("only an explicit interruptAll request can promote the exact active wait via the local admin endpoint", async () => {
  const { service, calls, activationPolicies } = fixture({ workload: () => occupied });
  const { inspectionId } = await service.inspect(host, serverId);
  const operationId = randomUUID(), localId = randomUUID();
  const binding = { deviceId: localId, connectionId: host.connectionId, hostIdentity: host.expectedHostIdentity, hostId: serverId };
  const relay = { authority: { state: { hostShares: [binding] } }, ssh: () => ({ upgrades: service }) };
  const request = body => handleBackendUpgrade("/internal/client-devices/backend-upgrade-force", body, {}, relay,
    localId, (_, status, result) => ({ status, ...result }));
  const input = { ...host, operationId, inspectionId, workloadPolicy: force };
  assert.equal((await request(input)).state, "force_unavailable");
  for (const bad of [{ ...input, workloadPolicy: normal }, { ...input, inspectionId: "" }, { ...input, force: true }]) {
    assert.equal((await request(bad)).status, 400);
  }
  const waiting = Promise.withResolvers();
  const running = service.run(host, serverId, inspectionId, operationId, normal, p => {
    if (p.state === "waiting_for_idle") waiting.resolve();
  });
  await waiting.promise;
  binding.hostId = randomUUID();
  assert.equal((await request(input)).state, "force_unavailable");
  binding.hostId = serverId;
  assert.equal((await request(input)).state, "force_accepted");
  assert.equal((await running).state, "completed");
  assert.deepEqual(activationPolicies, [force]);
  assert.equal(calls.filter(c => c === "stage").length, 1);
});

test("interrupting approvals never skips the idle barrier for another running turn", async t => {
  const operationId = randomUUID();
  const delays = [], stops = [];
  t.mock.method(timers, "setTimeout", async ms => { delays.push(ms); });
  const checks = [occupied, { state: "busy", blockers: [{ kind: "active_session_turns", count: 1 }] }, {}, {}];
  const { service, calls } = fixture({ remote: { canInterruptApprovals: true }, workload: () => checks.shift(),
    owner: async (...args) => {
      stops.push(args);
      return { interrupted: stops.length === 1 ? 1 : 0 };
    } });
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.canInterruptApprovals, true);
  assert.equal(stops.length, 0);
  const waits = [];
  const result = await service.run(host, serverId, offer.inspectionId, operationId, normal, packet => {
    if (packet.state === "waiting_for_idle") waits.push(packet.blockers[0].count);
  });
  assert.equal(result.state, "completed");
  assert.deepEqual(stops[0], ["interruptApprovals", "previous", serverId, operationId, 123]);
  assert.deepEqual(delays, [1000, 30000]);
  assert.deepEqual(waits, [2, 1]);
  assert.deepEqual(calls, ["inspect", "wait", "wait", "wait", "stage", "wait", "activate"]);
});

test("only the confirmed owner can be asked to interrupt permissions", async () => {
  const current = { current: installed, release: "previous", pid: 123, ownershipId: "one",
    serverId, manager: "standalone", canInterruptApprovals: true };
  const input = { current, operationId: randomUUID(), expectedServerId: serverId, workloadPolicy: normal };
  const stop = () => assert.fail("should not interrupt");
  const busy = { ...current, ...occupied };
  for (const change of [{ pid: 124 }, { ownershipId: "two" }, { serverId: randomUUID() },
    { current: build }, { lastOperation: input.operationId }]) {
    await assert.rejects(waitForUpgradeTarget(input, { ...busy, ...change }, stop), { upgradeCode: "inspection_changed" });
  }
  for (const info of [{ ...busy, canInterruptApprovals: false },
    { ...busy, blockers: [{ kind: "agent_work_queue", count: 1 }] }]) {
    assert.equal(await waitForUpgradeTarget(input, info, stop), info);
  }
  assert.equal(await waitForUpgradeTarget({ ...input, current: { ...current, canInterruptApprovals: false } }, busy, stop), busy);
});

test("a confirmed upgrade waits both before and after transfer without downloading or staging twice", async t => {
  const checks = [occupied, {}, occupied, {}];
  const { service, calls, requests } = fixture({ workload: () => checks.shift() });
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.deepEqual(calls, ["inspect"]);
  const events = [];
  const pause = t.mock.method(timers, "setTimeout", async () => {});
  const result = await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, event => {
    if (event.state === "waiting_for_idle") {
      assert.deepEqual(event.blockers, occupied.blockers);
      assert.equal(requests.length, events.length ? 2 : 1);
    }
    events.push(event.state);
  });
  assert.equal(result.state, "completed");
  assert.equal(pause.mock.callCount(), 2);
  assert.equal(events[0], "waiting_for_idle");
  assert.ok(events.lastIndexOf("waiting_for_idle") > events.indexOf("verifying"));
  assert.deepEqual(calls, ["inspect", "wait", "wait", "stage", "wait", "wait", "activate"]);
  assert.equal(requests.length, 2);
});

test("cancelling the idle wait only discards this operation's package if already staged", async () => {
  for (const staged of [false, true]) {
    let checks = 0;
    const { service, calls } = fixture({ workload: () => staged && checks++ === 0 ? {} : occupied });
    const offer = await service.inspect(host, serverId);
    const id = randomUUID();
    const result = await service.run(host, serverId, offer.inspectionId, id, normal, event => {
      if (event.state === "waiting_for_idle") assert.equal(service.cancel(host, id).state, "cancelling");
    });
    assert.equal(result.state, "cancelled");
    assert.deepEqual(calls, staged ? ["inspect", "wait", "stage", "wait", "discard"] : ["inspect", "wait"]);
  }
});

test("a lost desktop stream cannot leave an unattended idle wait", async () => {
  const { service, calls } = fixture({ workload: () => occupied });
  const { inspectionId } = await service.inspect(host, null);
  const response = new EventEmitter();
  response.writeHead = () => {};
  response.write = line => {
    if (line.includes("waiting_for_idle")) {
      response.destroyed = true;
      response.emit("close");
    }
  };
  const operationId = randomUUID();
  const relay = { authority: { state: {} }, ssh: () => ({ upgrades: service }) };
  const path = "/internal/client-devices/backend-upgrade";
  const input = { ...host, inspectionId, operationId };
  for (const rejected of [input, { ...input, approvalPolicy: "interruptPending" }, { ...input, workloadPolicy: "force" }]) {
    await handleBackendUpgrade(path, rejected, response, relay, serverId, (_, status) => assert.equal(status, 400));
  }
  assert.deepEqual(calls, ["inspect"]);
  await handleBackendUpgrade(path, { ...input, workloadPolicy: normal },
    response, relay, serverId, () => assert.fail("unexpected rejection"));
  assert.equal((await service.run(host, null, inspectionId, operationId, normal, () => {})).state, "cancelled");
  assert.deepEqual(calls, ["inspect", "wait"]);
});

test("a changed owner or maintenance state stops the wait before transfer", async t => {
  t.mock.method(timers, "setTimeout", async () => {});
  for (const [next, state] of [[{ ownershipId: "replacement" }, "inspection_changed"],
    [{ serverId: randomUUID() }, "inspection_changed"], [{ state: "busy" }, "busy"],
    [{ state: "recovery_required" }, "recovery_required"]]) {
    const checks = [occupied, next];
    const { service, calls } = fixture({ workload: () => checks.shift() });
    const offer = await service.inspect(host, serverId);
    const result = await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {});
    assert.equal(result.state, state);
    assert.deepEqual(calls, ["inspect", "wait", "wait"]);
  }
});

test("legacy online instances require manual maintenance and an explicit signed predecessor", async () => {
  const legacy = { state: "requires_adoption", current: { version: "0.5.4", buildId: null } };
  const { service, info } = fixture({ remote: legacy });
  assert.equal((await service.inspect(host, serverId)).state, "requires_adoption");
  Object.assign(info, { state: "inspected", pid: null, serverId: null });
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.equal(offer.adoption, true);
  info.release = "different";
  assert.equal((await service.inspect(host, serverId)).state, "release_conflict");
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), normal, () => {})).state, "inspection_changed");
});

test("wrong host, newer schema and untrusted manifests cannot trigger a transfer", async () => {
  const { service, info, requests } = fixture({ signed: { ...envelope(), signature: "" } });
  assert.equal((await service.inspect(host, randomUUID())).state, "service_mismatch");
  info.current = { ...installed, schemaVersion: build.schemaVersion + 1 };
  assert.equal((await service.inspect(host, serverId)).state, "newer");
  assert.equal(requests.length, 0);
  info.current = installed;
  assert.equal((await service.inspect(host, serverId)).state, "invalid_signature");
  assert.equal(requests.length, 1);
});

test("corrupt stream or an explicit cancellation never activates a candidate", async () => {
  for (const cancel of [false, true]) {
    const { service, calls } = fixture({ bytes: Buffer.alloc(archive.length) });
    const { inspectionId } = await service.inspect(host, serverId);
    const operation = randomUUID();
    const result = await service.run(host, serverId, inspectionId, operation, normal, event => {
      if (cancel && event.state === "transferring") service.cancel(host, operation);
    });
    assert.equal(result.state, cancel ? "cancelled" : "invalid_archive");
    assert.ok(!calls.includes("activate"));
  }
});

test("a lost activation reply requires reconciliation, never a blind retry", async () => {
  const { service, info, calls } = fixture({ lost: true });
  const { inspectionId } = await service.inspect(host, serverId);
  const operation = randomUUID();
  const submit = () => service.run(host, serverId, inspectionId, operation, normal, () => {});
  assert.equal((await submit()).state, "reconciling");
  assert.equal((await submit()).state, "reconciling");
  Object.assign(info, { current: build, lastOperation: operation, lastState: "completed" });
  const result = await service.inspect(host, serverId);
  assert.equal(result.state, "current");
  assert.equal(result.lastOperation, operation);
  assert.equal(result.lastState, "completed");
  assert.equal(calls.filter(name => name === "activate").length, 1);
});

test("failure and recovery outcomes are kept distinct, including a backup failure", async () => {
  for (const activation of [{ state: "rolled_back", reason: "backup_failed" },
    { state: "recovery_required", reason: "startup_timeout" }]) {
    const { service } = fixture({ activation });
    const { inspectionId } = await service.inspect(host, serverId);
    assert.deepEqual(await service.run(host, serverId, inspectionId, randomUUID(), normal, () => {}), activation);
  }
  const { service } = fixture({ activation: { state: "completed", serverId: randomUUID() } });
  const { inspectionId } = await service.inspect(host, serverId);
  assert.equal((await service.run(host, serverId, inspectionId, randomUUID(), normal, () => {})).state, "recovery_required");
});

test("admin accepts only saved host coordinates, never an arbitrary URL, key, command or path", async () => {
  const reply = (_, status, body) => ({ status, body });
  for (const extra of ["source", "publicKey", "path", "argv", "target", "user"]) {
    const result = await handleBackendUpgrade("/internal/client-devices/backend-check",
      { ...host, [extra]: "extra" }, {}, {}, serverId, reply);
    assert.equal(result.status, 400);
  }
  const wrong = { authority: { state: { hostShares: [{ deviceId: serverId, connectionId: host.connectionId,
    hostIdentity: "changed" }] } }, ssh: () => ({}) };
  assert.equal((await handleBackendUpgrade("/internal/client-devices/backend-check",
    host, {}, wrong, serverId, reply)).status, 409);
});

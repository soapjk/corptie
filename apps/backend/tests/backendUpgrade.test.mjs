import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { compareBackendRelease } from "../src/application/backendBuildInfo.mjs";
import { BackendRuntimeMaintenance } from "../src/application/backendRuntimeMaintenance.mjs";
import { BackendUpgradeService, handleBackendUpgrade } from "../src/application/backendUpgradeService.mjs";
import { archiveName, parseLauncher, replaceRelease, verifyManifest } from "../src/runtime/backendUpgradeRunner.mjs";
import { releaseMetadata } from "../../../scripts/package-backend-release.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const { build, source } = releaseMetadata("0.5.4", "b".repeat(40), {
  CORPTIE_BACKEND_UPDATE_BASE_URL: "https://releases.invalid/backend",
  CORPTIE_BACKEND_UPDATE_PUBLIC_KEY: key
});
const installed = { ...build, commit: "a".repeat(40), buildId: "previous", schemaVersion: build.schemaVersion - 1 };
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

function fixture({ remote = {}, bytes = archive, signed = envelope(), lost = false, activation } = {}) {
  const calls = [], requests = [];
  const info = { state: "inspected", arch: "x64", current: installed, manager: "standalone",
    release: "previous", pid: 123, ownershipId: "owner", serverId, ...remote };
  const execute = async ({ connectionRef, expectedHostIdentity, fresh, argv, inputStream, onOutput }) => {
    assert.equal(connectionRef, host.connectionId);
    assert.equal(expectedHostIdentity, host.expectedHostIdentity);
    assert.equal(fresh, true);
    assert.equal(argv[0], "node");
    const input = JSON.parse(Buffer.from(argv.at(-1), "base64url"));
    calls.push(input.action);
    const ok = value => ({ state: "completed", exitCode: 0, stdout: JSON.stringify(value) + "\n" });
    if (input.action === "inspect") return ok(info);
    if (input.action === "stage") {
      const chunks = [];
      for await (const chunk of inputStream) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), archive);
      return ok({ state: "staged" });
    }
    assert.equal(input.action, "activate");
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
  const service = new BackendUpgradeService({ execute, executeTransfer: execute }, { build, source, fetcher });
  return { service, calls, info, requests };
}

test("one confirmation binds a device and streams a single activation even on repeated submission", async () => {
  const { service, calls, requests } = fixture();
  const offer = await service.inspect(host, serverId);
  assert.equal(offer.state, "available");
  assert.equal(requests.length, 1);
  assert.equal(JSON.stringify(offer).includes("releases.invalid"), false);
  const id = randomUUID(), phases = [];
  const submit = () => service.run(host, serverId, offer.inspectionId, id, p => phases.push(p.state));
  assert.equal((await service.run({ ...host, connectionId: "changed" },
    serverId, offer.inspectionId, id, () => {})).state, "inspection_changed");
  const first = submit();
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), () => {})).state, "in_progress");
  const [a, b] = await Promise.all([first, submit()]);
  assert.equal(a.state, "completed");
  assert.deepEqual(b, a);
  assert.ok(phases.includes("backing_up"));
  assert.ok(phases.indexOf("verifying") < phases.indexOf("activating"));
  assert.deepEqual(calls, ["inspect", "inspect", "stage", "activate"]);
  assert.deepEqual(await submit(), a);
  assert.equal(requests.length, 2);
  assert.equal(service.cancel(host, id).state, "cancel_unavailable");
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
  assert.equal((await service.run(host, serverId, offer.inspectionId, randomUUID(), () => {})).state, "inspection_changed");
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
    const result = await service.run(host, serverId, inspectionId, operation, event => {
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
  const submit = () => service.run(host, serverId, inspectionId, operation, () => {});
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
    assert.deepEqual(await service.run(host, serverId, inspectionId, randomUUID(), () => {}), activation);
  }
  const { service } = fixture({ activation: { state: "completed", serverId: randomUUID() } });
  const { inspectionId } = await service.inspect(host, serverId);
  assert.equal((await service.run(host, serverId, inspectionId, randomUUID(), () => {})).state, "recovery_required");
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

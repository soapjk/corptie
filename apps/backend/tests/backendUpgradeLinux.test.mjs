import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { componentKinds } from "../src/runtime/backendUpgradeRunner.mjs";
import { packageLinuxComponents, releaseMetadata } from "../../../scripts/package-backend-release.mjs";

// Exercise the real launcher, ownership, Linux flock, /proc executable check
// and owner socket. Only the host's supervisor layout and port are virtual.
for (const { action, pending, force, newer, refusal } of [
  { action: "start" },
  { action: "upgrade" },
  { action: "blocked upgrade", pending: true, refusal: "offline_work_pending" },
  { action: "forced upgrade with a persisted turn", pending: true, force: true },
  { action: "forced upgrade with a newer database", pending: true, force: true, newer: true, refusal: "schema_conflict" }
]) {
  test("Linux " + action + " with a dead backend owner", { skip: process.platform !== "linux" }, async t => {
    const home = await mkdtemp(join(tmpdir(), "corptie-install-"));
    const sockets = await mkdtemp("/tmp/corptie-enroll-");
    const root = join(home, ".local/share/corptie"), data = join(root, "data");
    const owner = join(data, "state/backend-owner.lock/owner.json"), work = join(root, "upgrade");
    const serverId = randomUUID(), operationId = randomUUID();
    const { build } = releaseMetadata("1.2.3", "a".repeat(40), {});
    const { build: target } = releaseMetadata("1.2.4", "b".repeat(40), {});
    const runner = new URL("../src/runtime/backendUpgradeRunner.mjs", import.meta.url);
    const ownership = new URL("../src/runtime/backendDataRootOwnership.mjs", import.meta.url);
    const read = async path => JSON.parse(await readFile(path, "utf8"));
    const put = async (path, text, mode = 0o600) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, text, { mode });
    };
    t.after(async () => {
      const started = await read(join(home, "started")).catch(() => null);
      if (started) process.kill(started.pid, "SIGTERM");
      await Promise.all([home, sockets].map(path => rm(path, { recursive: true, force: true })));
    });
    const preload = join(home, "fixture.mjs");
    await put(preload, `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFile;
      fs.readFile = async (file, ...args) => file === '/proc/1/comm' ? 'sshd' :
        file === '/proc/self/cgroup' ? '0::/' : read(file, ...args);
      syncBuiltinESMExports();
      const request = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        const ready = await read(process.env.HOME + '/started', 'utf8').catch(() => null);
        if (!ready) throw { cause: { code: 'ECONNREFUSED' } };
        return request(url.replace(':47321/', ':' + JSON.parse(ready).port + '/'), options);
      };`);
    const run = (exe, args) => {
      const result = spawnSync(exe, args, { env: { HOME: home, PATH: process.env.PATH, NODE_OPTIONS: "--import=" + preload },
        encoding: "utf8", timeout: 20000 });
      assert.equal(result.status, 0, String(result.error || result.stderr));
      return result.stdout;
    };
    const remote = input => JSON.parse(run(process.execPath, ["--input-type=module", "-e",
      `import { remoteBackendTask } from "${runner.href}";
       try { console.log(JSON.stringify(await remoteBackendTask(JSON.parse(process.argv[1])))); }
       catch (e) { if (!e.upgradeCode) throw e; console.log(JSON.stringify({ state: e.upgradeCode })); }`,
      JSON.stringify(input)]));
    const launcher = join(home, ".local/bin/corptie");
    await put(launcher, ['#!/bin/sh', 'set -eu', 'release="$HOME/.local/share/corptie/releases/installed"',
      'export CORPTIE_ENV=production', 'export CORPTIE_DATA_ROOT="$HOME/.local/share/corptie/data"',
      'cd "$release/apps/backend"', 'exec "$release/node" src/server.mjs', ''].join("\n"), 0o700);
    const installed = join(root, "releases/installed/apps/backend");
    await put(join(installed, "package.json"), JSON.stringify({ name: "@corptie/backend", corptieRelease: build }));
    const dbPath = join(data, "database/corptie.sqlite");
    await put(dbPath, "");
    const db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA user_version = ${newer ? target.schemaVersion + 1 : build.schemaVersion};
      CREATE TABLE session_turns(execution_status);
      CREATE TABLE agent_operations(status, kind, started_at, target_turn_id, execution_evidence_json, source_json,
        operation_id, session_id);
      CREATE TABLE message_deliveries(message_id, session_id, delivery_id, status, attempt_count, last_attempt_at,
        provider_turn_id, pending_provider_turn_id, provider_acknowledged_at);
      CREATE TABLE scheduled_session_runs(status);
      CREATE TABLE worktree_integration_jobs(status);
      CREATE TABLE artifact_content_operations(status);`);
    if (pending) db.exec("INSERT INTO session_turns VALUES ('running')");
    db.close();
    await put(join(data, "client-devices/devices.json"), JSON.stringify({ serverId }));
    await put(owner, JSON.stringify({ pid: process.pid }));
    assert.equal(remote({ action: "inspect" }).state, "service_unresponsive");
    await put(owner, JSON.stringify({ pid: 2147483647 }));
    const current = remote({ action: "inspect" });
    assert.equal(current.state, "inspected");
    assert.equal(current.pid, null);
    assert.equal(current.serverId, serverId);
    assert.equal((await read(owner)).pid, 2147483647);
    const input = { current, operationId, expectedServerId: serverId };
    const release = action === "start" ? join(root, "releases/installed") : join(work, "stage-" + operationId, "next");
    const backend = join(release, "apps/backend");
    const expected = action === "start" ? build : target;
    await put(join(backend, "src/server.mjs"), `
      import http from "node:http";
      import { writeFile } from "node:fs/promises";
      import { BackendDataRootOwnership } from "${ownership.href}";
      await BackendDataRootOwnership.acquire({ stateDirectory: process.env.CORPTIE_DATA_ROOT + "/state", port: 47321 });
      const socketPath = "${sockets}/owner.sock";
      http.createServer((req, res) => res.end(JSON.stringify({ pid: process.pid, serverId: "${serverId}" }))).listen(socketPath);
      const api = http.createServer((req, res) => res.end(JSON.stringify(req.url === "/health" ?
        { ...${JSON.stringify(expected)}, platform: "linux", arch: process.arch, databaseSchemaVersion: ${expected.schemaVersion},
          ok: true, service: "corptie-backend", storeReady: true, deviceGatewayReady: true } : { socketPath })));
      api.listen(0, "127.0.0.1", () => writeFile(process.env.HOME + "/started", JSON.stringify({pid: process.pid, port: api.address().port})));
      setTimeout(() => process.exit(), 30000);`);
    await copyFile(process.execPath, join(release, "node"));
    if (action === "start") {
      await put(owner, JSON.stringify({ pid: process.pid }));
      assert.equal(remote({ ...input, action }).state, "service_unresponsive");
      await put(owner, JSON.stringify({ pid: 2147483647 }));
      assert.equal(remote({ ...input, action, expectedServerId: randomUUID() }).state, "inspection_changed");
      assert.deepEqual(remote({ ...input, action }), { state: "running", serverId });
    } else {
      const activation = join(backend, "src/runtime/backendUpgradeRunner.mjs");
      await mkdir(dirname(activation), { recursive: true });
      await copyFile(runner, activation);
      // Use the real read-only upgrade check. A persisted turn is not a live owner.
      const port = new URL("../src/runtime/dataRootDatabasePort.mjs", import.meta.url);
      const rules = new URL("../src/store/migrations/versionRules.mjs", import.meta.url);
      await put(join(backend, "src/runtime/dataRootDatabasePort.mjs"),
        `export * from "${port.href}";`);
      await put(join(backend, "src/store/migrations/versionRules.mjs"), `export * from "${rules.href}";`);
      const workloadPolicy = force ? "interruptAll" : "interruptPendingApprovals";
      run(join(release, "node"), [activation, "--activate", operationId,
        Buffer.from(JSON.stringify({ ...input, target, workloadPolicy })).toString("base64url")]);
      const receipt = await read(join(work, "operation.json"));
      assert.equal(receipt.workloadPolicy, workloadPolicy);
      if (pending) {
        const retained = new DatabaseSync(dbPath, { readOnly: true });
        assert.equal(retained.prepare("SELECT execution_status FROM session_turns").get().execution_status, "running");
        retained.close();
      }
      if (refusal) {
        assert.equal(receipt.state, "failed");
        assert.equal(receipt.reason, refusal);
        assert.equal((await read(owner)).pid, 2147483647);
        assert.match(await readFile(launcher, "utf8"), /releases\/installed"/);
        return;
      }
      assert.equal(receipt.state, "completed", JSON.stringify(receipt));
      assert.equal(receipt.serverId, serverId);
    }
    assert.equal((await read(owner)).pid, (await read(join(home, "started"))).pid);
  });
}

test("Linux uses stable component archives, resumes an interrupted SSH pipe and checks cached bytes before staging",
  { skip: process.platform !== "linux" }, async t => {
    const home = await mkdtemp(join(tmpdir(), "corptie-upgrade-linux-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const tree = join(home, "tree"), backend = join(tree, "apps/backend");
    const { build } = releaseMetadata("1.2.3", "a".repeat(40), {});
    const put = async (path, contents, mode = 0o600) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents, { mode });
    };
    // Tiny module fixtures exercise the actual unpacker and smoke command.
    await put(join(tree, "node"), '#!/bin/sh\nexec "' + process.execPath + '" "$@"\n', 0o700);
    await put(join(backend, "package.json"), JSON.stringify({ corptieRelease: build }));
    await put(join(backend, "src/application/backendBuildInfo.mjs"), "export const currentBuild = " + JSON.stringify(build));
    await put(join(backend, "native/corptie_native.node/index.js"), "module.exports = {}");
    await put(join(backend, "node_modules/node-pty/index.js"), "module.exports = {}");
    await put(join(backend, "node_modules/@openai/codex/index.js"), "module.exports = {}");
    const pack = async name => {
      const directory = join(home, name);
      await packageLinuxComponents(tree, directory);
      return Promise.all(componentKinds.map(kind => readFile(join(directory, kind + ".tar.gz"))));
    };
    const initial = await pack("first");
    await put(join(backend, "src/change.mjs"), "export const changed = true;");
    const files = await pack("second");
    assert.notDeepEqual(initial[0], files[0]);
    assert.deepEqual(initial.slice(1), files.slice(1));
    const components = files.map((file, i) => ({
      kind: componentKinds[i], size: file.length, sha256: createHash("sha256").update(file).digest("hex")
    }));
    const payload = Buffer.from(JSON.stringify({ ...build, platform: "linux", arch: process.arch, libc: "glibc",
      components, supersedes: [] }));
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const input = {
      target: build, current: { current: { buildId: "previous" } }, operationId: randomUUID(),
      key: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"),
      manifest: { payload: payload.toString("base64"), signature: sign(null, payload, privateKey).toString("base64") }
    };
    const runner = new URL("../src/runtime/backendUpgradeRunner.mjs", import.meta.url).href;
    function request(action, offsets, bytes = Buffer.alloc(0)) {
      const code = 'import { remoteBackendTask } from "' + runner + '";' +
        'const report = p => console.log(JSON.stringify(p));' +
        'try { report(await remoteBackendTask(JSON.parse(process.argv[1]), report)); }' +
        'catch (e) { if (!e.upgradeCode) throw e; report({state: e.upgradeCode}); }';
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify({ ...input, action, offsets })],
        { env: { HOME: home, PATH: process.env.PATH }, input: bytes, encoding: "utf8", timeout: 20000 });
      assert.equal(result.status, 0, String(result.stderr || result.error));
      return JSON.parse(result.stdout.trim().split("\n").at(-1));
    }
    const sizes = files.map(file => file.length);
    const all = Buffer.concat(files);
    const split = sizes[0] + 7;
    assert.deepEqual(request("plan").offsets, [0, 0, 0]);
    assert.equal(request("stage", [0, 0, 0], all.subarray(0, split)).state, "transfer_interrupted");
    const resume = request("plan");
    assert.deepEqual(resume.offsets, [sizes[0], 7, 0]);
    assert.equal(request("stage", resume.offsets, all.subarray(split)).state, "staged");
    assert.equal(request("plan").state, "staged");
    assert.equal(request("discard").state, "cancelled");
    input.operationId = randomUUID();
    const reuse = request("plan");
    assert.deepEqual(reuse.offsets, [0, sizes[1], sizes[2]]);
    assert.equal(reuse.reusedBytes, sizes[1] + sizes[2]);
    const work = join(home, ".local/share/corptie/upgrade");
    await writeFile(join(work, "providers-" + components[2].sha256 + ".tar.gz"), Buffer.alloc(sizes[2]));
    assert.equal(request("stage", reuse.offsets, files[0]).state, "cache_miss");
    const repaired = request("plan");
    assert.deepEqual(repaired.offsets, [sizes[0], sizes[1], 0]);
    assert.equal(request("stage", repaired.offsets, files[2]).state, "staged");
    const next = join(work, "stage-" + input.operationId, "next/apps/backend");
    assert.equal(await readFile(join(next, "node_modules/@openai/codex/index.js"), "utf8"), "module.exports = {}");
    assert.equal(await readFile(join(next, "src/change.mjs"), "utf8"), "export const changed = true;");
  });

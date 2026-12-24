import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { componentKinds } from "../src/runtime/backendUpgradeRunner.mjs";
import { packageLinuxComponents, releaseMetadata } from "../../../scripts/package-backend-release.mjs";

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

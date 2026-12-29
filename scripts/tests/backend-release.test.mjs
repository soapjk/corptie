import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildLinuxDependencies, buildVendoredNative, linuxCacheArgs, vendorLinuxCrates } from "../package-backend-release.mjs";

test("Linux pins node-gyp and Cargo to the first CPU allowed by the container", () => {
  const source = join("apps", "backend");
  for (const [mask, cpu] of [["0-3", "0"], ["1,3", "1"], ["12-15", "12"]]) {
    const calls = [];
    buildLinuxDependencies(source, `Name:\tnode\nCpus_allowed_list:\t${mask}\n`, (bin, args, { cwd }) => {
      calls.push([bin, ...args.slice(0, 4), cwd]);
    });
    assert.deepEqual(calls, [
      ["taskset", "-c", cpu, "npm", "ci", source],
      ["taskset", "-c", cpu, "cargo", "build", join(source, "native")]
    ]);
  }
});

test("Linux stops before Cargo on missing CPU affinity or a failed npm install", () => {
  const calls = [];
  const fail = (bin, args) => { calls.push(args[2]); throw new Error("npm ci failed"); };
  assert.throws(() => buildLinuxDependencies("backend", "Name:\tnode\n", fail), /CPU affinity/);
  assert.throws(() => buildLinuxDependencies("backend", "Cpus_allowed_list: 1", fail), /npm ci failed/);
  assert.deepEqual(calls, ["npm"]);
});

test("Linux reuses npm downloads and isolates compiled output by builder and native inputs", () => {
  const image = "sha256:" + "a".repeat(64);
  const tree = "b".repeat(40);
  const args = linuxCacheArgs(image, tree);
  assert.deepEqual(linuxCacheArgs(image, tree), args);
  assert.match(args[1], /^type=volume,src=.+,dst=\/root\/\.npm\/_cacache$/);
  assert.match(args[3], /^type=volume,src=.+,dst=\/cargo-target$/);
  assert.match(args.at(-1), /^CARGO_TARGET_DIR=\/cargo-target\//);
  for (const changed of [linuxCacheArgs(image, "c".repeat(40)), linuxCacheArgs("sha256:" + "d".repeat(64), tree)]) {
    assert.deepEqual(changed.slice(0, -1), args.slice(0, -1));
    assert.notEqual(changed.at(-1), args.at(-1));
  }
  assert.throws(() => linuxCacheArgs(image, "../bad"), /tree ID/);
});

test("Linux release sources build with the locked crate after the host mirror disappears", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-cargo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mirror = join(dir, "mirror");
  const crate = join(mirror, "example-1.0.0");
  const native = join(dir, "checkout/apps/backend/native");
  await mkdir(join(crate, "src"), { recursive: true });
  await writeFile(join(crate, "Cargo.toml"), '[package]\nname = "example"\nversion = "1.0.0"\nedition = "2021"\n');
  await writeFile(join(crate, "src/lib.rs"), "pub const VALUE: u32 = 42;");
  await writeFile(join(crate, ".cargo-checksum.json"), JSON.stringify({ files: {}, package: "a".repeat(64) }));
  await mkdir(join(native, ".cargo"), { recursive: true });
  await writeFile(join(native, ".cargo/config.toml"), [
    "[net]", "offline = true", "[source.crates-io]", 'replace-with = "mirror"',
    "[source.mirror]", "directory = " + JSON.stringify(mirror)
  ].join("\n"));
  await writeFile(join(native, "Cargo.toml"), [
    '[package]', 'name = "app"', 'version = "0.1.0"', 'edition = "2021"', '[dependencies]', 'example = "1"'
  ].join("\n"));
  await mkdir(join(native, "src"));
  await writeFile(join(native, "src/lib.rs"), "pub use example::VALUE;");
  execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: native });

  const sources = join(dir, "sources.tar");
  execFileSync("tar", ["-cf", sources, "-C", join(dir, "checkout"), "apps"]);
  vendorLinuxCrates(sources);
  await rename(mirror, join(dir, "unavailable"));
  const container = join(dir, "container");
  await mkdir(container);
  execFileSync("tar", ["-xf", sources, "-C", container]);
  const extracted = join(container, "apps/backend/native");
  buildVendoredNative(extracted);
  for (const file of ["Cargo.lock", ".cargo/config.toml"]) {
    assert.deepEqual(await readFile(join(extracted, file)), await readFile(join(native, file)));
  }
});

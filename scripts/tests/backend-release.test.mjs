import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildVendoredNative, vendorLinuxCrates } from "../package-backend-release.mjs";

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

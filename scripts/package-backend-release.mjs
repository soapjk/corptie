// Use the same release version and checkout for "stamp VERSION APP_BACKEND"
// and "linux VERSION OUTPUT" on native x64 and arm64 glibc build hosts.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, copyFile, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { httpsURL, keyMatches, publicKey } from "./macos-update.mjs";
import { verifyNativeDatabaseDependencies } from "./check-native-database-dependencies.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../apps/backend/src/store/schemaVersion.mjs";
import { isRelease } from "../apps/backend/src/application/backendBuildInfo.mjs";
import { archiveName, verifyManifest } from "../apps/backend/src/runtime/backendUpgradeRunner.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function releaseMetadata(version, commit, env) {
  const build = { version, commit, buildId: version + "-" + commit, channel: "production",
    schemaVersion: EXPECTED_SCHEMA_VERSION };
  if (!isRelease(build)) throw new Error("Expected a release version and a full source commit");
  const base = env.CORPTIE_BACKEND_UPDATE_BASE_URL;
  const key = env.CORPTIE_BACKEND_UPDATE_PUBLIC_KEY;
  if (!base && !key) return { build };
  const baseURL = httpsURL(base).replace(/\/$/u, "");
  if (baseURL.includes("?")) throw new Error("Update base must not contain a query");
  return { build, source: { baseURL, publicKey: publicKey(key) } };
}

async function stamp(directory, { build, source }) {
  const file = join(directory, "package.json");
  const pkg = JSON.parse(await readFile(file, "utf8"));
  if (pkg.name !== "@corptie/backend" || resolve(directory) === join(root, "apps/backend")) {
    throw new Error("Only stamp a staged Corptie backend");
  }
  pkg.corptieRelease = build;
  if (source) pkg.corptieBackendUpdates = source;
  await writeFile(file, JSON.stringify(pkg, null, 2) + "\n");
}

async function linux(output, metadata, keyPath) {
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch) ||
      !process.report.getReport().header.glibcVersionRuntime || !metadata.source || !keyPath) {
    throw new Error("Need native Linux glibc, CORPTIE_BACKEND_UPDATE_BASE_URL, PUBLIC_KEY and PRIVATE_KEY_FILE");
  }
  const folder = await mkdtemp(join(tmpdir(), "corptie-backend-"));
  const work = join(folder, "build"), stage = join(folder, "release");
  const dest = join(stage, "apps/backend");
  const run = (bin, args, cwd) => execFileSync(bin, args, { cwd, stdio: "inherit" });
  try {
    await mkdir(dest, { recursive: true });
    // Only ship tracked inputs from the named revision, never an installed
    // node_modules, a developer's config, or a local data directory.
    const sources = join(folder, "sources.tar");
    run("git", ["archive", "-o", sources, metadata.build.commit, "apps/backend"], root);
    await mkdir(work);
    run("tar", ["-xf", sources, "-C", work], root);
    const source = join(work, "apps/backend");
    run("npm", ["ci", "--include=optional", "--no-audit", "--no-fund"], source);
    const native = join(source, "native");
    run("cargo", ["build", "--release", "--locked"], native);
    await copyFile(join(native, "target/release/libcorptie_native.so"), join(native, "corptie_native.node"));
    await verifyNativeDatabaseDependencies(native);
    for (const path of ["src", "scripts", "resources", "package.json", "package-lock.json",
      "node_modules", "native/corptie_native.node"]) {
      await cp(join(source, path), join(dest, path), { recursive: true, dereference: true });
    }
    await copyFile(process.execPath, join(stage, "node"));
    await stamp(dest, { build: metadata.build });
    run(join(stage, "node"), [join(root, "scripts/check-database-upgrades.mjs"), "--package", dest], dest);
    run(join(stage, "node"), ["-e", "require('./native/corptie_native.node'); require('node-pty'); require('node:sqlite')"], dest);
    const name = archiveName(metadata.build.buildId, process.arch);
    const archive = join(folder, name);
    run("tar", ["--hard-dereference", "-czf", archive, "apps", "node"], stage);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const supersedes = (process.env.CORPTIE_BACKEND_SUPERSEDES ?? "").split(",").filter(Boolean);
    const data = { ...metadata.build, platform: "linux", arch: process.arch, libc: "glibc",
      size: (await stat(archive)).size, sha256: hash.digest("hex"), supersedes };
    const seed = (await readFile(keyPath, "utf8")).trim();
    keyMatches(seed, metadata.source.publicKey);
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(seed, "base64")]), format: "der", type: "pkcs8" });
    const bytes = Buffer.from(JSON.stringify(data));
    const envelope = { payload: bytes.toString("base64"), signature: sign(null, bytes, key).toString("base64") };
    verifyManifest(envelope, metadata.source.publicKey, metadata.build, process.arch);
    await mkdir(output, { recursive: true });
    const temporary = await mkdtemp(join(output, ".release-"));
    try {
      await copyFile(archive, join(temporary, name));
      await writeFile(join(temporary, name + ".json"), JSON.stringify(envelope));
      // Publish the manifest last. A second build with the same identity
      // must never overwrite a previously published artifact.
      await link(join(temporary, name), join(output, name));
      try { await link(join(temporary, name + ".json"), join(output, name + ".json")); }
      catch (error) { await rm(join(output, name)); throw error; }
    } finally { await rm(temporary, { recursive: true, force: true }); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, version, directory] = process.argv.slice(2);
  const keyPath = process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  if (!directory || !["stamp", "linux"].includes(action)) throw new Error("Expected stamp|linux VERSION DIRECTORY");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const metadata = releaseMetadata(version, commit, process.env);
  if (action === "stamp") await stamp(resolve(directory), metadata);
  else await linux(resolve(directory), metadata, keyPath);
}

import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, copyFile, link, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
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

async function buildLinuxArchive(output, build) {
  if (process.platform !== "linux" || process.arch !== "x64" ||
      !process.report.getReport().header.glibcVersionRuntime) throw new Error("Expected Linux x64 glibc");
  const stage = await mkdtemp(join(tmpdir(), "corptie-backend-"));
  const dest = join(stage, "apps/backend");
  const run = (bin, args, cwd) => execFileSync(bin, args, { cwd, stdio: "inherit" });
  try {
    await mkdir(dest, { recursive: true });
    const source = join(root, "apps/backend");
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
    await stamp(dest, { build });
    run(join(stage, "node"), [join(root, "scripts/check-database-upgrades.mjs"), "--package", dest], dest);
    run(join(stage, "node"), ["-e", "require('./native/corptie_native.node'); require('node-pty'); require('node:sqlite')"], dest);
    run("tar", ["--hard-dereference", "-czf", output, "apps", "node"], stage);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// Use stdin/stdout for the two archives. No host volumes, credentials, or
// worktree-specific .git paths are exposed to the Linux build.
export async function buildLinuxInDocker(sources, archive, build) {
  const image = execFileSync("docker", ["build", "--platform", "linux/amd64", "--quiet", "-"], {
    input: await readFile(join(root, "scripts/backend-release.Dockerfile")), encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"]
  }).trim();
  if (!/^sha256:[0-9a-f]{64}$/u.test(image)) throw new Error("Missing Linux builder image ID");
  const input = await open(sources, "r");
  try {
    const output = await open(archive, "wx", 0o600);
    try {
      execFileSync("docker", ["run", "--rm", "--platform", "linux/amd64", "-i", image,
        build.version, build.commit], { stdio: [input.fd, output.fd, "inherit"] });
    } finally { await output.close(); }
  } finally { await input.close(); }
}

export async function signLinuxArchive(archive, output, metadata, keyPath) {
  const name = archiveName(metadata.build.buildId, "x64");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const supersedes = (process.env.CORPTIE_BACKEND_SUPERSEDES ?? "").split(",").filter(Boolean);
  const data = { ...metadata.build, platform: "linux", arch: "x64", libc: "glibc",
    size: (await stat(archive)).size, sha256: hash.digest("hex"), supersedes };
  const seed = (await readFile(keyPath, "utf8")).trim();
  keyMatches(seed, metadata.source.publicKey);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed, "base64")]), format: "der", type: "pkcs8" });
  const bytes = Buffer.from(JSON.stringify(data));
  const envelope = { payload: bytes.toString("base64"), signature: sign(null, bytes, key).toString("base64") };
  verifyManifest(envelope, metadata.source.publicKey, metadata.build, "x64");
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
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, version, directory, expectedCommit] = process.argv.slice(2);
  const keyPath = process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  if (!directory || !["stamp", "linux", "archive"].includes(action)) throw new Error("Expected stamp|linux|archive VERSION PATH");
  if (action === "archive") {
    await buildLinuxArchive(directory, releaseMetadata(version, expectedCommit, {}).build);
  } else {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    if (expectedCommit && expectedCommit !== commit) throw new Error("Release checkout changed");
    const metadata = releaseMetadata(version, commit, process.env);
    if (action === "stamp") {
      await stamp(resolve(directory), metadata);
    } else {
      if (!metadata.source || !keyPath) throw new Error("Backend release source and signing key required");
      const folder = await mkdtemp(join(tmpdir(), "corptie-linux-"));
      try {
        const sources = join(folder, "sources.tar");
        const archive = join(folder, "backend.tar.gz");
        execFileSync("git", ["archive", "-o", sources, commit, "apps/backend", "scripts/package-backend-release.mjs",
          "scripts/macos-update.mjs", "scripts/check-database-upgrades.mjs", "scripts/check-database-boundary.mjs",
          "scripts/check-native-database-dependencies.mjs", "scripts/database-upgrades"], { cwd: root });
        await buildLinuxInDocker(sources, archive, metadata.build);
        await signLinuxArchive(archive, resolve(directory), metadata, keyPath);
        console.log(archiveName(metadata.build.buildId, "x64"));
      } finally { await rm(folder, { recursive: true, force: true }); }
    }
  }
}

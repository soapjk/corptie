import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { copyBackendPayload } from "../apps/backend/scripts/backend-payload.mjs";
import { copyFile, link, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { httpsURL, keyMatches, publicKey } from "./macos-update.mjs";
import { verifyNativeDatabaseDependencies } from "./check-native-database-dependencies.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../apps/backend/src/store/schemaVersion.mjs";
import { isRelease } from "../apps/backend/src/application/backendBuildInfo.mjs";
import { archiveName, componentKinds, componentName, verifyManifest } from "../apps/backend/src/runtime/backendUpgradeRunner.mjs";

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

// Keep release-specific files out of the two large, reusable archives.
// GNU tar sorts recursively, but its top-level arguments need sorting too.
export async function packageLinuxComponents(stage, output) {
  const modules = "apps/backend/node_modules";
  const providers = new Set(["@agentclientprotocol", "@openai", "@anthropic-ai", "codex-computer-use-mcp"]);
  const groups = { core: ["apps"], runtime: ["node"], providers: [] };
  for (const entry of (await readdir(join(stage, modules))).sort()) {
    if (entry === ".package-lock.json") continue; // npm's install cache also includes unrelated Provider versions.
    groups[providers.has(entry) ? "providers" : "runtime"].push(modules + "/" + entry);
  }
  await mkdir(output, { mode: 0o700 });
  for (const kind of componentKinds) {
    const exclusions = kind === "core" ? [modules] : [
      modules + "/node-pty/prebuilds/win32-*", modules + "/node-pty/prebuilds/darwin-*",
      modules + "/node-pty/build/Release/obj.target"
    ];
    execFileSync("tar", ["--hard-dereference", "--sort=name", "--mtime=@0", "--owner=0", "--group=0",
      "--numeric-owner", ...exclusions.map(path => "--exclude=" + path),
      "-czf", join(output, kind + ".tar.gz"), ...groups[kind]], { cwd: stage, stdio: "inherit" });
  }
}

// Resolve from the committed lockfile with the host's Cargo cache. Only the
// vendored sources travel to Docker, never the host registry or credentials.
export function vendorLinuxCrates(sources) {
  const folder = dirname(sources);
  const native = "apps/backend/native";
  execFileSync("tar", ["-xf", sources, "-C", folder, native]);
  execFileSync("cargo", ["vendor", "--locked", "--respect-source-config", "--quiet", "vendor"],
    { cwd: join(folder, native), stdio: ["ignore", "ignore", "inherit"] });
  // Omit macOS extended attributes and creation times unknown to GNU tar.
  execFileSync("tar", ["-rf", sources, "--format=ustar", "-C", folder, native + "/vendor"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}

export function buildVendoredNative(native, run = execFileSync) {
  run("cargo", ["build", "--release", "--frozen",
    "--config", 'source.crates-io.replace-with="vendored-sources"',
    "--config", 'source.vendored-sources.directory="vendor"'], { cwd: native, stdio: "inherit" });
}

export function buildLinuxDependencies(source, status = readFileSync("/proc/self/status", "utf8"), run = execFileSync) {
  // Under Colima's x64 emulation, npm also forks a native toolchain for
  // node-pty. Keep both builds on the first CPU in Docker's allowed set.
  const cpu = status.match(/^Cpus_allowed_list:[ \t]*(\d+)/m)?.[1];
  if (!cpu) throw new Error("Cannot determine Linux builder CPU affinity");
  const pinned = (bin, args, options) => run("taskset", ["-c", cpu, bin, ...args], options);
  pinned("npm", ["ci", "--prefer-offline", "--include=optional", "--no-audit", "--no-fund", "--no-update-notifier"],
    { cwd: source, stdio: "inherit" });
  buildVendoredNative(join(source, "native"), pinned);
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
    buildLinuxDependencies(source);
    const native = join(source, "native");
    await copyFile(join(process.env.CARGO_TARGET_DIR, "release/libcorptie_native.so"), join(native, "corptie_native.node"));
    await verifyNativeDatabaseDependencies(native);
    await copyBackendPayload(source, dest);
    await copyFile(process.execPath, join(stage, "node"));
    await stamp(dest, { build });
    run(join(stage, "node"), [join(root, "scripts/check-database-upgrades.mjs"), "--package", dest], dest);
    run(join(stage, "node"), ["-e", "require('./native/corptie_native.node'); require('node-pty'); require('node:sqlite')"], dest);
    await packageLinuxComponents(stage, output);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// A loopback proxy on the Mac is reachable via the VM gateway, not the
// container's own loopback. Only pass a configured, local proxy to Colima.
function containerProxy() {
  if (process.platform !== "darwin" || process.env.DOCKER_HOST ||
      execFileSync("docker", ["context", "show"], { encoding: "utf8" }).trim() !== "colima") return [];
  return colimaProxyArgs(execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8" }));
}

export function colimaProxyArgs(settings, run = execFileSync) {
  const port = settings.match(/^\s*HTTPSPort\s*:\s*(\d+)\s*$/m)?.[1];
  if (!port || !/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(settings) ||
      !/^\s*HTTPSProxy\s*:\s*127\.0\.0\.1\s*$/m.test(settings)) return [];
  // Colima changes to the caller's directory inside the VM before running
  // getent. The checkout or its symlink may exist only on the Mac.
  const gateway = run("colima", ["ssh", "--", "getent", "hosts", "host.lima.internal"],
    { cwd: "/", encoding: "utf8" }).trim().split(/\s+/)[0];
  if (!/^\d+(?:\.\d+){3}$/.test(gateway)) throw new Error("Cannot resolve Colima host proxy");
  const proxy = "http://" + gateway + ":" + port;
  return ["-e", "HTTPS_PROXY=" + proxy, "-e", "https_proxy=" + proxy, "-e", "HTTP_PROXY=" + proxy, "-e", "http_proxy=" + proxy];
}

// npm checks each tarball against package-lock.json. Cargo also uses mtimes,
// so isolate its output by toolchain and source tree even on a Git rollback.
export function linuxCacheArgs(image, nativeTree) {
  if (!/^sha256:[0-9a-f]{64}$/u.test(image)) throw new Error("Missing Linux builder image ID");
  if (!/^[0-9a-f]{40}$/u.test(nativeTree)) throw new Error("Missing native source tree ID");
  return [
    "--mount", "type=volume,src=corptie-backend-linux-x64-npm,dst=/root/.npm/_cacache",
    "--mount", "type=volume,src=corptie-backend-linux-x64-cargo,dst=/cargo-target",
    "-e", "CARGO_TARGET_DIR=/cargo-target/" + image.slice(7) + "/" + nativeTree
  ];
}

// Only Docker-managed caches persist. Sources and archives use stdin/stdout.
export async function buildLinuxInDocker(sources, archive, build) {
  const image = execFileSync("docker", ["build", "--platform", "linux/amd64", "--quiet", "-"], {
    input: await readFile(join(root, "scripts/backend-release.Dockerfile")), encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"]
  }).trim();
  const nativeTree = execFileSync("git", ["rev-parse", build.commit + ":apps/backend/native"],
    { cwd: root, encoding: "utf8" }).trim();
  const caches = linuxCacheArgs(image, nativeTree);
  const input = await open(sources, "r");
  try {
    const wrapper = archive + ".tar";
    const output = await open(wrapper, "wx", 0o600);
    try {
      execFileSync("docker", ["run", "--rm", "--platform", "linux/amd64", ...caches, ...containerProxy(), "-i", image,
        build.version, build.commit], { stdio: [input.fd, output.fd, "inherit"] });
    } finally { await output.close(); }
    await mkdir(archive, { mode: 0o700 });
    execFileSync("tar", ["-xf", wrapper, "-C", archive, ...componentKinds.map(kind => kind + ".tar.gz")]);
    await rm(wrapper);
  } finally { await input.close(); }
}

export async function signLinuxArchive(archive, output, metadata, keyPath) {
  const seed = (await readFile(keyPath, "utf8")).trim();
  keyMatches(seed, metadata.source.publicKey);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed, "base64")]), format: "der", type: "pkcs8" });
  await publishArchive(archive, output, metadata, key);
}

export async function bundleLinuxArchive(archive, directory, build) {
  // The signed app binds these components to its public key. The private key
  // never leaves this process and is independent of both publishing keys.
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const source = { bundled: true, publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64") };
  const metadata = { build, source };
  await publishArchive(archive, join(directory, "releases"), metadata, privateKey);
  await stamp(directory, metadata);
}

async function publishArchive(archive, output, metadata, key) {
  const name = archiveName(metadata.build.buildId, "x64");
  const components = [];
  for (const kind of componentKinds) {
    const file = join(archive, kind + ".tar.gz");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    components.push({ kind, size: (await stat(file)).size, sha256: hash.digest("hex") });
  }
  const supersedes = (process.env.CORPTIE_BACKEND_SUPERSEDES ?? "").split(",").filter(Boolean);
  const data = { ...metadata.build, platform: "linux", arch: "x64", libc: "glibc",
    components, supersedes };
  const bytes = Buffer.from(JSON.stringify(data));
  const envelope = { payload: bytes.toString("base64"), signature: sign(null, bytes, key).toString("base64") };
  verifyManifest(envelope, metadata.source.publicKey, metadata.build, "x64");
  await mkdir(output, { recursive: true });
  const temporary = await mkdtemp(join(output, ".release-"));
  const published = [];
  try {
    for (const kind of componentKinds) {
      await copyFile(join(archive, kind + ".tar.gz"), join(temporary, componentName(name, kind)));
    }
    await writeFile(join(temporary, name + ".json"), JSON.stringify(envelope));
    // Publish the manifest last. Never replace an existing release.
    for (const file of [...componentKinds.map(kind => componentName(name, kind)), name + ".json"]) {
      await link(join(temporary, file), join(output, file));
      published.push(file);
    }
  } catch (error) {
    for (const file of published) await rm(join(output, file));
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, version, directory, expectedCommit] = process.argv.slice(2);
  const keyPath = process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE;
  delete process.env.CORPTIE_UPDATE_PRIVATE_KEY_FILE;
  if (!directory || !["stamp", "linux", "bundle", "archive"].includes(action)) throw new Error("Expected stamp|linux|bundle|archive VERSION PATH");
  if (action === "archive") {
    await buildLinuxArchive(directory, releaseMetadata(version, expectedCommit, {}).build);
  } else {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    if (expectedCommit && expectedCommit !== commit) throw new Error("Release checkout changed");
    const metadata = releaseMetadata(version, commit, action === "bundle" ? {} : process.env);
    if (action === "stamp") {
      await stamp(resolve(directory), metadata);
    } else {
      if (action === "linux" && (!metadata.source || !keyPath)) throw new Error("Backend release source and signing key required");
      const inputs = ["apps/backend", "scripts/package-backend-release.mjs", "scripts/backend-release.Dockerfile",
        "scripts/macos-update.mjs", "scripts/check-database-upgrades.mjs", "scripts/check-database-boundary.mjs",
        "scripts/check-native-database-dependencies.mjs", "scripts/database-upgrades"];
      if (execFileSync("git", ["status", "--porcelain", "--", ...inputs], { cwd: root }).length) {
        throw new Error("Commit backend build inputs before packaging so Mac and Linux use the same source");
      }
      const folder = await mkdtemp(join(tmpdir(), "corptie-linux-"));
      try {
        const sources = join(folder, "sources.tar");
        const archive = join(folder, "components");
        // A backend-only JS commit must not make unchanged Rust inputs look newer than their outputs.
        execFileSync("git", ["archive", "--mtime=2000-01-01T00:00:00Z", "-o", sources, commit, ...inputs], { cwd: root });
        vendorLinuxCrates(sources);
        await buildLinuxInDocker(sources, archive, metadata.build);
        if (action === "bundle") await bundleLinuxArchive(archive, resolve(directory), metadata.build);
        else await signLinuxArchive(archive, resolve(directory), metadata, keyPath);
        console.log(archiveName(metadata.build.buildId, "x64"));
      } finally { await rm(folder, { recursive: true, force: true }); }
    }
  }
}

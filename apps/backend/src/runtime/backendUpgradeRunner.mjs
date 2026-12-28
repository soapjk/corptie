// This module is also sent by the trusted desktop over pinned SSH. Keep the
// bootstrap self-contained: no code in an incoming archive runs before it is
// authenticated. Only the two fixed, per-user launcher layouts are supported.
import { createHash, createPublicKey, verify, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat, statfs } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = join(homedir(), ".local/share/corptie");
const launcher = join(homedir(), ".local/bin/corptie");
const releases = join(root, "releases");
const work = join(root, "upgrade");
const receipt = join(work, "operation.json");
const dataRoot = join(root, "data");
const db = join(dataRoot, "database/corptie.sqlite");
const ownerFile = join(dataRoot, "state/backend-owner.lock/owner.json");
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const maxSize = 2 * 1024 ** 3;
const fail = code => { throw Object.assign(new Error(code), { upgradeCode: code }); };
export const validWorkloadPolicy = policy => policy === "interruptPendingApprovals" || policy === "interruptAll";

// Force is authorization to interrupt work, never to take over another
// maintenance operation, an unready store, or an incomplete inspection.
const interruptible = new Set(["active_session_turns", "agent_work_queue", "scheduled_tasks",
  "worktree_integrations", "artifact_writes", "live_provider_turns", "provider_executions",
  "background_memory_tasks", "background_choice_tasks"]);

export function canInterruptWork(blockers) {
  return Array.isArray(blockers) && blockers.length > 0 && blockers.every(item =>
    interruptible.has(item?.kind) && Number.isSafeInteger(item.count) && item.count > 0);
}

export function assertUpgradeReady(result, expectedState, workloadPolicy) {
  if (result.state === expectedState) return;
  if (result.state === "busy" && workloadPolicy === "interruptAll" && canInterruptWork(result.blockers)) return;
  fail(result.state === "busy" ? "busy" : "inspection_changed");
}

export function archiveName(id, arch) {
  if (!safeName.test(id) || !["x64", "arm64"].includes(arch)) fail("unsupported_platform");
  return "Corptie-Backend-" + id + "-linux-" + arch + "-gnu.tar.gz";
}

export const componentKinds = ["core", "runtime", "providers"];

export function componentName(archive, kind) {
  if (!componentKinds.includes(kind)) fail("release_conflict");
  return kind === "core" ? archive : archive.slice(0, -7) + "-" + kind + ".tar.gz";
}

export function verifyManifest(envelope, key, target, arch) {
  const { payload, signature } = envelope ?? {};
  if (typeof payload !== "string" || payload.length > 16384 || typeof signature !== "string" ||
      typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/u.test(key)) fail("invalid_signature");
  const bytes = Buffer.from(payload, "base64");
  const signed = Buffer.from(signature, "base64");
  if (bytes.toString("base64") !== payload || signed.length !== 64 ||
      signed.toString("base64") !== signature) fail("invalid_signature");
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(key, "base64")]), format: "der", type: "spki" });
  if (!verify(null, bytes, publicKey, signed)) fail("invalid_signature");
  let value;
  try { value = JSON.parse(bytes); } catch { fail("invalid_signature"); }
  if (typeof value?.buildId !== "string" || !target) fail("release_conflict");
  if (!safeName.test(value.buildId) || value.platform !== "linux" || value.arch !== arch || value.libc !== "glibc" ||
      "size" in value || "sha256" in value || !Array.isArray(value.components) ||
      value.components.length !== componentKinds.length || value.components.some((item, index) =>
        item?.kind !== componentKinds[index] || !Number.isSafeInteger(item.size) || item.size < 1 ||
        typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.sha256)) ||
      value.components.reduce((sum, item) => sum + item.size, 0) > maxSize || !Array.isArray(value.supersedes) ||
      !value.supersedes.every(id => typeof id === "string" && safeName.test(id)) ||
      ["version", "channel", "buildId", "commit", "schemaVersion"].some(field => value[field] !== target[field])) {
    fail("release_conflict");
  }
  return value;
}

export function parseLauncher(text) {
  const lines = text.trimEnd().split("\n");
  const release = /^release="\$HOME\/\.local\/share\/corptie\/releases\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,95})"$/u.exec(lines[2])?.[1];
  const git = /^git_root="(\$release|\$HOME\/\.local\/share\/corptie\/releases\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,95})\/(git-linux-[0-9.]+)\/usr"$/u.exec(lines[3]);
  const middle = git ? [lines[3], 'export PATH="$git_root/bin:$PATH"',
    'export GIT_EXEC_PATH="$git_root/lib/git-core"', 'export GIT_TEMPLATE_DIR="$git_root/share/git-core/templates"'] : [];
  const expected = ["#!/bin/sh", "set -eu", lines[2], ...middle, "export CORPTIE_ENV=production",
    'export CORPTIE_DATA_ROOT="$HOME/.local/share/corptie/data"', 'cd "$release/apps/backend"', 'exec "$release/node" src/server.mjs'];
  if (!release || expected.join("\n") !== lines.join("\n")) fail("launcher_unsupported");
  return { release, git: git && join(releases, git[1] === "$release" ? release : basename(git[1]), git[2], "usr") };
}

export function replaceRelease(text, target) {
  if (!safeName.test(target)) fail("release_conflict");
  const { release } = parseLauncher(text);
  // The legacy Git distribution belongs to the original release. Keep its
  // working, pinned path when switching the Node runtime and backend together.
  const next = text.replace('git_root="$release/', 'git_root="$HOME/.local/share/corptie/releases/' + release + "/")
    .replace('release="$HOME/.local/share/corptie/releases/' + release + '"',
      'release="$HOME/.local/share/corptie/releases/' + target + '"');
  if (parseLauncher(next).release !== target) fail("launcher_unsupported");
  return next;
}

async function optional(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

async function privatePath(path, directory = false) {
  const info = await lstat(path);
  if (!(directory ? info.isDirectory() : info.isFile()) || info.uid !== process.getuid() ||
      (info.mode & 0o022) || await realpath(path) !== path) fail("unsafe_installation");
  return info;
}

async function atomic(path, text, mode) {
  const temporary = path + ".new-" + randomUUID();
  const file = await open(temporary, "wx", mode);
  try { await file.writeFile(text); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, path);
  const parent = await open(dirname(path), "r");
  try { await parent.sync(); } finally { await parent.close(); }
}

async function local(path) {
  const response = await fetch("http://127.0.0.1:47321" + path,
    { redirect: "error", signal: AbortSignal.timeout(6000) });
  if (!response.ok) fail("gateway_unavailable");
  return response.json();
}

// Only the service owner's Unix socket can prepare the maintenance lease.
async function admin(action, buildId, serverId, operationId, expectedPid, workloadPolicy) {
  const { socketPath } = await local("/client/v1/host-grants/owner-endpoint");
  if (typeof socketPath !== "string" || !/^\/tmp\/corptie-enroll-[\w-]+\/owner\.sock$/u.test(socketPath)) {
    fail("gateway_unavailable");
  }
  const directory = await privatePath(dirname(socketPath), true);
  const socket = await lstat(socketPath);
  if ((directory.mode & 0o077) || !socket.isSocket() || socket.uid !== process.getuid()) fail("unsafe_installation");
  try {
    return await new Promise((resolve, reject) => {
      const request = http.request({ method: "POST", socketPath, path: "/backend-maintenance",
        signal: AbortSignal.timeout(12000), headers: { "content-type": "application/json" } }, response => {
        let text = "";
        response.setEncoding("utf8");
        response.on("error", reject);
        response.on("data", chunk => {
          text += chunk;
          if (text.length > 16384) request.destroy(new Error("Response limit"));
        });
        response.on("end", () => {
          try {
            if (response.statusCode !== 200) fail("gateway_unavailable");
            resolve(JSON.parse(text));
          } catch (error) { reject(error); }
        });
      });
      request.on("error", reject);
      request.end(JSON.stringify({ action, buildId, serverId, operationId, expectedPid, workloadPolicy }));
    });
  } catch { fail("gateway_unavailable"); }
}

async function health() {
  try {
    const result = await local("/health");
    if (result.service !== "corptie-backend" || !result.ok || result.developmentPreview) fail("service_mismatch");
    return result;
  } catch (e) {
    if (e.cause?.code === "ECONNREFUSED") return null;
    throw e;
  }
}

// An unclean shutdown leaves owner.json behind. Only ESRCH proves the
// recorded process is gone. The backend itself retires the lock on startup.
async function offlineOwner() {
  const text = await optional(ownerFile);
  if (text === null) return null;
  let owner;
  try { owner = JSON.parse(text); } catch { fail("unsafe_installation"); }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) fail("unsafe_installation");
  try { process.kill(owner.pid, 0); }
  catch (error) { if (error.code === "ESRCH") return null; }
  return owner;
}

async function supervisor(pid) {
  const init = (await readFile("/proc/1/comm", "utf8")).trim();
  if (init === "sshd" && (await readFile("/proc/self/cgroup", "utf8")).trim() === "0::/") {
    if (pid && !/^PPid:\s+1$/mu.test(await readFile("/proc/" + pid + "/status", "utf8"))) fail("supervisor_unsupported");
    return "standalone";
  }
  if (init === "systemd") {
    const show = async key => (await exec("systemctl", ["--user", "show", "corptie-backend.service",
      "--property=" + key, "--value"], { timeout: 5000 })).stdout.trim();
    const linger = (await exec("loginctl", ["show-user", String(process.getuid()), "-p", "Linger", "--value"],
      { timeout: 5000 })).stdout.trim();
    if (linger === "yes" && (await show("ExecStart")).includes("path=" + launcher + " ;") &&
        Number(await show("MainPID")) === (pid ?? 0)) return "systemd";
  }
  fail("supervisor_unsupported");
}

async function inspect(checkIdle = false) {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch) ||
      !process.report.getReport().header.glibcVersionRuntime) fail("unsupported_platform");
  const previous = JSON.parse(await optional(receipt) ?? "null");
  if (previous?.state === "recovery_required") return { state: "recovery_required" };
  if (previous && !previous.finished) {
    const processId = previous.pid;
    const command = Number.isSafeInteger(processId) && await optional("/proc/" + processId + "/cmdline");
    return { state: command && command.split("\0").includes(previous.operationId) ? "in_progress" : "recovery_required" };
  }
  const live = await health();
  if (!await lstat(launcher).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })) return { state: live ? "launcher_unsupported" : "not_installed" };
  await Promise.all([privatePath(root, true), privatePath(releases, true), privatePath(dataRoot, true),
    privatePath(launcher), privatePath(dirname(launcher), true), privatePath(db)]);
  const { release, git } = parseLauncher(await readFile(launcher, "utf8"));
  const folder = join(releases, release);
  await privatePath(folder, true);
  if (git) await access(join(git, "bin/git"));
  const pkg = JSON.parse(await readFile(join(folder, "apps/backend/package.json"), "utf8"));
  if (pkg.name !== "@corptie/backend") fail("service_mismatch");
  const current = pkg.corptieRelease ?? { version: pkg.version, buildId: null };
  const base = { arch: process.arch, release, current,
    lastOperation: previous?.operationId, lastState: previous?.state, lastReason: previous?.reason };
  const owner = live ? JSON.parse(await optional(ownerFile) ?? "null") : await offlineOwner();
  if (!live && owner) return { ...base, state: "service_unresponsive" };
  if (live && !current.buildId) {
    try { await supervisor(owner?.pid); }
    catch { return { ...base, state: "supervisor_unsupported" }; }
    return { ...base, state: "requires_adoption" };
  }
  if (live && (!live.storeReady || live.maintenance || live.schemaMigration?.active)) return { ...base, state: "busy" };
  if (live && (!Number.isSafeInteger(owner?.pid) || owner.pid < 2 || owner.port !== 47321 ||
      await readlink("/proc/" + owner.pid + "/cwd") !== join(folder, "apps/backend") ||
      await readlink("/proc/" + owner.pid + "/exe") !== join(folder, "node") ||
      (live.buildId ?? null) !== current.buildId)) fail("service_mismatch");
  let manager;
  try { manager = await supervisor(owner?.pid); } catch { return { ...base, state: "supervisor_unsupported" }; }
  if (live && (live.commit !== current.commit || live.channel !== current.channel ||
      live.schemaVersion !== current.schemaVersion || live.version !== current.version ||
      live.platform !== "linux" || live.arch !== process.arch || owner.environment !== "production")) fail("service_mismatch");
  if (live && !live.deviceGatewayReady) return { ...base, state: "gateway_unavailable" };
  const identity = live && await admin(checkIdle ? "inspect" : "identity", current.buildId);
  if (identity && identity.pid !== owner.pid) fail("service_mismatch");
  let serverId = identity?.serverId ?? null;
  if (!live && current.buildId) {
    // Pin the installed data root even while its owner socket is unavailable.
    const devices = join(dataRoot, "client-devices/devices.json");
    try {
      await privatePath(devices);
      serverId = JSON.parse(await readFile(devices, "utf8")).serverId;
    } catch (error) { fail(error.upgradeCode ?? "service_mismatch"); }
    if (typeof serverId !== "string" || !uuid.test(serverId)) fail("service_mismatch");
  }
  const inspected = { ...base, manager, pid: owner?.pid ?? null,
    canInterruptApprovals: identity?.canInterruptApprovals === true,
    serverId, ownershipId: owner?.ownershipId ?? null };
  if (identity?.blockers?.length) return { ...inspected, state: "busy", blockers: identity.blockers };
  return { ...inspected, state: "inspected" };
}

async function ensureCapacity(directory, bytes) {
  const { bavail, bsize } = await statfs(directory);
  if (bavail * bsize < bytes + 128 * 1024 ** 2) fail("insufficient_space");
}

async function unpack(archive, folder) {
  const { stdout } = await exec("tar", ["--quoting-style=escape", "--numeric-owner", "-tvzf", archive],
    { maxBuffer: 32 * 1024 ** 2, timeout: 120000 });
  let bytes = 0;
  const entries = stdout.trimEnd().split("\n");
  if (entries.length > 150000) fail("invalid_archive");
  for (const line of entries) {
    const match = /^([-d])\S+\s+\d+\/\d+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/u.exec(line);
    if (!match || !/^(node$|apps\/$|apps\/backend\/)/u.test(match[3]) ||
        /[\\\x00-\x1f]/u.test(match[3]) || match[3].split("/").includes("..")) fail("invalid_archive");
    bytes += Number(match[2]);
    if (bytes > 8 * 1024 ** 3) fail("invalid_archive");
  }
  await ensureCapacity(folder, bytes);
  await exec("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", folder],
    { timeout: 180000 });
}

// The descriptor stays open for the whole transfer. Linux releases the flock
// even if SSH dies, so two attempts can never append at the same offset.
async function withStageLock(action) {
  const handle = await open(work, "r");
  try {
    const child = spawn("/usr/bin/flock", ["-n", "-E", "75", "3"],
      { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    if (code === 75) fail("transfer_locked");
    if (code !== 0) fail("unsafe_installation");
    return await action();
  } finally { await handle.close(); }
}

async function fileSize(path) {
  try { return (await privatePath(path)).size; }
  catch (error) { if (error.code !== "ENOENT") throw error; return 0; }
}

async function transferPlan(temporary, components) {
  const files = [];
  let reusedBytes = 0;
  for (const part of components) {
    const cached = join(work, part.kind + "-" + part.sha256 + ".tar.gz");
    const reuse = part.kind !== "core" && await fileSize(cached) === part.size;
    const path = reuse ? cached : join(temporary, part.kind + "-" + part.sha256 + ".part");
    const offset = reuse ? part.size : await fileSize(path);
    if (offset > part.size) fail("invalid_archive");
    if (reuse) reusedBytes += part.size;
    files.push({ ...part, path, offset, reuse, cached });
  }
  return { files, reusedBytes };
}

// stdin contains only the missing suffixes in manifest order. File lengths,
// never sender-side counters, are the checkpoint after a broken connection.
export async function receiveComponents(files, stream, report) {
  let receivedBytes = files.reduce((sum, file) => sum + file.offset, 0);
  const pending = files.filter(file => file.offset < file.size);
  let index = 0, handle, remaining, last = 0;
  try {
    for await (const chunk of stream) {
      let cursor = 0;
      while (cursor < chunk.length) {
        const file = pending[index];
        if (!file) fail("invalid_archive");
        if (!handle) {
          handle = await open(file.path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY |
            constants.O_NOFOLLOW, 0o600);
          if ((await handle.stat()).size !== file.offset) fail("transfer_interrupted");
          remaining = file.size - file.offset;
        }
        const count = Math.min(remaining, chunk.length - cursor);
        await handle.writeFile(chunk.subarray(cursor, cursor + count));
        cursor += count;
        remaining -= count;
        receivedBytes += count;
        if (!remaining) {
          await handle.close();
          handle = null;
          index++;
        }
      }
      if (Date.now() - last >= 500 || index === pending.length) {
        report({ state: "transferring", receivedBytes });
        last = Date.now();
      }
    }
    if (index !== pending.length) fail("transfer_interrupted");
  } finally { await handle?.close(); }
}

async function stage(input, manifest, report) {
  const temporary = join(work, "stage-" + input.operationId);
  const folder = join(temporary, "next"), ready = join(temporary, "ready");
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  await privatePath(temporary, true);
  if (await optional(ready) === input.manifest.payload) return { state: "staged" };
  const { files, reusedBytes } = await transferPlan(temporary, manifest.components);
  const offsets = files.map(file => file.offset);
  await ensureCapacity(work, files.reduce((sum, file) => sum + file.size - file.offset, 0));
  if (input.action === "plan") return { state: "planned", offsets, reusedBytes };
  if (!Array.isArray(input.offsets) || offsets.some((size, i) => size !== input.offsets[i])) fail("transfer_interrupted");
  const idle = setTimeout(() => process.stdin.destroy(new Error("transfer_interrupted")), 90000);
  try {
    await receiveComponents(files, process.stdin, packet => { idle.refresh(); report(packet); });
  } catch (error) {
    fail(error.upgradeCode ?? (error.code === "ENOSPC" ? "insufficient_space" :
      error.message === "transfer_interrupted" ? "transfer_interrupted" : "installation_failed"));
  } finally { clearTimeout(idle); }
  report({ state: "verifying" });
  await rm(folder, { force: true, recursive: true });
  await mkdir(folder, { mode: 0o700 });
  for (const file of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file.path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
      hash.update(chunk);
    }
    if (hash.digest("hex") !== file.sha256) {
      await rm(file.path);
      fail(file.reuse ? "cache_miss" : "invalid_archive");
    }
    await unpack(file.path, folder).catch(error => fail(error.upgradeCode ?? "invalid_archive"));
  }
  const backend = join(folder, "apps/backend");
  const metadata = JSON.parse(await readFile(join(backend, "package.json"), "utf8")).corptieRelease;
  if (["version", "buildId", "commit", "channel", "schemaVersion"].some(k => metadata?.[k] !== manifest[k])) {
    fail("release_conflict");
  }
  await exec(join(folder, "node"), ["-e", "require('./native/corptie_native.node');require('node-pty');" +
    "import('./src/application/backendBuildInfo.mjs').then(({currentBuild}) => {" +
    "if (!process.versions.sqlite || currentBuild.buildId !== process.argv[1]) process.exitCode = 1;})",
    manifest.buildId], { cwd: backend, timeout: 10000 }).catch(() => fail("invalid_archive"));
  // Retain only one authenticated runtime and Provider set. Never link a
  // running installation into another release's writable staging directory.
  for (const file of files) {
    if (!file.reuse && file.kind !== "core") await rename(file.path, file.cached);
  }
  for (const name of await readdir(work)) {
    if (/^(runtime|providers)-[a-f0-9]{64}\.tar\.gz$/u.test(name) &&
        !files.some(file => file.cached === join(work, name))) await rm(join(work, name));
  }
  await atomic(ready, input.manifest.payload, 0o600);
  return { state: "staged" };
}

async function stop(info, operationId, workloadPolicy) {
  // Always drain admitted requests. The owner returns a typed workload
  // refusal only after draining; a competing lease or timeout cannot pass.
  const ready = await admin("prepare", info.current.buildId, info.serverId, operationId, info.pid, workloadPolicy);
  assertUpgradeReady(ready, "prepared", workloadPolicy);
  const leased = ready.state === "prepared";
  const deadline = Date.now() + (leased ? Math.min(ready.leaseMs, 25000) : 25000);
  let sent = false;
  try {
    if (!leased) {
      // A workload refusal releases the idle lease. Revalidate the installation
      // under the supervisor lock immediately before the explicit interruption.
      const live = await health();
      if (!live?.storeReady || live.maintenance || live.schemaMigration?.active) fail("busy");
      const identity = await admin("identity", info.current.buildId, info.serverId);
      if (identity.pid !== info.pid || identity.serverId !== info.serverId ||
          live.buildId !== info.current.buildId) fail("inspection_changed");
    }
    const owner = JSON.parse(await readFile(ownerFile, "utf8"));
    if (owner.ownershipId !== info.ownershipId || owner.pid !== info.pid ||
        await readlink("/proc/" + info.pid + "/exe") !== join(releases, info.release, "node") ||
        !(Date.now() < deadline)) fail("service_mismatch");
    if (info.manager === "systemd") {
      await exec("systemctl", ["--user", "stop", "corptie-backend.service"], { timeout: 20000 })
        .catch(() => fail("stop_timeout"));
    } else {
      process.kill(info.pid, "SIGTERM");
    }
    sent = true;
    while (Date.now() < deadline) {
      const status = await optional("/proc/" + info.pid + "/status");
      if ((!status || /^State:\s+Z\b/mu.test(status)) && !(await optional(ownerFile)) && !await health()) return;
      await delay(250);
    }
    fail("stop_timeout");
  } catch (error) {
    if (sent || error.upgradeCode === "stop_timeout") fail("stop_timeout");
    if (leased) await admin("release", info.current.buildId, info.serverId, operationId).catch(() => {});
    throw error;
  }
}

async function start(manager) {
  if (manager === "systemd") {
    await exec("systemctl", ["--user", "start", "corptie-backend.service"], { timeout: 30000 });
    return;
  }
  const logs = join(homedir(), ".local/state/corptie");
  await mkdir(logs, { recursive: true, mode: 0o700 });
  await privatePath(logs, true);
  const output = await open(join(logs, "backend.log"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const child = spawn(launcher, [], { detached: true, cwd: homedir(), stdio: ["ignore", output.fd, output.fd] });
    await new Promise((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
    child.unref();
  } finally { await output.close(); }
}

async function waitReady(expected, serverId, restoring = false, onBackup) {
  let limit = Date.now() + 90000, lastProgress;
  const cap = Date.now() + 3600000;
  while (Date.now() < Math.min(cap, limit)) {
    const status = await health().catch(() => null);
    if (onBackup && status?.buildId === expected.buildId && uuid.test(status.schemaUpgradeId)) {
      await onBackup(status.schemaUpgradeId);
    }
    if (status?.schemaMigration?.active && lastProgress !== status.schemaMigration.progressSeq) {
      lastProgress = status.schemaMigration.progressSeq;
      limit = Date.now() + 180000;
    }
    if (status?.storeReady && !status.maintenance && !status.schemaMigration?.active &&
        status.deviceGatewayReady && status.buildId === expected.buildId && status.commit === expected.commit &&
        status.schemaVersion === expected.schemaVersion && (restoring || status.databaseSchemaVersion === expected.schemaVersion) &&
        status.channel === expected.channel &&
        status.version === expected.version && status.arch === process.arch && status.platform === "linux") {
      const identity = await admin("identity", expected.buildId, serverId);
      const owner = JSON.parse(await readFile(ownerFile, "utf8"));
      const executable = await readlink("/proc/" + identity.pid + "/exe");
      if (identity.pid !== owner.pid || executable !== join(releases, expected.release ?? expected.buildId, "node") ||
          (serverId && identity.serverId !== serverId)) fail("service_mismatch");
      return identity.serverId;
    }
    await delay(750);
  }
  fail("startup_timeout");
}

// Called only from the already verified staging directory, under an OS lock.
// Nothing in this process needs an open SSH stream to finish or restore.
async function activate(input) {
  const { operationId, current, target, expectedServerId, workloadPolicy } = input;
  const temporary = join(work, "stage-" + operationId);
  const next = join(temporary, "next");
  const destination = join(releases, target.buildId);
  const control = { operationId, pid: process.pid, previous: current.release, target: target.buildId, workloadPolicy };
  const record = async (state, finished = false, reason) => {
    await atomic(receipt, JSON.stringify({ ...control, state, finished, reason }), 0o600);
  };
  // The user may have started new work while the archive was in flight.
  const info = await inspect(workloadPolicy !== "interruptAll");
  if (info.state !== "inspected" && info.state !== "busy") fail(info.state);
  assertUpgradeReady(info, "inspected", workloadPolicy);
  assertUpgradeTarget(info, current, operationId, expectedServerId);
  const originalMode = (await privatePath(launcher)).mode & 0o777;
  const source = await readFile(launcher, "utf8");
  const replacement = replaceRelease(source, target.buildId);
  const { dataRootDatabaseOperation: database, closeDataRootDatabaseWorkers: close } =
    await import("./dataRootDatabasePort.mjs");
  const { requiresSchemaBackup } = await import("../store/migrations/versionRules.mjs");
  let stopped = false, launched = false, moved = false;
  await record("draining");
  try {
    if (await lstat(destination).then(() => true, e => e.code === "ENOENT" ? false : Promise.reject(e))) fail("release_exists");
    if (Number.isSafeInteger(info.current.schemaVersion) && requiresSchemaBackup(info.current.schemaVersion, target.schemaVersion)) {
      await ensureCapacity(dataRoot, (await stat(db)).size * 3);
    }
    if (info.pid) {
      await stop(info, operationId, workloadPolicy);
      stopped = true;
    }
    if (await offlineOwner() || await health()) fail("busy");
    const { schemaVersion, blockers } = await database("upgradeCheck", { sourcePath: db, checkIdle: workloadPolicy !== "interruptAll" });
    if (blockers.length) fail(info.pid ? "busy" : "offline_work_pending");
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > target.schemaVersion) fail("schema_conflict");
    // The stopped database is authoritative, even if the previous release
    // advertised a different version. Match the candidate migration worker.
    const backupRequired = requiresSchemaBackup(schemaVersion, target.schemaVersion);
    const sourceFile = backupRequired ? await stat(db) : null;
    if (backupRequired) await ensureCapacity(dataRoot, sourceFile.size * 3);
    await close();
    if (await readFile(launcher, "utf8") !== source || await offlineOwner() || await health()) fail("inspection_changed");
    await record("switching");
    await rename(next, destination);
    moved = true;
    await atomic(launcher, replacement, originalMode);
    await record(backupRequired ? "backing_up" : schemaVersion < target.schemaVersion ? "migrating" : "starting");
    // systemctl may time out after accepting the start. A local spawn
    // failure before the spawn event, on the other hand, started no process.
    launched = info.manager === "systemd";
    await start(info.manager);
    launched = true;
    const onBackup = async id => {
      if (control.schemaUpgradeId === id) return;
      control.schemaUpgradeId = id;
      control.backup = join(dataRoot, "backups", "schema-upgrades", id, "before.sqlite");
      await record("migrating");
    };
    control.serverId = await waitReady(target, info.serverId || expectedServerId, false, backupRequired ? onBackup : undefined);
    if (backupRequired) {
      if (!control.schemaUpgradeId) fail("backup_failed");
      const backup = await privatePath(control.backup);
      const operation = JSON.parse(await readFile(join(dirname(control.backup), "operation.json"), "utf8"));
      if (operation.operationId !== control.schemaUpgradeId || operation.state !== "completed" ||
          operation.sourceVersion !== schemaVersion || operation.actualVersion !== target.schemaVersion ||
          operation.source.dev !== sourceFile.dev || operation.source.ino !== sourceFile.ino ||
          operation.backup !== control.backup || !backup.size || (backup.mode & 0o077)) fail("backup_failed");
    }
    await record("completed", true);
  } catch (error) {
    const reason = error.upgradeCode ?? "installation_failed";
    // Once the candidate can have accepted writes, do not replace the DB or
    // start older code. Even a timeout can mean a live migration.
    if (launched || reason === "stop_timeout") {
      await record("recovery_required", true, reason);
    } else if (stopped || moved) {
      try {
        if (await offlineOwner() || await health()) fail("busy");
        const activeLauncher = await readFile(launcher, "utf8");
        if (activeLauncher === replacement) await atomic(launcher, source, originalMode);
        else if (activeLauncher !== source) fail("inspection_changed");
        if (moved) await rename(destination, next);
        if (stopped) {
          await start(info.manager);
          await waitReady({ ...info.current, release: info.release }, info.serverId, true);
        }
        await record(stopped ? "rolled_back" : "failed", true, reason);
      } catch { await record("recovery_required", true, reason); }
    } else {
      await record(reason === "busy" ? "busy" : "failed", true, reason);
    }
  } finally {
    await close();
    await rm(temporary, { recursive: true, force: true });
  }
}

async function supervise(input, report) {
  const { operationId, current } = input;
  const stagePath = join(work, "stage-" + operationId, "next");
  const args = ["-n", "-E", "75", "--close", work, join(stagePath, "node"),
    join(stagePath, "apps/backend/src/runtime/backendUpgradeRunner.mjs"), "--activate", operationId,
    Buffer.from(JSON.stringify(input)).toString("base64url")];
  const system = current.manager === "systemd";
  const child = system
    ? spawn("systemd-run", ["--user", "--collect", "--quiet", "--service-type=exec",
      "--unit=corptie-upgrade-" + operationId, "/usr/bin/flock", ...args], { stdio: "ignore" })
    : spawn("/usr/bin/flock", args, { detached: true, cwd: homedir(), stdio: "ignore" });
  let ended = false, rejected = false;
  child.on("error", () => { ended = true; });
  child.on("exit", code => {
    ended = !system || code !== 0;
    rejected = !system && code === 75;
  });
  child.unref();
  const startTime = Date.now();
  let last;
  while (Date.now() - startTime < 540000) {
    const state = JSON.parse(await optional(receipt) ?? "null");
    if (state?.operationId === operationId) {
      const result = { state: state.state, reason: state.reason, serverId: state.serverId };
      if (state.finished) return result;
      if (last !== state.state) { report(result); last = state.state; }
    }
    if (rejected) {
      await rm(dirname(stagePath), { recursive: true, force: true });
      return { state: "busy" };
    }
    if (ended || (!last && Date.now() - startTime > 30000)) break;
    await delay(500);
  }
  return { state: "reconciling" };
}

export function assertUpgradeTarget(info, current, operationId, expectedServerId) {
  if (info.release !== current.release || info.lastOperation === operationId ||
      info.current?.buildId !== current.current.buildId || info.current?.version !== current.current.version ||
      info.ownershipId !== current.ownershipId || info.serverId !== current.serverId ||
      info.manager !== current.manager || info.pid !== current.pid ||
      (expectedServerId && info.serverId && expectedServerId !== info.serverId)) fail("inspection_changed");
}

export async function waitForUpgradeTarget(input, info, owner = admin) {
  if (input.workloadPolicy !== "interruptPendingApprovals" || info.state !== "busy" ||
      !input.current.canInterruptApprovals || !info.canInterruptApprovals ||
      !info.blockers?.some(b => b.kind === "active_session_turns")) return info;
  assertUpgradeTarget(info, input.current, input.operationId, input.expectedServerId);
  const result = await owner("interruptApprovals", info.current.buildId, info.serverId, input.operationId, info.pid);
  // Cancellation is not proof of idleness. Let the normal terminal events
  // settle both the turn and its queue entry before checking again.
  return result.interrupted > 0 ? { ...info, interrupted: result.interrupted } : info;
}

export async function remoteBackendTask(input, report) {
  if (input.action === "inspect") return inspect();
  if (!uuid.test(input.operationId)) fail("invalid_request");
  if (["wait", "activate"].includes(input.action) && !validWorkloadPolicy(input.workloadPolicy)) fail("invalid_request");
  if (input.action === "wait") return waitForUpgradeTarget(input, await inspect(input.workloadPolicy !== "interruptAll"));
  const boot = input.action === "start";
  const metadata = boot ? null : verifyManifest(input.manifest, input.key, input.target, process.arch);
  if (boot) await privatePath(root, true);
  else if (!input.current.current.buildId && !metadata.supersedes.includes(input.current.release)) fail("release_conflict");
  await mkdir(work, { mode: 0o700, recursive: true });
  if ((await privatePath(work, true)).mode & 0o077) fail("unsafe_installation");
  if (boot) {
    return withStageLock(async () => {
      const info = await inspect();
      if (info.state !== "inspected") fail(info.state);
      if (info.pid !== null || !info.current.buildId || !info.serverId) fail("inspection_changed");
      assertUpgradeTarget(info, input.current, input.operationId, input.expectedServerId);
      try { await start(info.manager); }
      catch (error) { fail(error.upgradeCode ?? (error.killed ? "startup_timeout" : "startup_failed")); }
      const serverId = await waitReady({ ...info.current, release: info.release }, info.serverId);
      return { state: "running", serverId };
    });
  }
  if (["plan", "stage", "discard"].includes(input.action)) {
    return withStageLock(async () => {
      const previous = JSON.parse(await optional(receipt) ?? "null");
      if (previous && (!previous.finished || previous.operationId === input.operationId)) fail("busy");
      if (previous?.state === "recovery_required") fail("recovery_required");
      if (input.action === "discard") {
        await rm(join(work, "stage-" + input.operationId), { recursive: true, force: true });
        return { state: "cancelled" };
      }
      if (input.action === "plan") {
        // Clean only stale partial uploads. A verified stage may be waiting for idle.
        for (const name of await readdir(work)) {
          if (!name.startsWith("stage-") || !uuid.test(name.slice(6)) || name === "stage-" + input.operationId) continue;
          const path = join(work, name);
          const info = await lstat(path);
          if (info.isDirectory() && Date.now() - info.mtimeMs > 7 * 86400000 && !await optional(join(path, "ready"))) {
            await rm(path, { recursive: true, force: true });
          }
        }
      }
      return stage(input, metadata, report);
    });
  }
  if (input.action === "activate") {
    if (await optional(join(work, "stage-" + input.operationId, "ready")) !== input.manifest.payload) fail("invalid_archive");
    return supervise(input, report);
  }
  fail("invalid_request");
}

if (process.argv[2] === "--activate" && process.argv[1]?.endsWith("/backendUpgradeRunner.mjs")) {
  const input = JSON.parse(Buffer.from(process.argv[4], "base64url"));
  if (uuid.test(input.operationId) && process.argv[3] === input.operationId && validWorkloadPolicy(input.workloadPolicy) &&
      safeName.test(input.target.buildId) &&
      process.argv[1] === join(work, "stage-" + input.operationId, "next/apps/backend/src/runtime/backendUpgradeRunner.mjs")) {
    try {
      await activate(input);
    } catch (error) {
      // The lock is still held. Record a preflight rejection without
      // superseding a different operation that might require recovery.
      const previous = JSON.parse(await optional(receipt) ?? "null");
      if (previous?.operationId !== input.operationId &&
          (!previous || (previous.finished && previous.state !== "recovery_required"))) {
        await atomic(receipt, JSON.stringify({ operationId: input.operationId, finished: true,
          state: error.upgradeCode ?? "failed" }), 0o600);
      }
      await rm(join(work, "stage-" + input.operationId), { recursive: true, force: true });
    }
  } else fail("invalid_request");
}

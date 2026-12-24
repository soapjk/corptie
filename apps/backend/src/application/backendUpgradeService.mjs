import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import timers from "node:timers/promises";
import { compareBackendRelease, currentBuild, isRelease, releaseSource } from "./backendBuildInfo.mjs";
import { archiveName, assertUpgradeReady, assertUpgradeTarget, canInterruptWork, validWorkloadPolicy,
  verifyManifest } from "../runtime/backendUpgradeRunner.mjs";

const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const phases = new Set(["draining", "backing_up", "switching", "migrating", "starting"]);
const failures = new Set(["requires_adoption", "unsupported_platform", "unsafe_installation", "launcher_unsupported",
  "not_installed", "service_mismatch", "supervisor_unsupported", "gateway_unavailable", "busy", "in_progress",
  "invalid_signature", "invalid_archive", "release_conflict", "insufficient_space", "inspection_changed",
  "release_exists", "schema_conflict", "backup_failed", "stop_timeout", "startup_timeout", "installation_failed",
  "recovery_required", "ssh_unavailable", "release_unavailable", "cancelled", "failed"]);
const failure = code => failures.has(code) ? code : "failed";
const fail = code => { throw Object.assign(new Error(code), { upgradeCode: code }); };
const match = (a, b) => a.connectionId === b.connectionId && a.expectedHostIdentity === b.expectedHostIdentity;
const detailReasons = new Set(["running", "blocked", "queued", "receipt_pending", "dispatching", "collaboration",
  "claimed", "retry_wait", "cancellation_requested", "replanning", "prepared", "file_committed"]);
function blockerSummary(input) {
  // The remote owner supplies labels, not arbitrary progress text. Keep the
  // entire packet within the desktop stream limit even for long Unicode names.
  const label = (value, limit) => typeof value === "string"
    ? [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()].slice(0, limit).join("") : "";
  let remaining = 6;
  return input.slice(0, 12)
    .filter(b => typeof b?.kind === "string" && /^[a-z_]{1,48}$/.test(b.kind) && Number.isSafeInteger(b.count) && b.count > 0)
    .map(({ kind, count, details }) => {
      const result = { kind, count };
      if (remaining && Array.isArray(details)) {
        result.details = details.slice(0, Math.min(remaining, count)).filter(d => detailReasons.has(d?.reason))
          .map(d => ({ project: label(d.project, 48), session: label(d.session, 64), reason: d.reason,
            ...(Number.isSafeInteger(d.elapsedSeconds) && d.elapsedSeconds >= 0 && { elapsedSeconds: d.elapsedSeconds }) }));
        remaining -= result.details.length;
      }
      return result;
    });
}
const version = value => isRelease(value) ? { version: value.version, buildId: value.buildId,
  commit: value.commit, schemaVersion: value.schemaVersion }
  : /^\d{1,9}\.\d{1,9}\.\d{1,9}$/u.test(value?.version) ? { version: value.version } : null;

let bootstrap;
async function program() {
  // No user command, URL, launcher path or SSH flag is accepted from the client.
  bootstrap ??= readFile(new URL("../runtime/backendUpgradeRunner.mjs", import.meta.url), "utf8");
  return await bootstrap + '\nconst report = value => process.stdout.write(JSON.stringify(value) + "\\n");\n' +
    'try { report(await remoteBackendTask(JSON.parse(Buffer.from(process.argv[1], "base64url")), report)); }' +
    'catch (error) { report({ state: error.upgradeCode || "failed" }); }';
}

// GitHub issues a temporary download URL for each asset. Never persist or
// expose that URL in the inspection, or follow a second redirect.
async function fetchAsset(fetcher, url, options) {
  const github = /^https:\/\/github\.com\/soapjk\/corptie\/releases\/download\/v\d+\.\d+\.\d+\/[^/?#]+$/u.test(url);
  const response = await fetcher(url, { ...options, redirect: github ? "manual" : "error" });
  if (!github || response.status !== 302) return response;
  await response.body?.cancel();
  const location = response.headers.get("location");
  const target = new URL(location);
  if (target.origin !== "https://release-assets.githubusercontent.com" || target.username || target.password || target.hash ||
      !target.pathname.startsWith("/github-production-release-asset/")) fail("release_unavailable");
  return fetcher(target.href, { ...options, redirect: "error" });
}

async function signedRelease(fetcher, source, build, arch) {
  if (!source || !isRelease(build)) fail("release_unavailable");
  const name = archiveName(build.buildId, arch);
  if (source.directory) {
    const file = join(source.directory, name);
    try {
      const manifest = file + ".json";
      const info = await lstat(manifest);
      if (!info.isFile() || info.size > 24576) fail("invalid_signature");
      const { payload, signature } = JSON.parse(await readFile(manifest, "utf8"));
      const envelope = { payload, signature };
      const metadata = verifyManifest(envelope, source.publicKey, build, arch);
      const archive = await lstat(file);
      if (!archive.isFile() || archive.size !== metadata.size) fail("invalid_archive");
      return { file, envelope, metadata };
    } catch (error) { fail(error.upgradeCode ?? "release_unavailable"); }
  }
  const base = new URL(source.baseURL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) fail("release_unavailable");
  const url = base.href.replace(/\/$/u, "") + "/" + name;
  let envelope;
  try {
    const response = await fetchAsset(fetcher, url + ".json", { signal: AbortSignal.timeout(12000) });
    if (response.status !== 200) fail("release_unavailable");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 24576) fail("invalid_signature");
      chunks.push(chunk);
    }
    const { payload, signature } = JSON.parse(Buffer.concat(chunks));
    envelope = { payload, signature };
  } catch (error) { fail(error.upgradeCode ?? "release_unavailable"); }
  return { url, envelope, metadata: verifyManifest(envelope, source.publicKey, build, arch) };
}

async function* transfer(body, metadata, report) {
  let bytes = 0, last = 0;
  const hash = createHash("sha256");
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > metadata.size) fail("invalid_archive");
    hash.update(chunk);
    yield chunk;
    if (Date.now() - last >= 250) {
      report({ state: "transferring", progress: Math.floor(bytes * 100 / metadata.size) });
      last = Date.now();
    }
  }
  if (bytes !== metadata.size || hash.digest("hex") !== metadata.sha256) fail("invalid_archive");
  report({ state: "verifying" });
}

export class BackendUpgradeService {
  #inspections = new Map();
  #jobs = new Map();

  constructor(transport, { build = currentBuild, source = releaseSource, fetcher = fetch } = {}) {
    this.transport = transport;
    this.build = build;
    this.source = source;
    this.fetcher = fetcher;
  }

  async #remote(host, input, { signal, stream, report } = {}) {
    const activate = input.action === "activate";
    const args = ["node", "--input-type=module", "-e", await program(),
      Buffer.from(JSON.stringify(input)).toString("base64url")];
    let pending = "";
    const options = { connectionRef: host.connectionId, expectedHostIdentity: host.expectedHostIdentity,
      cwd: "/", argv: args, fresh: true, timeoutMs: activate || stream ? 600000 : 30000, signal,
      onOutput: activate ? ({ data }) => {
        pending += data.toString();
        const lines = pending.split("\n");
        pending = lines.pop();
        if (pending.length > 8192) throw new Error("Response limit");
        for (const line of lines) {
          const { state } = JSON.parse(line);
          if (phases.has(state)) report({ state });
        }
      } : undefined };
    try {
      const result = stream ? await this.transport.executeTransfer({ ...options, inputStream: stream })
        : await this.transport.execute(options);
      if (result.state !== "completed" || result.exitCode !== 0 || result.stdout.length > 65536) {
        if (activate && result.state !== "not_started") return { state: "reconciling" };
        fail("ssh_unavailable");
      }
      const reply = JSON.parse(result.stdout.trim().split("\n").at(-1));
      if (typeof reply?.state !== "string") fail("ssh_unavailable");
      return reply;
    } catch (error) {
      if (error.code === "SSH_HOST_IDENTITY_CHANGED") fail("service_mismatch");
      if (error.code === "SSH_PLATFORM_UNSUPPORTED") fail("unsupported_platform");
      if (error.code === "SSH_WORKSPACE_BUSY") fail("busy");
      if (error.code === "SSH_CONNECTION_UNAVAILABLE") fail("ssh_unavailable");
      if (activate && !error.upgradeCode) return { state: "reconciling" };
      fail(error.upgradeCode ?? "ssh_unavailable");
    }
  }

  async inspect(host, expectedServerId) {
    const key = host.expectedHostIdentity;
    this.#inspections.delete(key);
    const job = this.#jobs.get(key);
    if (job && !job.finished) return { state: "in_progress" };
    const view = { target: version(this.build) };
    try {
      const info = await this.#remote(host, { action: "inspect" });
      view.current = version(info.current);
      if (info.state === "requires_adoption") {
        // Never ask the user to stop a legacy instance before the matching
        // signed installer is actually available for this architecture.
        const release = await signedRelease(this.fetcher, this.source, this.build, info.arch);
        if (!release.metadata.supersedes.includes(info.release)) fail("release_conflict");
        return { ...view, state: "requires_adoption" };
      }
      if (info.state !== "inspected") return { ...view, state: failure(info.state) };
      if ((info.serverId && !id.test(info.serverId)) ||
          (info.serverId && expectedServerId && info.serverId !== expectedServerId)) fail("service_mismatch");
      if (info.lastOperation && id.test(info.lastOperation)) {
        view.lastOperation = info.lastOperation;
        view.lastState = ["completed", "rolled_back"].includes(info.lastState) ? info.lastState : failure(info.lastState);
      }
      if (!isRelease(this.build)) fail("release_unavailable");
      const first = compareBackendRelease(info.current, this.build);
      const adoption = first === "requires_adoption";
      if (adoption && (info.pid || info.current?.buildId)) fail("release_conflict");
      if (!adoption && info.pid && !id.test(info.serverId)) fail("service_mismatch");
      if (!adoption && !info.pid) return { ...view, state: "service_offline" };
      if (!adoption && !["available", "release_conflict"].includes(first)) {
        return { ...view, state: first, serverId: info.serverId };
      }
      const release = await signedRelease(this.fetcher, this.source, this.build, info.arch);
      if (adoption) {
        if (!release.metadata.supersedes.includes(info.release)) fail("release_conflict");
      } else {
        const state = compareBackendRelease(info.current, this.build, release.metadata.supersedes);
        if (state !== "available") return { ...view, state };
      }
      const inspectionId = randomUUID();
      const plan = { host, inspectionId, info, release, expectedServerId, expires: Date.now() + 300000 };
      this.#inspections.set(key, plan);
      setTimeout(() => {
        if (this.#inspections.get(key) === plan) this.#inspections.delete(key);
      }, 300000).unref();
      return { ...view, state: "available", inspectionId, adoption, canInterruptApprovals: info.canInterruptApprovals === true };
    } catch (error) { return { ...view, state: failure(error.upgradeCode) }; }
  }

  cancel(host, operationId) {
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job || job.operationId !== operationId || !match(job.host, host) || !job.cancellable) {
      return { state: "cancel_unavailable" };
    }
    job.abort.abort();
    return { state: "cancelling" };
  }

  force(host, expectedServerId, inspectionId, operationId) {
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job?.wake || job.operationId !== operationId || job.inspectionId !== inspectionId ||
        !match(job.host, host) || job.expectedServerId !== expectedServerId || !job.cancellable ||
        job.abort.signal.aborted || job.wake.signal.aborted) return { state: "force_unavailable" };
    job.workloadPolicy = "interruptAll";
    job.wake.abort();
    return { state: "force_accepted" };
  }

  async run(host, expectedServerId, inspectionId, operationId, workloadPolicy, report) {
    const key = host.expectedHostIdentity;
    const active = this.#jobs.get(key);
    if (!validWorkloadPolicy(workloadPolicy)) return { state: "inspection_changed" };
    if (active?.operationId === operationId && match(active.host, host)) {
      if (active.inspectionId !== inspectionId || active.requestedPolicy !== workloadPolicy ||
          active.expectedServerId !== expectedServerId) return { state: "inspection_changed" };
      return active.result;
    }
    if (active && !active.finished) return { state: "in_progress" };
    const plan = this.#inspections.get(key);
    if (!id.test(operationId) || !plan || plan.inspectionId !== inspectionId || !match(plan.host, host)
        || plan.info.lastOperation === operationId
        || plan.expectedServerId !== expectedServerId || plan.expires <= Date.now()
        || (!plan.info.pid && workloadPolicy === "interruptAll")) return { state: "inspection_changed" };
    this.#inspections.delete(key);
    const job = { host, inspectionId, operationId, expectedServerId, requestedPolicy: workloadPolicy,
      workloadPolicy, cancellable: true, abort: new AbortController() };
    this.#jobs.set(key, job);
    job.result = this.#install(job, plan, report).finally(() => {
      job.finished = true;
      job.cancellable = false;
      setTimeout(() => { if (this.#jobs.get(key) === job) this.#jobs.delete(key); }, 600000).unref();
    });
    return job.result;
  }

  // Wait only for workload blockers reported by the inspected owner. Other
  // busy states (startup, maintenance, a competing upgrade) are not an offer.
  async #waitForIdle({ host, info, expectedServerId }, job, report) {
    const { signal } = job.abort;
    const { operationId } = job;
    // Keep the last offered action valid while the next inspection is in
    // flight. The response still has to pass the same target and safety checks.
    try {
      for (;;) {
        signal.throwIfAborted();
        const checked = await this.#remote(host, { action: "wait", current: info, expectedServerId, operationId,
          workloadPolicy: job.workloadPolicy }, { signal });
        signal.throwIfAborted();
        const busy = checked.state === "busy" && Array.isArray(checked.blockers) && checked.blockers.length > 0;
        if (!busy && checked.state !== "inspected") fail(checked.state);
        assertUpgradeTarget(checked, info, operationId, expectedServerId);
        if (!busy || job.workloadPolicy === "interruptAll") {
          assertUpgradeReady(checked, "inspected", job.workloadPolicy);
          return;
        }
        const blockers = blockerSummary(checked.blockers);
        if (!blockers.length) fail("busy");
        const canForce = canInterruptWork(checked.blockers);
        job.wake = canForce ? (job.wake ?? new AbortController()) : null;
        try {
          report({ state: "waiting_for_idle", blockers, canForce });
          const waiting = job.wake ? AbortSignal.any([signal, job.wake.signal]) : signal;
          await timers.setTimeout(checked.interrupted > 0 ? 1000 : 30000, undefined, { signal: waiting });
        } catch (error) {
          if (!job.wake?.signal.aborted || signal.aborted) throw error;
        }
        if (job.workloadPolicy === "interruptAll") return;
      }
    } finally {
      job.wake = null;
    }
  }

  async #install(job, plan, report) {
    const { info, release, host, expectedServerId } = plan;
    const input = { operationId: job.operationId, manifest: release.envelope, key: this.source.publicKey,
      current: info, target: this.build, expectedServerId };
    const { signal } = job.abort;
    let supplied = false, transferError, response;
    try {
      if (info.pid) await this.#waitForIdle(plan, job, report);
      signal.throwIfAborted();
      report({ state: "transferring", progress: 0 });
      if (!release.file) {
        response = await fetchAsset(this.fetcher, release.url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
          headers: { "accept-encoding": "identity" }
        }).catch(() => fail("release_unavailable"));
        if (response.status !== 200 || !response.body) fail("release_unavailable");
        const length = response.headers.get("content-length");
        if (length !== null && Number(length) !== release.metadata.size) fail("invalid_archive");
      }
      const stream = (async function* () {
        const body = release.file
          ? createReadStream(release.file, { signal, flags: constants.O_RDONLY | constants.O_NOFOLLOW })
          : response.body;
        try { yield* transfer(body, release.metadata, report); supplied = true; }
        catch (error) { transferError = error.upgradeCode ?? "release_unavailable"; throw error; }
      })();
      const staged = await this.#remote(host, { ...input, action: "stage" }, { signal, stream });
      if (staged.state !== "staged") fail(staged.state);
      if (!supplied) fail("invalid_archive");
      // A long upload can overlap new work. Keep the verified staging directory
      // and wait here, before handing off to the non-cancellable supervisor.
      if (info.pid) await this.#waitForIdle(plan, job, report);
      signal.throwIfAborted();
      // After this point closing a view or losing a transport must never
      // interrupt the supervisor or cause automatic resubmission.
      job.cancellable = false;
      report({ state: "activating" });
      const result = await this.#remote(host, { ...input, action: "activate", workloadPolicy: job.workloadPolicy }, { report });
      if (result.state === "completed") {
        if (!id.test(result.serverId) || (expectedServerId && expectedServerId !== result.serverId) ||
            (info.serverId && result.serverId !== info.serverId)) return { state: "recovery_required" };
        return { state: "completed", serverId: result.serverId, current: version(this.build) };
      }
      const state = ["rolled_back", "reconciling"].includes(result.state) ? result.state : failure(result.state);
      return { state, reason: result.reason ? failure(result.reason) : undefined };
    } catch (error) {
      if (job.cancellable && supplied) {
        await this.#remote(host, { ...input, action: "discard" }).catch(() => {});
      }
      return { state: signal.aborted ? "cancelled" : failure(transferError ?? error.upgradeCode) };
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }
}

export async function handleBackendUpgrade(path, input, response, relay, localServerId, reply) {
  const check = path === "/internal/client-devices/backend-check";
  const start = path === "/internal/client-devices/backend-upgrade";
  const cancel = path === "/internal/client-devices/backend-upgrade-cancel";
  const force = path === "/internal/client-devices/backend-upgrade-force";
  const { connectionId, expectedHostIdentity, inspectionId, operationId, workloadPolicy } = input ?? {};
  const fields = ["connectionId", "expectedHostIdentity", ...(check ? [] : ["operationId"]),
    ...(start || force ? ["inspectionId", "workloadPolicy"] : [])];
  if (!(check || start || cancel || force) || !input || Object.keys(input).length !== fields.length ||
      !fields.every(k => typeof input[k] === "string") ||
      !connectionId.startsWith("ssh-connection:") || !id.test(connectionId.slice("ssh-connection:".length)) ||
      !/^ssh-host:[a-f0-9]{64}$/u.test(expectedHostIdentity) ||
      (!check && !id.test(operationId)) || ((start || force) && (!id.test(inspectionId) || !validWorkloadPolicy(workloadPolicy)))
      || (force && workloadPolicy !== "interruptAll")) {
    return reply(response, 400, { code: "INVALID_BACKEND_UPGRADE" });
  }
  const host = { connectionId, expectedHostIdentity };
  const service = relay.ssh().upgrades;
  if (cancel) return reply(response, 200, service.cancel(host, operationId));
  // An expired desktop grant is not permission to silently change hosts.
  // Use its pinned identity without renewing or exercising the grant.
  const binding = relay.authority.state.hostShares?.find(h => h.deviceId === localServerId && h.connectionId === connectionId);
  if (binding && binding.hostIdentity !== expectedHostIdentity) return reply(response, 409, { code: "SSH_HOST_IDENTITY_CHANGED" });
  const serverId = binding?.hostId ?? null;
  if (check) return reply(response, 200, await service.inspect(host, serverId));
  if (force) return reply(response, 200, service.force(host, serverId, inspectionId, operationId));
  response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store",
    "x-content-type-options": "nosniff" });
  const write = text => { if (!response.destroyed && !response.writableEnded) response.write(text + "\n"); };
  let waiting = false;
  const notify = packet => {
    waiting = packet.state === "waiting_for_idle";
    if (waiting && response.destroyed) service.cancel(host, operationId);
    else write(JSON.stringify({ ...packet, operationId }));
  };
  const keepAlive = setInterval(() => write(""), 15000);
  response.once("close", () => {
    clearInterval(keepAlive);
    if (waiting) service.cancel(host, operationId);
  });
  try { notify(await service.run(host, serverId, inspectionId, operationId, workloadPolicy, notify)); }
  catch { notify({ state: "reconciling" }); }
  finally {
    clearInterval(keepAlive);
    if (!response.destroyed) response.end();
  }
}

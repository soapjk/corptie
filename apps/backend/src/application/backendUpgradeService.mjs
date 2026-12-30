import { readPrivateFile, protectDirectory } from "../runtime/system/files.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import timers from "node:timers/promises";
import { compareBackendRelease, currentBuild, isRelease, releaseSource } from "./backendBuildInfo.mjs";
import { archiveName, componentName, assertUpgradeReady, assertUpgradeTarget, canInterruptWork, validWorkloadPolicy,
  verifyManifest } from "../runtime/backendUpgradeRunner.mjs";

const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const phases = new Set(["draining", "backing_up", "switching", "migrating", "starting"]);
const failures = new Set(["requires_adoption", "unsupported_platform", "unsafe_installation", "launcher_unsupported",
  "not_installed", "service_mismatch", "service_unresponsive", "supervisor_unsupported", "gateway_unavailable",
  "busy", "offline_work_pending", "in_progress",
  "invalid_signature", "invalid_archive", "release_conflict", "insufficient_space", "inspection_changed",
  "release_exists", "schema_conflict", "backup_failed", "stop_timeout", "startup_timeout", "startup_failed", "installation_failed",
  "recovery_required", "ssh_unavailable", "ssh_authentication_failed", "transfer_interrupted", "transfer_stalled", "transfer_locked", "release_unavailable", "cancelled", "failed"]);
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
  if (!URL.canParse(location)) fail("release_unavailable");
  const target = new URL(location);
  if (target.origin !== "https://release-assets.githubusercontent.com" || target.username || target.password || target.hash ||
      !target.pathname.startsWith("/github-production-release-asset/")) fail("release_unavailable");
  return fetcher(target.href, { ...options, redirect: "error" });
}

async function signedRelease(fetcher, source, build, arch, saved) {
  if (!source || !isRelease(build)) fail("release_unavailable");
  const name = archiveName(build.buildId, arch);
  if (source.directory) {
    const file = join(source.directory, name);
    try {
      if (saved) return { file, envelope: saved, metadata: verifyManifest(saved, source.publicKey, build, arch) };
      const manifest = file + ".json";
      const info = await lstat(manifest);
      if (!info.isFile() || info.size > 24576) fail("invalid_signature");
      const { payload, signature } = JSON.parse(await readFile(manifest, "utf8"));
      const envelope = { payload, signature };
      const metadata = verifyManifest(envelope, source.publicKey, build, arch);
      for (const part of metadata.components) {
        const archive = await lstat(componentName(file, part.kind));
        if (!archive.isFile() || archive.size !== part.size) fail("invalid_archive");
      }
      return { file, envelope, metadata };
    } catch (error) { fail(error.upgradeCode ?? "release_unavailable"); }
  }
  const base = new URL(source.baseURL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) fail("release_unavailable");
  const url = base.href.replace(/\/$/u, "") + "/" + name;
  if (saved) return { url, envelope: saved, metadata: verifyManifest(saved, source.publicKey, build, arch) };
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

// An attempt has a single ordered SSH stream. Never fetch a component the
// remote already has. Range requests go to a freshly resolved signed asset.
async function* transfer(fetcher, release, offsets, signal) {
  for (const [index, part] of release.metadata.components.entries()) {
    const start = offsets[index];
    if (start === part.size) continue;
    let body;
    try {
      if (release.file) {
        body = createReadStream(componentName(release.file, part.kind),
          { start, signal, flags: constants.O_RDONLY | constants.O_NOFOLLOW });
      } else {
        const headers = { "accept-encoding": "identity" };
        if (start) headers.range = "bytes=" + start + "-";
        const response = await fetchAsset(fetcher, componentName(release.url, part.kind), { headers, signal });
        body = response.body;
        if ([408, 502, 503, 504].includes(response.status)) fail("transfer_interrupted");
        if (!body || response.status !== (start ? 206 : 200)) fail("release_unavailable");
        if (start && response.headers.get("content-range") !==
            "bytes " + start + "-" + (part.size - 1) + "/" + part.size) fail("invalid_archive");
        const length = response.headers.get("content-length");
        if (length !== null && Number(length) !== part.size - start) fail("invalid_archive");
      }
      // A resumed component is authenticated as a whole on the receiving host.
      const hash = start ? null : createHash("sha256");
      let bytes = start;
      for await (const chunk of body) {
        bytes += chunk.byteLength;
        if (bytes > part.size) fail("invalid_archive");
        hash?.update(chunk);
        yield chunk;
      }
      if (bytes < part.size && !release.file) fail("transfer_interrupted");
      if (bytes !== part.size || (hash && hash.digest("hex") !== part.sha256)) fail("invalid_archive");
    } catch (error) {
      fail(error.upgradeCode ?? (release.file ? "release_unavailable" : "transfer_interrupted"));
    } finally {
      if (body?.cancel && !body.locked) await body.cancel().catch(() => {});
    }
  }
}

export class BackendUpgradeService {
  #inspections = new Map();
  #jobs = new Map();

  constructor(transport, { build = currentBuild, source = releaseSource, fetcher = fetch, directory, binding } = {}) {
    this.transport = transport;
    this.build = build;
    this.source = source;
    this.fetcher = fetcher;
    this.directory = directory;
    this.binding = binding;
    this.ready = directory ? this.#restore() : Promise.resolve();
  }

  // Only authorization changes and the activation boundary need durable state.
  // The remote files are the sole byte checkpoint. Never save SSH credentials,
  // paths supplied by clients, temporary download URLs or queue details.
  #save(job, phase, result) {
    if (!this.directory) return;
    const { host, inspectionId, operationId, expectedServerId, requestedPolicy, workloadPolicy, info, envelope } = job;
    const file = join(this.directory, host.expectedHostIdentity.slice(9) + ".json");
    const temporary = file + "." + randomUUID();
    mkdirSync(this.directory, { mode: 0o700, recursive: true });
    const guard = protectDirectory(this.directory);
    try {
      writeFileSync(temporary, JSON.stringify({ host, inspectionId, operationId, expectedServerId,
        requestedPolicy, workloadPolicy, phase, result, ...(result ? {} : { info, envelope }) }),
        { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, file);
    } finally { guard?.close(); }
  }

  async #restore() {
    const names = await readdir(this.directory).catch(error => {
      if (error.code !== "ENOENT") this.storageUnavailable = true;
      return [];
    });
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/u.test(name)) continue;
      try {
        const path = join(this.directory, name);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size > 65536 ||
          (process.platform!=="win32" && (stat.uid !== process.getuid() || stat.mode & 0o077))) continue;
        const data = JSON.parse(process.platform==="win32" ? (await readPrivateFile(path,65536)).toString("utf8") :
          await readFile(path, "utf8"));
        const key = data.host.expectedHostIdentity;
        if (key !== "ssh-host:" + name.slice(0, -5) || !id.test(data.operationId) || !id.test(data.inspectionId) ||
            !validWorkloadPolicy(data.requestedPolicy) || !validWorkloadPolicy(data.workloadPolicy) ||
            !["upload", "activating", "finished"].includes(data.phase)) continue;
        if (data.phase === "finished") {
          this.#jobs.set(key, { ...data, finished: true, result: Promise.resolve(data.result) });
          continue;
        }
        if (!data.info || !data.envelope?.payload || !data.envelope.signature ||
            !data.host.connectionId?.startsWith("ssh-connection:") || !id.test(data.host.connectionId.slice("ssh-connection:".length))) continue;
        this.#launch(data);
      } catch { /* An unreadable record cannot authorize a remote operation. */ }
    }
  }

  #checkBinding(job) {
    if (!this.binding) return;
    const current = this.binding(job.host.connectionId);
    if ((current?.hostId ?? null) !== job.expectedServerId ||
        current && current.hostIdentity !== job.host.expectedHostIdentity) fail("service_mismatch");
  }

  async #remote(host, input, { signal, stream, report } = {}) {
    const activate = input.action === "activate";
    const starting = input.action === "start";
    const args = ["node", "--input-type=module", "-e", await program(),
      Buffer.from(JSON.stringify(input)).toString("base64url")];
    let pending = "", reply;
    const options = { connectionRef: host.connectionId, expectedHostIdentity: host.expectedHostIdentity,
      cwd: "/", argv: args, fresh: true, timeoutMs: activate ? 600000 : starting ? 150000 : stream ? 60000 : 30000, signal,
      onOutput: activate || stream ? ({ data }) => {
        pending += data.toString();
        const lines = pending.split("\n");
        pending = lines.pop();
        if (pending.length > 8192) fail("ssh_unavailable");
        let idle;
        for (const line of lines) {
          const packet = JSON.parse(line);
          if (activate && phases.has(packet.state)) report({ state: packet.state });
          else if (stream && ["transferring", "verifying"].includes(packet.state)) {
            idle = report(packet) ?? idle;
          } else reply = packet;
        }
        return idle;
      } : undefined };
    try {
      const result = stream ? await this.transport.executeTransfer({ ...options, inputStream: stream })
        : await this.transport.execute(options);
      if (result.state !== "completed" || result.exitCode !== 0) {
        if (result.state === "not_started" && result.reason === "host_unreachable") {
          fail(activate ? "activation_not_started" : starting ? "ssh_unavailable" : "transfer_interrupted");
        }
        if (result.diagnostic === "SSH_AUTHENTICATION_FAILED") fail("ssh_authentication_failed");
        if (result.diagnostic === "SSH_HOST_VERIFICATION_FAILED") fail("service_mismatch");
        if (activate && result.state !== "not_started") return { state: "reconciling" };
        if (starting) fail(result.state === "not_started" ? "ssh_unavailable" : "startup_timeout");
        if (result.reason === "timeout" && stream) fail("transfer_stalled");
        if (["timeout", "connection_lost", "transfer_interrupted", "input_closed"].includes(result.reason) ||
            result.state === "transfer_interrupted" && !result.reason) fail("transfer_interrupted");
        fail("ssh_unavailable");
      }
      if (!reply) {
        if (result.stdout.length > 65536) fail("ssh_unavailable");
        reply = JSON.parse(result.stdout.trim().split("\n").at(-1));
      }
      if (typeof reply?.state !== "string") fail("ssh_unavailable");
      return reply;
    } catch (error) {
      if (error.code === "SSH_HOST_IDENTITY_CHANGED") fail("service_mismatch");
      if (error.code === "SSH_PLATFORM_UNSUPPORTED") fail("unsupported_platform");
      if (error.code === "SSH_WORKSPACE_BUSY") fail(activate ? "activation_not_started" : "transfer_locked");
      if (error.code === "SSH_CONNECTION_UNAVAILABLE") fail("ssh_unavailable");
      if (activate && !error.upgradeCode) return { state: "reconciling" };
      fail(error.upgradeCode ?? "ssh_unavailable");
    }
  }

  async inspect(host, expectedServerId, statusOnly = false) {
    await this.ready;
    if (this.storageUnavailable) return { state: "failed" };
    const key = host.expectedHostIdentity;
    this.#inspections.delete(key);
    const job = this.#jobs.get(key);
    if (job && !job.finished) return { state: "in_progress" };
    const view = { target: version(this.build) };
    try {
      const info = await this.#remote(host, { action: "inspect" });
      view.current = version(info.current);
      if (info.state === "requires_adoption" && !statusOnly) {
        // Never ask the user to stop a legacy instance before the matching
        // signed installer is actually available for this architecture.
        const release = await signedRelease(this.fetcher, this.source, this.build, info.arch);
        if (!release.metadata.supersedes.includes(info.release)) fail("release_conflict");
        return { ...view, state: "requires_adoption" };
      }
      if (info.state !== "inspected") return { ...view, state: failure(info.state) };
      const offline = info.pid === null;
      const installed = isRelease(info.current);
      if ((!offline && (!Number.isSafeInteger(info.pid) || info.pid < 2)) ||
          ((installed || info.serverId) && !id.test(info.serverId)) ||
          (info.serverId && expectedServerId && info.serverId !== expectedServerId)) fail("service_mismatch");
      const plan = { host, expectedServerId, info };
      // A stopped installation can be started even without a local update source.
      view.offline = offline;
      if (installed && offline) view.inspectionId = this.#remember(plan);
      if (statusOnly) {
        if (offline && !view.inspectionId) return { ...view, state: "launcher_unsupported" };
        return { ...view, state: offline ? "service_offline" : "running" };
      }
      if (info.lastOperation && id.test(info.lastOperation)) {
        view.lastOperation = info.lastOperation;
        view.lastState = ["completed", "rolled_back"].includes(info.lastState) ? info.lastState : failure(info.lastState);
      }
      if (!isRelease(this.build)) fail("release_unavailable");
      const first = compareBackendRelease(info.current, this.build);
      const adoption = first === "requires_adoption";
      if (adoption && (info.pid || info.current?.buildId)) fail("release_conflict");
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
      plan.release = release;
      const inspectionId = view.inspectionId ?? this.#remember(plan);
      return { ...view, state: "available", inspectionId, adoption, canInterruptApprovals: info.canInterruptApprovals === true };
    } catch (error) { return { ...view, state: failure(error.upgradeCode) }; }
  }

  #remember(plan) {
    const key = plan.host.expectedHostIdentity;
    plan.inspectionId = randomUUID();
    plan.expires = Date.now() + 300000;
    this.#inspections.set(key, plan);
    setTimeout(() => {
      if (this.#inspections.get(key) === plan) this.#inspections.delete(key);
    }, 300000).unref();
    return plan.inspectionId;
  }

  async start(host, expectedServerId, inspectionId) {
    await this.ready;
    const key = host.expectedHostIdentity;
    const job = this.#jobs.get(key);
    if (job && !job.finished) return { state: "in_progress" };
    const plan = this.#inspections.get(key);
    if (!plan || plan.inspectionId !== inspectionId || !match(plan.host, host) || plan.expires <= Date.now() ||
        plan.expectedServerId !== expectedServerId || plan.info.pid !== null || !isRelease(plan.info.current)) {
      return { state: "inspection_changed" };
    }
    this.#inspections.delete(key);
    try {
      this.#checkBinding(plan);
      const result = await this.#remote(host, { action: "start", operationId: randomUUID(),
        current: plan.info, expectedServerId });
      if (result.state === "transfer_locked") return { state: "busy" };
      if (result.state !== "running") return { state: failure(result.state) };
      if (result.serverId !== plan.info.serverId) fail("service_mismatch");
      return { state: "running", serverId: result.serverId, current: version(plan.info.current) };
    } catch (error) { return { state: failure(error.upgradeCode) }; }
  }

  cancel(host, operationId) {
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job || job.operationId !== operationId || !match(job.host, host) || !job.cancellable) {
      return { state: "cancel_unavailable" };
    }
    this.#save(job, "finished", { state: "cancelled" });
    job.abort.abort();
    return { state: "cancelling" };
  }

  force(host, expectedServerId, inspectionId, operationId) {
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job?.wake || job.operationId !== operationId || job.inspectionId !== inspectionId ||
        !match(job.host, host) || job.expectedServerId !== expectedServerId || !job.cancellable ||
        job.abort.signal.aborted || job.wake.signal.aborted) return { state: "force_unavailable" };
    this.#save({ ...job, workloadPolicy: "interruptAll" }, "upload");
    job.workloadPolicy = "interruptAll";
    job.wake.abort();
    return { state: "force_accepted" };
  }

  async currentOperation(host, expectedServerId) {
    await this.ready;
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job || !match(job.host,host) || job.expectedServerId !== expectedServerId) return null;
    return {operationId:job.operationId,finished:job.finished===true};
  }

  async watch(host, expectedServerId, operationId, report, signal) {
    await this.ready;
    const job = this.#jobs.get(host.expectedHostIdentity);
    if (!job || !match(job.host, host) || job.operationId !== operationId ||
        job.expectedServerId !== expectedServerId) return { state: "inspection_changed" };
    if (job.finished) return job.result;
    if (job.latest) report(job.latest);
    if (signal?.aborted) return;
    return new Promise(resolve => {
      const detach = () => {
        job.listeners.delete(subscriber);
        resolve();
      };
      const subscriber = { report, finish(result) {
        signal?.removeEventListener("abort", detach);
        resolve(result);
      } };
      signal?.addEventListener("abort", detach, { once: true });
      job.listeners.add(subscriber);
    });
  }

  async run(host, expectedServerId, inspectionId, operationId, workloadPolicy, report, signal) {
    await this.ready;
    const key = host.expectedHostIdentity;
    const active = this.#jobs.get(key);
    if (!validWorkloadPolicy(workloadPolicy)) return { state: "inspection_changed" };
    if (active?.operationId === operationId && match(active.host, host)) {
      if (active.inspectionId !== inspectionId || active.requestedPolicy !== workloadPolicy ||
          active.expectedServerId !== expectedServerId) return { state: "inspection_changed" };
      return this.watch(host, expectedServerId, operationId, report, signal);
    }
    if (active && !active.finished) return { state: "in_progress" };
    const plan = this.#inspections.get(key);
    if (!id.test(operationId) || !plan?.release || plan.inspectionId !== inspectionId || !match(plan.host, host)
        || plan.info.lastOperation === operationId
        || plan.expectedServerId !== expectedServerId || plan.expires <= Date.now()) return { state: "inspection_changed" };
    this.#inspections.delete(key);
    const job = { host, inspectionId, operationId, expectedServerId, requestedPolicy: workloadPolicy,
      workloadPolicy, info: plan.info, envelope: plan.release.envelope, phase: "upload" };
    this.#save(job, "upload");
    this.#launch(job, plan.release);
    return this.watch(host, expectedServerId, operationId, report, signal);
  }

  #launch(job, release) {
    job.listeners = new Set();
    job.cancellable = job.phase === "upload";
    job.abort = new AbortController();
    this.#jobs.set(job.host.expectedHostIdentity, job);
    const report = packet => {
      job.latest = packet;
      for (const listener of job.listeners) listener.report(packet);
    };
    job.result = this.#install(job, release, report).then(result => {
      job.finished = true;
      job.cancellable = false;
      try { this.#save(job, "finished", result); }
      catch { result = { state: "reconciling" }; }
      for (const listener of job.listeners) listener.finish(result);
      job.listeners.clear();
      return result;
    });
  }

  // Wait only for workload blockers reported by the inspected owner. Other
  // busy states (startup, maintenance, a competing upgrade) are not an offer.
  async #waitForIdle(job, report) {
    const { host, info, expectedServerId } = job;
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

  async #upload(job, release, input, report) {
    const { signal } = job.abort;
    const plan = await this.#remote(job.host, { ...input, action: "plan" }, { signal });
    if (plan.state === "staged") return;
    if (plan.state !== "planned") fail(plan.state);
    const { components } = release.metadata;
    const { offsets, reusedBytes } = plan;
    if (!Array.isArray(offsets) || offsets.length !== components.length || offsets.some((offset, i) =>
      !Number.isSafeInteger(offset) || offset < 0 || offset > components[i].size) ||
      !Number.isSafeInteger(reusedBytes) || reusedBytes < 0) fail("invalid_archive");
    const total = components.reduce((sum, part) => sum + part.size, 0);
    const start = offsets.reduce((sum, size) => sum + size, 0);
    if (reusedBytes > start) fail("invalid_archive");
    const started = Date.now();
    let received = start;
    let verifying = false;
    const progress = () => {
      const elapsed = Date.now() - started;
      const rate = elapsed >= 500 ? Math.round((received - start) * 1000 / elapsed) : 0;
      report({ state: "transferring", progress: total === reusedBytes ? 100 : Math.floor(100 * (received - reusedBytes) / (total - reusedBytes)),
        receivedBytes: received - reusedBytes, totalBytes: total - reusedBytes, reusedBytes, bytesPerSecond: rate });
    };
    progress();
    signal.throwIfAborted();
    const acknowledge = packet => {
      if (packet.state === "verifying" && !verifying && received === total) {
        verifying = true;
        report({ state: "verifying" });
        return 600000;
      }
      if (packet.state === "transferring" && !verifying && Number.isSafeInteger(packet.receivedBytes) &&
          packet.receivedBytes > received && packet.receivedBytes <= total) {
        received = packet.receivedBytes;
        progress();
        return 60000;
      }
    };
    const attempt = new AbortController();
    const source = transfer(this.fetcher, release, offsets, AbortSignal.any([signal, attempt.signal]));
    let supplied = false, sourceError;
    const stream = (async function* () {
      try { yield* source; supplied = true; }
      catch (error) { sourceError = error; throw error; }
    })();
    try {
      const staged = await this.#remote(job.host, { ...input, action: "stage", offsets },
        { signal, stream, report: acknowledge });
      if (staged.state !== "staged") fail(staged.state);
      if (!supplied) fail("invalid_archive");
    } catch (error) {
      throw sourceError ?? error;
    } finally {
      attempt.abort();
    }
  }

  async #reconcile(job, report) {
    // Activation is never replayed. Only a matching durable receipt plus the
    // live service identity may turn a lost reply into success.
    report({ state: "checking_result" });
    let missing = 0;
    for (;;) {
      const info = await this.#remote(job.host, { action: "inspect" });
      if (info.state === "recovery_required") return info;
      if (info.lastOperation === job.operationId && info.state === "inspected") {
        if (info.lastState === "completed" && compareBackendRelease(info.current, this.build) !== "current") {
          return { state: "recovery_required" };
        }
        return { state: info.lastState, reason: info.lastReason, serverId: info.serverId };
      }
      if (info.state !== "in_progress" && ++missing >= 11) return { state: "reconciling" };
      await timers.setTimeout(3000);
    }
  }

  async #install(job, release, report) {
    const { info, host, expectedServerId, operationId, envelope } = job;
    const { signal } = job.abort;
    let input, attempted = false, staged = false, pause = 1000, lastBytes = 0;
    try {
      if (!release) release = await signedRelease(this.fetcher, this.source, this.build, info.arch, envelope);
      input = { operationId, manifest: envelope, key: this.source.publicKey,
        current: info, target: this.build, expectedServerId };
      for (;;) {
        signal.throwIfAborted();
        this.#checkBinding(job);
        try {
          let result;
          if (job.cancellable) {
            if (!staged) {
              if (info.pid) await this.#waitForIdle(job, report);
              signal.throwIfAborted();
              attempted = true;
              await this.#upload(job, release, input, report);
              staged = true;
            }
            if (info.pid) await this.#waitForIdle(job, report);
            signal.throwIfAborted();
            this.#checkBinding(job);
            this.#save(job, "activating");
            job.cancellable = false;
            report({ state: "activating" });
            result = await this.#remote(host, { ...input, action: "activate", workloadPolicy: job.workloadPolicy }, { report });
          }
          if (!result || result.state === "reconciling") result = await this.#reconcile(job, report);
          if (result.state === "completed") {
            if (!id.test(result.serverId) || (expectedServerId && expectedServerId !== result.serverId) ||
                (info.serverId && result.serverId !== info.serverId)) return { state: "recovery_required" };
            return { state: "completed", serverId: result.serverId, current: version(this.build) };
          }
          const state = ["rolled_back", "reconciling"].includes(result.state) ? result.state : failure(result.state);
          return { state, reason: result.reason ? failure(result.reason) : undefined };
        } catch (error) {
          signal.throwIfAborted();
          if (error.upgradeCode === "cache_miss" && job.cancellable) continue;
          let reason = error.upgradeCode;
          // Only a pre-launch refusal proves SSH never submitted activation.
          // A lost reply remains in the receipt-only path.
          if (reason === "activation_not_started") {
            this.#save(job, "upload");
            job.cancellable = true;
            reason = "transfer_interrupted";
          }
          if (!["transfer_interrupted", "transfer_stalled", "transfer_locked"].includes(reason)) throw error;
          if (job.latest?.receivedBytes > lastBytes) {
            lastBytes = job.latest.receivedBytes;
            pause = 1000;
          }
          report({ ...job.latest, state: job.cancellable ? "reconnecting" : "checking_result",
            reason, bytesPerSecond: 0 });
          await timers.setTimeout(pause, undefined, { signal });
          pause = Math.min(pause * 2, 10000);
        }
      }
    } catch (error) {
      if (job.cancellable && attempted && !["service_mismatch", "ssh_authentication_failed", "ssh_unavailable"].includes(error.upgradeCode)) {
        await this.#remote(host, { ...input, action: "discard" }).catch(() => {});
      }
      return { state: signal.aborted ? "cancelled" : failure(error.upgradeCode) };
    }
  }
}

export async function handleBackendUpgrade(path, input, response, relay, localServerId, reply) {
  const check = path === "/internal/client-devices/backend-check";
  const start = path === "/internal/client-devices/backend-start";
  const upgrade = path === "/internal/client-devices/backend-upgrade";
  const watch = path === "/internal/client-devices/backend-upgrade-watch";
  const cancel = path === "/internal/client-devices/backend-upgrade-cancel";
  const force = path === "/internal/client-devices/backend-upgrade-force";
  const { connectionId, expectedHostIdentity, inspectionId, operationId, workloadPolicy } = input ?? {};
  const fields = ["connectionId", "expectedHostIdentity", ...(check ? ["purpose"] : start ? ["inspectionId"] : ["operationId"]),
    ...(upgrade || force ? ["inspectionId", "workloadPolicy"] : [])];
  if (!(check || start || upgrade || watch || cancel || force) || !input || Object.keys(input).length !== fields.length ||
      !fields.every(k => typeof input[k] === "string") ||
      !connectionId.startsWith("ssh-connection:") || !id.test(connectionId.slice("ssh-connection:".length)) ||
      !/^ssh-host:[a-f0-9]{64}$/u.test(expectedHostIdentity) ||
      (check && !["status", "upgrade"].includes(input.purpose)) || ((start || upgrade || force) && !id.test(inspectionId)) ||
      (!check && !start && !id.test(operationId)) || ((upgrade || force) && !validWorkloadPolicy(workloadPolicy))
      || (force && workloadPolicy !== "interruptAll")) {
    return reply(response, 400, { code: "INVALID_BACKEND_UPGRADE" });
  }
  const host = { connectionId, expectedHostIdentity };
  // An expired desktop grant is not permission to silently change hosts.
  // Use its pinned identity without renewing or exercising the grant.
  const binding = relay.authority.state.hostShares?.find(h => h.deviceId === localServerId && h.connectionId === connectionId);
  if (binding && binding.hostIdentity !== expectedHostIdentity) {
    return reply(response, 409, { code: "SSH_HOST_IDENTITY_CHANGED" });
  }
  const serverId = binding?.hostId ?? null;
  const service = relay.ssh().upgrades;
  if (cancel || force) await service.ready;
  if (cancel) return reply(response, 200, service.cancel(host, operationId));
  if (check) return reply(response, 200, await service.inspect(host, serverId, input.purpose === "status"));
  if (start) return reply(response, 200, await service.start(host, serverId, inspectionId));
  if (force) return reply(response, 200, service.force(host, serverId, inspectionId, operationId));
  response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store",
    "x-content-type-options": "nosniff" });
  const write = text => { if (!response.destroyed && !response.writableEnded) response.write(text + "\n"); };
  const observer = new AbortController();
  const notify = packet => { if (packet) write(JSON.stringify({ ...packet, operationId })); };
  const keepAlive = setInterval(() => write(""), 15000);
  response.once("close", () => {
    clearInterval(keepAlive);
    observer.abort();
  });
  try {
    notify(await (watch
      ? service.watch(host, serverId, operationId, notify, observer.signal)
      : service.run(host, serverId, inspectionId, operationId, workloadPolicy, notify, observer.signal)));
  }
  catch { notify({ state: "reconciling" }); }
  finally {
    clearInterval(keepAlive);
    if (!response.destroyed) response.end();
  }
}

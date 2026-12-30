import { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { logError } from "../utils/errorDiagnostics.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, posix, win32 } from "node:path";

export function openSshTool(name, platform=process.platform) {
  if (!["ssh","ssh-keygen","ssh-keyscan"].includes(name)) throw new TypeError("Invalid OpenSSH tool");
  return platform==="win32" ? win32.join(process.env.SystemRoot || "C:\\Windows","System32","OpenSSH",name+".exe") :
    "/usr/bin/"+name;
}
export const emptySshConfig = process.platform==="win32" ? "none" : "/dev/null";
import { parseWindowsHealth, windowsControlActions, windowsHostHeader, windowsHostSubsystem } from "./windowsHostProtocol.mjs";

export class RemoteWorkspaceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RemoteWorkspaceError";
    this.code = code;
    this.statusCode = 409;
    this.details = details;
  }
}

function invalid(field) {
  throw new RemoteWorkspaceError("SSH_WORKSPACE_INPUT_INVALID", `Invalid ${field}.`);
}

export function remoteAbsolutePath(value, field = "remote path") {
  if (typeof value !== "string" || !value.startsWith("/") || /[\0\r\n]/u.test(value)) invalid(field);
  // A remote POSIX cwd is deliberately independent of the local platform.
  return posix.normalize(value);
}

export function shellQuote(value) {
  if (typeof value !== "string" || value.includes("\0")) invalid("command argument");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sshWorkspaceIdentity(hostIdentity, rootPath) {
  if (typeof hostIdentity !== "string" || !hostIdentity.trim() || /[\0\r\n]/u.test(hostIdentity)) invalid("host identity");
  const path = remoteAbsolutePath(rootPath);
  return `ssh-workspace:${createHash("sha256").update(JSON.stringify([hostIdentity, path])).digest("hex")}`;
}

// SSH stderr can contain usernames, key paths and proxy credentials. Only
// classify known failures, never forward the text to a client or log.
function sshFailureCode(chunk) {
  const text = String(chunk);
  if (/permission denied/i.test(text)) return "SSH_AUTHENTICATION_FAILED";
  if (/connection refused/i.test(text)) return "SSH_CONNECTION_REFUSED";
  if (/timed out/i.test(text)) return "SSH_CONNECTION_TIMEOUT";
  if (/could not resolve hostname/i.test(text)) return "SSH_HOST_RESOLUTION_FAILED";
  if (/host key verification failed/i.test(text)) return "SSH_HOST_VERIFICATION_FAILED";
  return null;
}

/**
 * Connections contain opaque local credential references, never key material.
 * The trusted resolver supplies OpenSSH configuration/known-hosts paths. Those
 * paths and SSH diagnostics are intentionally absent from the returned DTO.
 */
export class SshWorkspaceTransport {
  constructor({ resolveConnection, spawnProcess = spawn, maxConcurrent = 4, timeoutMs = 30_000, maxOutputBytes = 1024 * 1024 } = {}) {
    if (typeof resolveConnection !== "function") throw new TypeError("resolveConnection() is required.");
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError("maxConcurrent must be positive.");
    this.resolveConnection = resolveConnection;
    this.spawnProcess = spawnProcess;
    this.maxConcurrent = maxConcurrent;
    this.timeoutMs = bounded(timeoutMs, 1, 600_000, "timeoutMs");
    this.maxOutputBytes = bounded(maxOutputBytes, 1, 16 * 1024 * 1024, "maxOutputBytes");
    this.active = 0;
  }

  async execute(options = {}) {
    if (options.inputStream != null) invalid("stdin");
    return this.#execute(options);
  }

  async executeTransfer({ inputStream, ...options }) {
    if (typeof inputStream?.[Symbol.asyncIterator] !== "function" || options.stdin != null) invalid("input stream");
    const receipt = await this.#execute({ ...options, inputStream });
    return receipt.state === "completed" || receipt.state === "not_started"
      ? receipt : { ...receipt, state: "transfer_interrupted" };
  }

  async #execute({ connectionRef, expectedHostIdentity, cwd, argv, stdin = "", inputStream, signal, timeoutMs = this.timeoutMs, onOutput, fresh = false, hostAction } = {}) {
    const directory = remoteAbsolutePath(cwd, "cwd");
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 4096
      || argv.some((arg) => typeof arg !== "string" || arg.includes("\0")) || !argv[0] || argv[0].startsWith("-")) invalid("argv");
    if (typeof stdin !== "string" || Buffer.byteLength(stdin) > 16 * 1024 * 1024) invalid("stdin");
    bounded(timeoutMs, 1, 600_000, "timeoutMs");
    if (typeof connectionRef !== "string" || !connectionRef) invalid("connection reference");
    if (typeof expectedHostIdentity !== "string" || !expectedHostIdentity) invalid("expected host identity");
    if (signal?.aborted) return notStarted("cancelled");
    if (this.active >= this.maxConcurrent) {
      throw new RemoteWorkspaceError("SSH_WORKSPACE_BUSY", "Remote execution concurrency limit reached.");
    }
    this.active += 1;
    try {
      let connection;
      try { connection = fresh ? await this.resolveConnection(connectionRef, { fresh: true })
        : await this.resolveConnection(connectionRef); }
      catch (error) {
        if (fresh && error.code === "SSH_HOST_UNREACHABLE") return notStarted("host_unreachable");
        logError("ssh.resolve-connection", error, { stage: "resolve-connection" });
        throw new RemoteWorkspaceError("SSH_CONNECTION_UNAVAILABLE", "SSH connection reference could not be resolved.");
      }
      validateConnection(connection);
      if (connection.hostIdentity !== expectedHostIdentity) {
        throw new RemoteWorkspaceError("SSH_HOST_IDENTITY_CHANGED", "SSH connection identity changed; explicit rebinding is required.");
      }
      if (signal?.aborted) return notStarted("cancelled");
      if (connection.windowsServerId) {
        const probe = hostAction === "health";
        if (inputStream || (!probe && !windowsControlActions.has(hostAction))) {
          throw new RemoteWorkspaceError("SSH_PLATFORM_UNSUPPORTED", "Windows 主机仅支持已授权的设备操作。");
        }
        const request = windowsHostHeader(connection.windowsServerId, hostAction, probe ? undefined : JSON.parse(stdin));
        const result = await this.#run(windowsHostArguments(connection), request, signal, timeoutMs, onOutput);
        if (probe && result.state === "completed" && result.exitCode === 0) {
          try { parseWindowsHealth(result.stdout, connection.windowsServerId); }
          catch { throw new RemoteWorkspaceError("SSH_HOST_IDENTITY_CHANGED", "Windows 主机标识或协议已变化，请重新核对连接。"); }
        }
        return result;
      }
      const command = `cd -- ${shellQuote(directory)} && exec ${argv.map(shellQuote).join(" ")}`;
      const args = sshConnectionArguments(connection, command);
      return await this.#run(args, inputStream ?? stdin, signal, timeoutMs, onOutput);
    } finally {
      this.active -= 1;
    }
  }

  async openBackendChannel(route) {
    const connection = await this.resolveConnection(route.connectionId);
    validateConnection(connection);
    if (connection.hostIdentity !== route.hostIdentity) throw new RemoteWorkspaceError("SSH_HOST_IDENTITY_CHANGED", "SSH host identity changed.");
    if (connection.windowsServerId) {
      if (route.hostId !== connection.windowsServerId) throw new RemoteWorkspaceError("SSH_HOST_IDENTITY_CHANGED", "Windows 主机标识已变化。");
      const stream = this.#channel(windowsHostArguments(connection));
      stream.write(windowsHostHeader(route.hostId, "workspace"));
      return stream;
    }
    const bridge = `import os, socket, sys, threading
s = socket.create_connection(("127.0.0.1", 47321), 8)
s.settimeout(None)
def transmit():
    try:
        while True:
            block = os.read(0, 65536)
            if not block: break
            s.sendall(block)
        s.shutdown(socket.SHUT_WR)
    except OSError: pass
threading.Thread(target=transmit, daemon=True).start()
while True:
    block = s.recv(65536)
    if not block: break
    sys.stdout.buffer.write(block)
    sys.stdout.buffer.flush()
`;
    const args = sshConnectionArguments(connection, 'if command -v python3 >/dev/null; then exec python3 -I -c ' + shellQuote(bridge) + '; else exec /opt/conda/bin/python3 -I -c ' + shellQuote(bridge) + '; fi');
    return this.#channel(args);
  }

  #channel(args) {
    const child = this.spawnProcess(openSshTool("ssh"), args, { windowsHide:true, stdio: ["pipe","pipe","pipe"], shell: false, env: sshClientEnvironment() });
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    let diagnostic;
    child.stderr.on("data", chunk => { diagnostic ??= sshFailureCode(chunk); });
    child.once("close", exitCode => {
      // OpenSSH may return 255 when we stop it after a completed response.
      if (!exitCode || (child.killed && !diagnostic)) return;
      logError("ssh.workspace", { name: "SshTransportError", exitCode,
        code: diagnostic ?? "SSH_CHANNEL_FAILED" }, { stage: "workspace-channel" });
    });
    child.once("error", error => stream.destroy(error));
    // A cancelled or revoked request can destroy the duplex before the
    // HTTP agent has attached its socket error handler.
    const stop = () => { if (!child.killed && child.exitCode === null) child.kill(); };
    stream.on("error", stop);
    stream.once("close", stop);
    return stream;
  }

  #run(args, stdin, signal, timeoutMs, onOutput) {
    return new Promise((resolve) => {
      let child;
      try { child = this.spawnProcess(openSshTool("ssh"), args, { windowsHide:true, stdio: ["pipe", "pipe", "pipe"], shell: false, env: sshClientEnvironment() }); }
      catch (error) { logError("ssh.spawn", error, { stage: "spawn" }); resolve(notStarted("spawn_failed")); return; }
      const stdout = [];
      let bytes = 0;
      let stopReason = null;
      let diagnostic;
      let killTimer;
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const stop = (reason) => {
        if (settled || stopReason) return;
        stopReason = reason;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 250);
        killTimer.unref?.();
      };
      const abort = () => stop("cancelled");
      const streaming = typeof stdin !== "string";
      let timer;
      const setTimer = ms => {
        clearTimeout(timer);
        timer = setTimeout(() => stop("timeout"), ms);
        timer.unref?.();
      };
      setTimer(timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > this.maxOutputBytes) { stop("output_limit"); return; }
        stdout.push(chunk);
        // Backpressure is not delegated to arbitrary async UI callbacks.
        // Consumers must enqueue synchronously and bound their own queues.
        try {
          const nextIdleMs = onOutput?.({ stream: "stdout", data: Buffer.from(chunk) });
          // Only a validated receiver acknowledgement can extend a transfer.
          // The consumer has already parsed those lines, so drop them.
          if (streaming && Number.isSafeInteger(nextIdleMs) && nextIdleMs > 0 && nextIdleMs <= 600_000 && !stopReason) {
            for (const output of stdout) bytes -= output.length;
            stdout.length = 0;
            setTimer(nextIdleMs);
          }
        }
        catch (error) { logError("ssh.output-consumer", error, { stage: "output-consumer" }); stop("output_consumer_failed"); }
      });
      child.stderr.on("data", (chunk) => {
        if (!diagnostic) {
          diagnostic = sshFailureCode(chunk);
          if (diagnostic) {
            logError("ssh.transport", { name: "SshTransportError", code: diagnostic,
              message: "SSH transport reported a recognized failure." }, { stage: "transport" });
          }
        }
        bytes += chunk.length;
        if (bytes > this.maxOutputBytes) stop("output_limit");
      });
      child.stdin.on("error", (error) => {
        if (streaming && error.code === "EPIPE") return; // Collect a remote refusal before closing.
        logError("ssh.stdin", error, { stage: "stdin" });
        stop("input_closed");
      });
      child.on("error", (error) => { logError("ssh.spawn", error, { stage: "spawn" }); finish(notStarted("spawn_failed")); });
      child.on("close", (code, processSignal) => {
        const unknown = Boolean(stopReason || code === 255 || code === null || processSignal);
        finish({
          state: unknown ? "unknown" : "completed",
          reason: stopReason ?? (unknown ? "connection_lost" : null),
          ...(diagnostic && { diagnostic }),
          exitCode: unknown ? null : code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          // Closing ssh proves nothing about remote descendants. Consumers
          // must retain the operation and reconcile before allowing replay.
          remoteProcessTermination: "unverified",
          retrySafe: false
        });
      });
      if (signal?.aborted) abort();
      if (streaming) {
        void pipeline(stdin, child.stdin, { signal }).catch(error => {
          if (error.code !== "EPIPE") stop("transfer_interrupted");
        });
      } else if (stdin.length) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }
}

export function sshConnectionArguments(connection, command) {
  return [
    "-T", "-F", connection.configPath,
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${sshConfigPath(connection.knownHostsPath)}`,
    "-o", "GlobalKnownHostsFile="+emptySshConfig,
    "-o", `HostKeyAlias=${connection.hostKeyAlias}`,
    "-o", "UpdateHostKeys=no", "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes",
    "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "-o", "PermitLocalCommand=no", "-o", "RequestTTY=no",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2", ...(connection.options ?? []), "--", connection.hostAlias, command
  ];
}

export function windowsHostArguments(connection, probe = false) {
  // An alias with LogLevel=QUIET would hide the Unix server's explicit
  // rejection, which is the only safe signal to use the old probe.
  return [...(probe ? ["-n", "-o", "LogLevel=ERROR"] : []), "-s", ...sshConnectionArguments(connection, windowsHostSubsystem)];
}

function validateConnection(connection) {
  if (!connection || typeof connection !== "object") invalid("connection");
  for (const field of ["configPath", "knownHostsPath"]) {
    if (typeof connection[field] !== "string" || (!isAbsolute(connection[field]) && !(field==="configPath" && connection[field]===emptySshConfig)) || /[\0\r\n]/u.test(connection[field])) invalid(field);
  }
  for (const field of ["hostAlias", "hostKeyAlias"]) {
    if (typeof connection[field] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/u.test(connection[field])) invalid(field);
  }
  if (typeof connection.hostIdentity !== "string" || !connection.hostIdentity) invalid("host identity");
}

function bounded(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(name);
  return value;
}

function sshConfigPath(path) {
  // -o values use OpenSSH configuration syntax even though spawn uses argv.
  // Preserve spaces/quotes and escape OpenSSH percent-token expansion.
  return `"${path.replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function notStarted(reason) {
  return { state: "not_started", reason, exitCode: null, stdout: "", remoteProcessTermination: "not_started", retrySafe: true };
}

export function sshClientEnvironment(environment = process.env) {
  // OpenSSH SendEnv must never export backend/Provider secrets. Keep only the
  // small local authentication/runtime environment; ForwardAgent is disabled.
  const allowed = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR", "LANG", "LC_CTYPE"];
  if (process.platform==="win32") allowed.push("SystemRoot","USERPROFILE","TEMP","TMP","ProgramData","LOCALAPPDATA");
  return Object.fromEntries(allowed.filter((key) => typeof environment[key] === "string").map((key) => [key, environment[key]]));
}

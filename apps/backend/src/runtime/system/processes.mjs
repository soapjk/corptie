import { createRequire } from "node:module";
import { logError } from "../../utils/errorDiagnostics.mjs";
import { execFile } from "node:child_process";
import { basename, isAbsolute, join } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isWindowsLocalPath } from "../../utils/workspacePaths.mjs";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const observeWindows = (pid, includePath) => require("../../../native/corptie_native.node").windowsProcess(pid, includePath);
export const windows = process.platform === "win32";
export const ownedProcessOptions = Object.freeze({ detached: !windows, windowsHide: true });

// The native desktop worker owns its stdio and children. On Windows let it
// drain first, then stop only the tree rooted in this exact child if needed.
export async function closeOwnedWindowsWorker(child, exited, wait, graceMs) {
  child.stdin.end();
  await wait(exited, graceMs);
  if (child.exitCode == null && child.signalCode == null) {
    stopOwnedTree(child);
    await wait(exited, 3000);
  }
  if (child.exitCode == null && child.signalCode == null) throw Error("Desktop process is still running.");
}

// For children created by this process only. Never pass an arbitrary PID or a
// Windows process ID to the POSIX group signalling code.
export function stopOwnedTree(child, signal = "SIGKILL") {
  if (!child.pid) return;
  if (windows) {
    if (child.exitCode != null || child.signalCode != null) return;
    execFile(join(process.env.SystemRoot, "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => {
        if (error && child.exitCode == null && child.signalCode == null) child.kill();
      });
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

export async function processGroups() {
  // Windows task-tree membership never grants permission to signal a POSIX group.
  if (windows) return new Map();
  const { stdout } = await exec("/bin/ps", ["-axo", "pid=,pgid="], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  return new Map(stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number)));
}

export async function workspaceProcessOwner(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return false;
  if (windows) return (await windowsWorkingDirectories(pid)).some(row => row.pid === pid && row.sameUser === true);
  try {
    const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "ppid=", "-o", "uid="], { timeout: 3000 });
    const [parent, uid] = stdout.trim().split(/\s+/).map(Number);
    return Number.isSafeInteger(parent) && uid === process.getuid?.();
  } catch (cause) { if (cause.code === 1 || cause.code === "ESRCH") return false; throw cause; }
}

function disappeared() {
  return { state: "exited", reason: "process_disappeared",
    exitStatus: { kind: "unavailable", code: null, signal: null, diagnostic: "The OS no longer exposes the monitored process." } };
}

function observedRunning(start, status, spec) {
  if (!Number.isFinite(start.getTime())) {
    return { state: "indeterminate", errorCode: "PROCESS_INSPECTION_FAILED", errorMessage: "Invalid start time." };
  }
  if (spec.expectedStartTime && Math.abs(start.getTime() - Date.parse(spec.expectedStartTime)) > 1000) {
    return { state: "indeterminate", errorCode: "PROCESS_IDENTITY_MISMATCH",
      errorMessage: "PID " + spec.pid + " now belongs to a different process." };
  }
  return { state: "running", status, startedAt: start.toISOString() };
}

export async function inspectProcess(spec) {
  try {
    if (!windows) process.kill(spec.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") {
      return disappeared();
    }
    return {
      state: "indeterminate",
      errorCode: error.code === "EPERM" ? "PROCESS_PERMISSION_DENIED" : "PROCESS_INSPECTION_FAILED",
      errorMessage: error.message
    };
  }
  try {
    if (windows) {
      const observed = observeWindows(spec.pid, false);
      if (!observed) return disappeared();
      return observedRunning(new Date(observed.startedAt), "running", spec);
    }
    const { stdout } = await exec(
      "ps",
      ["-p", String(spec.pid), "-o", "lstart=", "-o", "stat=", "-o", "xstat="]
    );
    return processObservationFromPs(stdout, spec);
  } catch (error) {
    logError("scheduled-task.process-inspection", error, { stage: "process-inspection" });
    return { state: "indeterminate", errorCode: "PROCESS_INSPECTION_FAILED", errorMessage: error.message };
  }
}

export function processObservationFromPs(output, spec) {
  const line = String(output ?? "").trim();
  if (!line) return disappeared();
  const fields = line.match(/^(.*\d{4})\s+(\S+)\s+(\d+)$/);
  if (!fields) {
    return {
      state: "indeterminate",
      errorCode: "PROCESS_INSPECTION_FAILED",
      errorMessage: `Unexpected ps output for PID ${spec.pid}.`
    };
  }
  const [, startText, status, rawWaitStatusText] = fields;
  const observation = observedRunning(new Date(startText), status, spec);
  if (observation.state !== "running" || !status.startsWith("Z")) return observation;

  // macOS/BSD ps exposes the wait(2) status as xstat while a terminated
  // process remains observable as a zombie. Decode it before the parent
  // reaps the process; a later ESRCH cannot supply the exit code.
  const rawWaitStatus = Number(rawWaitStatusText);
  const signal = rawWaitStatus & 0x7f;
  const exitCode = (rawWaitStatus >> 8) & 0xff;
  const normal = signal === 0;
  return {
    state: "exited",
    reason: normal ? "process_normal_exit" : "process_abnormal_termination",
    exitStatus: {
      kind: normal ? "normal" : "abnormal",
      code: normal ? exitCode : null,
      signal: normal ? null : signal,
      rawWaitStatus
    }
  };
}

export function signalProcess(pid, signal) {
  if (windows && pid < 0) throw Object.assign(new Error("Cannot signal a POSIX process group on Windows."), { code: "EPERM" });
  return process.kill(pid, signal);
}

// Deleting a dedicated workspace requires a live PID and start time, even
// when the executable was removed or the process has changed its title.
export async function workspaceProcessStart(pid) {
  return (await observeProcess(pid, exec, { startOnly: true }))?.kernelStartTime ?? null;
}

export async function observeProcess(pid, run = exec, { startOnly = false } = {}){
  try{
    if (windows) {
      const process = observeWindows(pid, !startOnly);
      if (!process) return null;
      return { kernelStartTime: new Date(process.startedAt).toISOString(),
        executableRealpath: startOnly ? undefined : await realpath(process.executable) };
    }
    const fields = ["-p", String(pid), "-o", "lstart=", "-o", "state="];
    if (!startOnly) fields.push("-o", "comm=");
    const { stdout } = await run("/bin/ps", fields, { timeout: 3000 });
    const row = stdout.trim();
    const kernelStartTime = row.slice(0, 24).trim();
    const remainder = row.slice(24).trim();
    if (!kernelStartTime || !remainder) throw new Error("incomplete process identity");
    if (remainder.startsWith("Z")) return null;
    if (startOnly) {
      if (!Number.isFinite(Date.parse(kernelStartTime))) throw new Error("invalid process start time");
      return { kernelStartTime };
    }
    const separator = remainder.search(/\s/u);
    if (separator < 1) throw new Error("incomplete process state");
    const command = remainder.slice(separator).trim();
    let executable = command;
    if (!isAbsolute(executable)) {
      // ps may expose a mutable process title ("node") instead of its path.
      // Resolve the loaded executable, never a same-named file in our cwd/PATH.
      const { stdout: mappings } = await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"],
        { timeout: 3000, maxBuffer: 1024 * 1024 });
      executable = mappings.split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1))
        .find(path => isAbsolute(path) && basename(path) === basename(command));
      if (!executable) throw new Error("executable mapping unavailable");
    }
    const executableRealpath=await realpath(executable); return {kernelStartTime,executableRealpath};
  }catch(error){
    // The process can exit between ps, lsof and realpath. Signal 0 only probes existence.
    try {
      process.kill(pid, 0);
    } catch (probeError) {
      if (probeError.code === "ESRCH") return null;
    }
    throw Object.assign(new Error("Process identity cannot be observed for PID " + pid, { cause: error }), {
      code: "RUN_PROCESS_IDENTITY_INDETERMINATE", statusCode: 409, details: null
    });
  }
}

function inspectionError(cause) {
  return Object.assign(new Error("无法核对后台进程的工作目录，已停止清理。", { cause }),
    { code: "TASK_BACKGROUND_INSPECTION_FAILED", statusCode: 409 });
}

// CWD is not available through a Win32 image-name query. Only the explicit
// cleanup/preview probe needs psutil, never startup, login or scheduler ticks.
async function windowsWorkingDirectories(pidFilter) {
  const python = process.env.CORPTIE_PROCESS_PYTHON;
  if (!isWindowsLocalPath(python)) {
    throw Object.assign(inspectionError(), { message: "核对工作目录需要将 CORPTIE_PROCESS_PYTHON 指向已安装 psutil 的本机 Python。" });
  }
  try {
    const args = ["-I", "-X", "utf8", fileURLToPath(new URL("./working-directories.py", import.meta.url))];
    if (pidFilter !== null) args.push(String(pidFilter));
    const { stdout } = await exec(python, args, { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row.pid) || row.pid < 1 || !isAbsolute(row.path))) {
      throw new Error("Invalid process inventory.");
    }
    return rows;
  } catch (error) { throw inspectionError(error); }
}

export async function processDirectories(pidFilter) {
  if (windows) return (await windowsWorkingDirectories(pidFilter)).map(({ pid, path }) => ({ pid, path }));
  let output;
  try { output = (await exec('/usr/sbin/lsof', ['-nPl', '-a', ...(pidFilter === null ? [] : ['-p', String(pidFilter)]), '-d', 'cwd', '-Fpn'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout; }
  catch (cause) { if (cause.code === 1 && !cause.stderr?.trim()) return []; throw inspectionError(cause); }
  let pid; const result = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('n') && pid && isAbsolute(line.slice(1))) result.push({ pid, path: line.slice(1) });
  }
  return result;
}

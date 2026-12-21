import { Worker as NodeWorker } from "node:worker_threads";
import { createWriteStream, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { format } from "node:util";
import { redactInlineSecrets } from "./providerRawMetadata.mjs";

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_BACKUP_COUNT = 5;
const originalConsole = Object.fromEntries(
  ["log", "info", "debug", "warn", "error"].map((method) => [method, console[method].bind(console)])
);

let installed = false;
let activeDirectory = null;
let mirrorToOriginalConsole = false;
let maxBytes = DEFAULT_MAX_BYTES;
let backupCount = DEFAULT_BACKUP_COUNT;
let outputs = null;

export function configureBackendLogging(directory, options = {}) {
  const rawDirectory = String(directory ?? "").trim();
  if (!rawDirectory) throw new Error("Log directory is required.");
  const nextDirectory = resolve(rawDirectory);

  mirrorToOriginalConsole = options.mirrorToOriginalConsole === true;
  maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES);
  backupCount = positiveInteger(options.backupCount, DEFAULT_BACKUP_COUNT);

  if (!installed) installConsoleWriters();
  if (activeDirectory === nextDirectory && outputs?.stdout && outputs?.stderr) return logSettings();

  closeOutputs();
  activeDirectory = nextDirectory;
  try {
    mkdirSync(nextDirectory, { recursive: true });
  } catch (error) {
    originalConsole.error("[backend-logging]", error.code, "Cannot open log directory; using standard output and error.");
    return logSettings();
  }
  outputs = {
    stdout: openOutput(join(nextDirectory, "backend.out.log")),
    stderr: openOutput(join(nextDirectory, "backend.err.log"))
  };
  return logSettings();
}

export function logSettings() {
  return activeDirectory
    ? {
        directory: activeDirectory,
        stdoutPath: join(activeDirectory, "backend.out.log"),
        stderrPath: join(activeDirectory, "backend.err.log"),
        maxBytes,
        backupCount
      }
    : null;
}

export async function suspendBackendLogging() {
  const closing = Object.values(outputs ?? {}).filter(Boolean);
  outputs = null;
  await Promise.all(closing.map((output) => new Promise((resolvePromise) => {
    output.stream.end(resolvePromise);
  })));
}

function installConsoleWriters() {
  installed = true;
  console.log = (...args) => write("stdout", "log", args);
  console.info = (...args) => write("stdout", "info", args);
  console.debug = (...args) => write("stdout", "debug", args);
  console.warn = (...args) => write("stderr", "warn", args);
  console.error = (...args) => write("stderr", "error", args);
}

function write(outputName, consoleMethod, args) {
  const line = `${format(...args)}\n`;
  if (mirrorToOriginalConsole || !outputs?.[outputName]) {
    originalConsole[consoleMethod](...args);
  }
  const output = outputs?.[outputName];
  if (!output) return;

  const bytes = Buffer.byteLength(line);
  if (output.size + bytes > maxBytes) rotateOutput(outputName);
  if (!outputs[outputName]) {
    if (!mirrorToOriginalConsole) originalConsole[consoleMethod](...args);
    return;
  }
  outputs[outputName].stream.write(line);
  outputs[outputName].size += bytes;
}

function openOutput(path) {
  rotateIfOversized(path);
  const size = fileSize(path);
  let fd;
  try {
    fd = openSync(path, "a", 0o600);
  } catch (error) {
    originalConsole.error("[backend-logging]", error.code, "Cannot open log file; using standard output or error.");
    return null;
  }
  const stream = createWriteStream(path, {
    fd,
    autoClose: true,
    encoding: "utf8"
  });
  stream.on("error", (error) => {
    for (const name of ["stdout", "stderr"]) {
      if (outputs?.[name]?.stream === stream) outputs[name] = null;
    }
    // Bypass the failed stream; never route its own error back through console.
    const safe = (value) => typeof value === "string"
      ? redactInlineSecrets(value).replace(/\/(?:Users|home)\/[^/\s:]+/g, "~") : value;
    originalConsole.error("[backend-logging]", JSON.stringify({
      timestamp: new Date().toISOString(), name: error.name, code: error.code,
      errno: error.errno, syscall: error.syscall,
      message: safe(error.message), stack: safe(error.stack)
    }));
  });
  return { path, size, stream };
}

function rotateOutput(outputName) {
  const output = outputs[outputName];
  output.stream.end();
  rotateFiles(output.path);
  outputs[outputName] = openOutput(output.path);
}

function rotateIfOversized(path) {
  if (fileSize(path) >= maxBytes) rotateFiles(path);
}

function rotateFiles(path) {
  removeFile(`${path}.${backupCount}`);
  for (let index = backupCount - 1; index >= 1; index -= 1) {
    renameFile(`${path}.${index}`, `${path}.${index + 1}`);
  }
  renameFile(path, `${path}.1`);
}

function closeOutputs() {
  for (const output of Object.values(outputs ?? {}).filter(Boolean)) output.stream.end();
  outputs = null;
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function renameFile(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== "ENOENT") originalConsole.error(`[backend-logging] ${error.message}`);
  }
}

function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") originalConsole.error(`[backend-logging] ${error.message}`);
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// A failed inherited descriptor must not turn a diagnostic into a fatal
// EventEmitter error. Do not report the error to the same broken descriptor.
export function guardStandardStreams(streams = [process.stdout, process.stderr]) {
  for (const stream of streams) stream.on("error", () => {});
}

// An uncaught exception still terminates the process. Preserve one bounded
// diagnostic even if the asynchronous log streams have no time to drain.
export function recordFatalError(error, origin) {
  if (!activeDirectory) return;
  try {
    const stack = redactInlineSecrets(String(error?.stack ?? error)).slice(0, 16384);
    writeFileSync(join(activeDirectory, "last-backend-crash.log"),
      JSON.stringify({ time: new Date().toISOString(), origin, code: error?.code, stack }) + "\n",
      { mode: 0o600 });
  } catch { /* No recursion if storage itself is unavailable. */ }
}

// Node otherwise pipes Worker diagnostics directly to launchd, bypassing
// the selected root, size limit and write error handling of the main logger.
export class Worker extends NodeWorker {
  constructor(filename, options = {}) {
    if (!activeDirectory) {
      super(filename, options);
      return;
    }
    super(filename, { ...options, stdout: true, stderr: true });
    if (!options.stdout) this.stdout.setEncoding("utf8").on("data", line => console.log(line.trimEnd()));
    if (!options.stderr) this.stderr.setEncoding("utf8").on("data", line => console.warn(line.trimEnd()));
  }
}

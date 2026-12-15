import { managedAcpProcesses } from "./acpManagedProcesses.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { spawnAcpProcess } from "./acpProcess.mjs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";

const require = createRequire(import.meta.url);
const { version } = require("../../package.json");
const presets = new Map([
  ["codex-app-server", {
    resolveManifest: () => require.resolve("@agentclientprotocol/codex-acp/package.json"),
    accountDirectory: "CODEX_HOME",
    executableKey: "CODEX_PATH"
  }],
  ["claude-sdk", {
    resolveManifest: () => require.resolve("@agentclientprotocol/claude-agent-acp/package.json"),
    accountDirectory: "CLAUDE_CONFIG_DIR",
    executableKey: "CLAUDE_CODE_EXECUTABLE"
  }]
]);

// The caller supplies the credential adapter's complete environment. In particular,
// do not merge process.env back into it after conflicting credentials were removed.
export async function connectAcpAgent({
  providerId, env, cwd, executable, launchArgs, onUpdate, onPermission, onElicitation,
  onDisconnect, signal, executionAuthentication, clientCapabilities = {}, timeoutMs = 30_000
}) {
  const launch = await resolveLaunch(providerId, env, executable, launchArgs);
  const app = new ClientApp().onNotification("session/update", ({ params }) => onUpdate(params));
  if (onPermission) app.onRequest("session/request_permission", onPermission);
  if (onElicitation) app.onRequest("elicitation/create", onElicitation);
  signal?.throwIfAborted();
  const externalAuth = providerId === "codex-app-server" && Boolean(executionAuthentication);
  const childEnv = { ...env };
  delete childEnv.CORPTIE_ACP_ACCOUNT_AUTH;
  // Codex ACP's optional wire logger dumps raw requests and response chunks,
  // including inline WAV data. Keep the redacted stderr sink for every account.
  if (providerId === "codex-app-server") delete childEnv.APP_SERVER_LOGS;
  if (externalAuth) {
    childEnv.CORPTIE_ACP_ACCOUNT_AUTH = "1";
    delete childEnv.DEFAULT_AUTH_REQUEST;
  }
  const processHandle = spawnAcpProcess(launch.command, launch.args, {
    cwd, env: { ...childEnv, ...launch.overrides },
    stdio: externalAuth ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"], windowsHide: true
  });
  const { child } = processHandle;
  let suppliedAccount = false;
  let authFailure;
  if (externalAuth) child.on("message", async request => {
    if (request?.type !== "corptie.account" || !Number.isSafeInteger(request.id)) return;
    let response;
    try {
      response = { credential: await executionAuthentication(request.refresh) };
      suppliedAccount = true;
    } catch (error) {
      authFailure = error;
      response = { failed: true };
    }
    if (child.connected) child.send({ id: request.id, ...response }, () => {});
  });
  // Drain diagnostics independently of protocol stdout; reuse the host's
  // redacted log sink rather than discarding agent startup/SQLite errors.
  child.stderr.setEncoding("utf8");
  let diagnostic = "";
  let oversized = false;
  const report = () => {
    if (diagnostic && !oversized) logError("provider.acp.stderr", { message: diagnostic }, { providerId });
    diagnostic = "";
    oversized = false;
  };
  child.stderr.on("data", chunk => {
    // Redact complete lines so a credential split across stream chunks is
    // never logged in fragments. Bound buffering even for malformed stderr.
    const parts = chunk.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (!oversized) {
        diagnostic += parts[i];
        if (diagnostic.length > 16_384) { diagnostic = ""; oversized = true; }
      }
      if (i < parts.length - 1) report();
    }
  });
  child.stderr.once("end", report);
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  let stopping = false;
  let failure;
  const fail = error => {
    failure = error;
    // The SDK surfaces a close(error) rejection through process.nextTick with
    // no listener, which kills the whole backend. Connection teardown is a
    // cleanup path: record the cause for onDisconnect, never let it escape.
    try { void Promise.resolve(connection.close(error)).catch(closeError =>
      logError("provider.acp.close", closeError, { providerId })); }
    catch (closeError) { logError("provider.acp.close", closeError, { providerId }); }
  };
  child.once("error", fail);
  child.once("exit", (code, signal) => fail(new Error(`ACP process exited (${signal ?? code})`)));
  const close = () => {
    stopping = true;
    connection.close();
    return processHandle.stop();
  };
  signal?.addEventListener("abort", close, { once: true });
  void connection.closed.then(() => {
    signal?.removeEventListener("abort", close);
    void processHandle.stop();
    if (!stopping) onDisconnect?.(failure ?? new Error("ACP connection closed"));
  });
  try {
    const handshake = await connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "corptie", version },
      clientCapabilities: { ...clientCapabilities, session: { ...clientCapabilities.session, notices: {} } }
    }, { cancellationSignal: AbortSignal.timeout(timeoutMs), stopWaitingOnCancel: true });
    if (externalAuth && !suppliedAccount) throw new Error("Codex ACP 未确认当前执行账号。");
    if (handshake.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported ACP protocol version");
    return { agent: connection.agent, handshake, close, managedProcesses: path => managedAcpProcesses({ child, cwd, providerId, executable }, path), closed: processHandle.closed };
  } catch (error) {
    close();
    throw authFailure ?? error;
  }
}

async function resolveLaunch(providerId, env, executable, launchArgs) {
  if (Array.isArray(launchArgs)) {
    return { command: executable, args: launchArgs, overrides: {} };
  }
  const preset = presets.get(providerId);
  if (!preset) throw new Error(`Unknown ACP provider: ${providerId}`);
  const { resolveManifest, accountDirectory, executableKey } = preset;
  if (!env?.[accountDirectory]) throw new Error(`Missing isolated ${accountDirectory}`);
  const manifest = resolveManifest();
  const { bin } = JSON.parse(await readFile(manifest, "utf8"));
  const entry = Object.values(bin)[0];
  return {
    command: process.execPath, args: [join(dirname(manifest), entry)],
    overrides: executable ? { [executableKey]: executable } : {}
  };
}

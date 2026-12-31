import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProviderRuntime } from "../agent-provider/bootstrap/codexProviderRuntime.mjs";
import { importCorptieCodexAuthentication } from "../runtime/corptieCodexRuntime.mjs";
import { logError, safeErrorMessage } from "../utils/errorDiagnostics.mjs";
import { PROVIDER_PROBE_PROMPT, replyIsValid } from "../agent-provider/providers/providerReplyProbe.mjs";

export function createCodexEnvironmentSetup({ registry, environment, prepare, runtimeOptions, externalAuthentication,
  canImport = () => true, createRuntime = options => new CodexProviderRuntime(options),
  prepareSelection = () => {},
  afterAuthentication = async () => {},
  onEnvironmentChanged = () => {},
  importAuthentication = importCorptieCodexAuthentication }) {
  const resolveEnvironment = (input) => registry.selection(input);
  const environmentDescriptor = (profile) => registry.descriptor(profile);
  const environmentFingerprint = (profile) => registry.fingerprint(profile);
  async function configureEnvironment(profile) {
    await prepareSelection(profile);
    await registry.register(profile, { makeDefault: true });
    onEnvironmentChanged(profile);
  }

  async function probe(path, { signal, environment: selected, model = "" } = {}) {
    const profile = await registry.validate(selected ?? registry.current);
    await prepare(profile);
    const fingerprint = await registry.fingerprint(profile);
    const client = createRuntime({ command: () => path, env: () => environment(profile, path),
      ...(externalAuthentication && { externalAuthentication: true,
        executionAuthentication: refresh => externalAuthentication(profile, refresh) }),
      storageEnvironment: () => ({ CODEX_HOME: profile.home }) });
    const abort = () => { void client.close().catch(() => {}); };
    const cwd = await mkdtemp(join(tmpdir(), "corptie-codex-check-"));
    let stage = "启动程序";
    try {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", abort, { once: true });
      await client.initialize();
      signal?.throwIfAborted();
      stage = "等待模型回复";
      const reply = await client.runEphemeralPrompt({ prompt: PROVIDER_PROBE_PROMPT, cwd,
        executionPolicy: "no-tools", permissionProfile: "read-only", model: model || undefined,
        rejectModelReroute: true, timeoutMs: 30_000, signal });
      if (!replyIsValid(reply.text)) throw Object.assign(new Error("未收到有效回复，请重新检测。"), { code: "PROVIDER_REPLY_INVALID" });
      signal?.throwIfAborted();
      if (fingerprint !== await registry.fingerprint(profile)) {
        throw Object.assign(new Error("Codex 配置在检测期间已变更，请重新检测。"), { code: "PROVIDER_CONFIGURATION_CHANGED" });
      }
      return { ok: true, environment: profile, environmentFingerprint: fingerprint, effectiveModel: reply.model ?? (model || null) };
    } catch (error) {
      logError("provider.setup.probe", error, { providerId: "codex", stage });
      // RPC/provider text can contain sensitive configuration. Expose only our
      // known actionable errors, never a raw transport/model diagnostic.
      if (["PROVIDER_LOGIN_REQUIRED", "PROVIDER_REPLY_INVALID", "PROVIDER_CONFIGURATION_CHANGED"].includes(error.code)) throw error;
      const info = error.providerErrorInfo;
      const variant = (typeof info === "string" ? info : info?.type ?? Object.keys(info ?? {})[0] ?? "").toLowerCase();
      const status = info?.httpStatusCode ?? info?.httpConnectionFailed?.httpStatusCode;
      if (variant === "unauthorized" || status === 401) {
        throw Object.assign(new Error("Codex 认证已失效，请在 Codex 官方 CLI 或 App 中重新登录。"), { code: "PROVIDER_LOGIN_REQUIRED" });
      }
      if (variant === "usagelimitexceeded" || status === 429) {
        throw Object.assign(new Error("Codex 额度或请求频率受限，请稍后重试。"), { code: "PROVIDER_USAGE_LIMIT" });
      }
      if (variant === "badrequest" || [400, 403, 404].includes(status)) {
        throw Object.assign(new Error("服务端拒绝了检测请求，请检查模型权限和配置，或检测较新的程序。"), { code: "PROVIDER_REQUEST_REJECTED" });
      }
      if (["responsestreamconnectionfailed", "responsestreamdisconnected", "responsetoomanyfailedattempts"].includes(variant) || status >= 500) {
        throw Object.assign(new Error("Codex 网络或服务异常，请稍后重试。"), { code: "PROVIDER_NETWORK_FAILED" });
      }
      if (error.code === -32000) throw Object.assign(new Error("请重新登录 Codex。"), { code: "PROVIDER_LOGIN_REQUIRED" });
      if (error.rpcCode === -32601 || ["BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED", "CAPABILITY_UNSUPPORTED", "METHOD_NOT_FOUND"].includes(error.code)) {
        throw Object.assign(new Error("此 Codex 程序不支持安全回复检测，请选择较新的兼容版本。"), { code: "PROVIDER_PROTOCOL_UNSUPPORTED" });
      }
      if (error.code === "BACKGROUND_TIMEOUT") throw Object.assign(new Error("检测超时，请重试。"), { code: "PROVIDER_CHECK_TIMEOUT" });
      if (error.code === "BACKGROUND_MODEL_REROUTED") throw Object.assign(new Error("检测模型被服务端切换，不能确认原模型可用。"), { code: "PROVIDER_MODEL_REROUTED" });
      if (signal?.aborted) throw new Error("检测已取消。");
      throw Object.assign(new Error(`${stage}失败：${safeErrorMessage(error) || "未提供错误原因"}`), { code: "PROVIDER_CONNECTION_FAILED" });
    } finally {
      signal?.removeEventListener("abort", abort);
      try { await client.close(); } finally { await rm(cwd, { recursive: true, force: true }); }
    }
  }

  async function authentication(input) {
    const profile = await registry.validate(resolveEnvironment(input.environment));
    if (input.action === "import") {
      if (profile.mode !== "isolated" || input.confirmed !== true) throw new Error("仅可在独立环境中确认导入本机登录。");
      if (!await canImport(profile)) throw new Error("此环境有正在执行的任务，请结束后再导入登录。");
      await prepare(profile);
      const imported = await importAuthentication({ ...runtimeOptions, codexHome: profile.home,
        sourceAuthPath: join(registry.nativeHome, "auth.json"), allowKeychainImport: input.allowKeychainImport === true });
      if (!imported) throw new Error("未找到可导入的本机登录，或独立环境已保存认证。请重新登录或重新检测。");
      await afterAuthentication(profile);
      return { state: "imported" };
    }
    throw Object.assign(new Error("请在 Codex 官方 CLI 或 App 中登录，然后重新检测。"), { code: "PROVIDER_OFFICIAL_LOGIN_REQUIRED" });
  }

  return { resolveEnvironment, environmentDescriptor, environmentFingerprint, configureEnvironment, probe, authentication,
    assertNoPendingLogin() {} };
}

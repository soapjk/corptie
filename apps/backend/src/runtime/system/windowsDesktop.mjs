import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

// Inspect only the signed package registered to the interactive user. Never
// search PATH, the project, or a provider profile for a desktop executable.
const packageQuery = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$pkg = Get-AppxPackage -Name 'OpenAI.Codex'
if ($null -eq $pkg) { return }
[pscustomobject]@{
  family = $pkg.PackageFamilyName
  signature = [string]$pkg.SignatureKind
  status = [string]$pkg.Status
  root = $pkg.InstallLocation
  version = [string]$pkg.Version
  session = [Diagnostics.Process]::GetCurrentProcess().SessionId
} | ConvertTo-Json -Compress`;

async function installedPackage() {
  const exe = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(exe, ["-NoProfile", "-NonInteractive", "-Command", packageQuery],
    { windowsHide: true, timeout: 9000, maxBuffer: 16384 });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

const unavailable = (status, errorCode, message) => ({ config: null, runtime: { status, errorCode, message, engine: "official" } });

async function revision(paths) {
  const stamps = await Promise.all(paths.map(async path => {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) throw Error("Missing Computer Use executable");
    return [String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs)];
  }));
  return createHash("sha256").update(JSON.stringify(stamps)).digest("hex");
}

let cached;
// Share the AppX query across concurrent catalog readers. Recheck the actual
// executable identities on an open worker before dispatching a command.
export function windowsDesktopCatalog() {
  if (!cached || cached.expires <= Date.now()) {
    cached = { expires: Date.now() + 15_000, value: windowsComputerUsePreset() };
  }
  return cached.value;
}

export async function windowsComputerUsePreset({ lookup = installedPackage } = {}) {
  let pkg;
  try { pkg = await lookup(); }
  catch { return unavailable("discovery_failed", "COMPUTER_USE_APP_DISCOVERY_FAILED", "无法查询当前 Windows 用户的 Codex 应用。"); }
  if (!pkg) return unavailable("missing_app", "COMPUTER_USE_APP_MISSING", "请在当前 Windows 账户下安装官方 Codex 桌面应用。");
  if (pkg.family !== "OpenAI.Codex_2p2nqsd0c76g0" || pkg.signature !== "Store" || pkg.status !== "Ok"
      || !pkg.root || !isAbsolute(pkg.root)) {
    return unavailable("invalid_signature", "COMPUTER_USE_SIGNATURE_INVALID", "Windows 无法确认 Codex 安装包来源或完整性。");
  }
  if (!Number.isInteger(pkg.session) || pkg.session <= 0) {
    return unavailable("requires_desktop", "COMPUTER_USE_DESKTOP_REQUIRED", "请在已登录的 Windows 桌面打开 Corptie。");
  }
  try {
    const app = await realpath(pkg.root);
    const bin = join(app, "app", "resources", "cua_node", "bin");
    const modules = join(bin, "node_modules");
    const paths = [join(bin, "node.exe"), join(bin, "node_repl.exe"),
      join(modules, "@oai", "cua-repl", "bin", "cua-repl.mjs"),
      join(modules, "@oai", "sky", "bin", "windows", "codex-computer-use.exe")];
    const resolved = await Promise.all(paths.map(path => realpath(path)));
    if (resolved.some((path, index) => relative(paths[index], path) !== "")) {
      return unavailable("invalid_signature", "COMPUTER_USE_SIGNATURE_INVALID", "官方组件路径已重定向。");
    }
    const [command, repl, launcher, sky] = resolved;
    const runtimeRevision = await revision(resolved);
    return {
      runtime: { status: "dependencies_available", engine: "official", officialAppInstalled: true, runtimeRevision,
        version: pkg.version, message: "已找到 Windows 官方 Computer Use，操作应用时仍需授权。",
        surfaces: { computer: { supported: true, configured: true, ready: false, permissionStatus: "not_checked", status: "not_checked" },
          browser: { supported: false, configured: false, ready: false, status: "unsupported", permissionStatus: "not_applicable" } } },
      config: { name: "Computer Use", transport: "stdio", command, args: [launcher],
        env: { CUA_REPL_ENABLED_SURFACES: "computer", CUA_REPL_NODE_REPL_PATH: repl, NODE_REPL_NODE_PATH: command,
          NODE_REPL_NODE_MODULE_DIRS: modules, NODE_REPL_TRUSTED_CODE_PATHS: modules,
          NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ sky: "@oai/sky/service" }),
          OAI_SKY_WINDOWS_BIN: sky, NODE_REPL_DISABLE_ANALYTICS: "1" } }
    };
  } catch {
    return unavailable("missing_runtime", "COMPUTER_USE_RUNTIME_MISSING", "Codex 缺少官方 Windows 桌面操作组件，请检查安装。");
  }
}

export async function prepareWindowsComputerUse({ config, runtime }, cwd, environment = process.env) {
  await mkdir(cwd, { recursive: true });
  const root = await mkdtemp(join(cwd, "instance-"));
  const paths = [config.command, config.env.CUA_REPL_NODE_REPL_PATH, config.args[0], config.env.OAI_SKY_WINDOWS_BIN];
  try {
    if (await revision(paths) !== runtime.runtimeRevision) throw Object.assign(Error("Desktop runtime changed."), { code: "COMPUTER_USE_RUNTIME_CHANGED" });
    const env = Object.fromEntries(["SystemRoot", "WINDIR", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "USERNAME", "ProgramData", "ProgramFiles"]
      .filter(key => environment[key]).map(key => [key, environment[key]]));
    return { ...config, cwd: root, stateRoot: root, isolatedEnv: true,
      env: { ...env, ...config.env, CODEX_HOME: root, TEMP: root, TMP: root, PATH: join(env.SystemRoot, "System32") },
      desktopRevision: runtime.runtimeRevision, observeDesktopRevision: () => revision(paths),
      nativeDesktop: true };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

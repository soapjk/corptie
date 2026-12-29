import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { readFile, mkdir, writeFile, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { discoverComputerUseRuntime } from "./computerUseRuntime.mjs";
import { discoverBrowserSurface, computerUseSurfaces } from "./computerUseBrowserCapabilities.mjs";

import { COMPUTER_USE_BRIDGE_PROFILE } from "./computerUseProfiles.mjs";
export { COMPUTER_USE_BRIDGE_PROFILE };
export const COMPUTER_USE_BRIDGE_VERSION = "0.7.1";
const require = createRequire(import.meta.url);

export async function computerUseBridgeFingerprint(config) {
  const files = [config.args?.[0], "/Applications/ChatGPT.app/Contents/Info.plist",
    "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl",
    join(homedir(), ".codex/computer-use/Codex Computer Use.app/Contents/Info.plist")].filter(Boolean);
  const identities = await Promise.all(files.map(async file => {
    try { const s = await stat(file); return [file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]; }
    catch { return [file, "missing"]; }
  }));
  return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
}

// The published adapter owns the signed AppServer and native correlation. This
// module supplies explicit surfaces using OpenAI's
// installed environment builder. It never changes the account's plugin cache.
export async function computerUseBridgePreset({ dataDir, discover = discoverComputerUseRuntime,
  packageFile = () => require.resolve("codex-computer-use-mcp/package.json") } = {}) {
  const runtime = await discover();
  if (runtime.status !== "dependencies_available") return { runtime, config: null };
  let manifestPath, pkg;
  try {
    manifestPath = packageFile();
    pkg = JSON.parse(await readFile(manifestPath, "utf8"));
    if (pkg.name !== "codex-computer-use-mcp" || pkg.version !== COMPUTER_USE_BRIDGE_VERSION) throw new Error("package mismatch");
  } catch {
    return { runtime: { ...runtime, status: "missing_bridge", errorCode: "COMPUTER_USE_BRIDGE_MISSING",
      message: "请安装此版本 Corptie 配套的 Computer Use MCP 依赖。" }, config: null };
  }
  const entry = fileURLToPath(new URL("../mcp/officialComputerUseMcpServer.mjs", import.meta.url));
  const info = await stat(entry);
  const revision = createHash("sha256").update(JSON.stringify([runtime.runtimeRevision, pkg.version, info.size, info.mtimeMs])).digest("hex");
  const root = join(dataDir, "computer-use", "bridge");
  await mkdir(root, { recursive: true });
  const browser = await discoverBrowserSurface(runtime.paths?.nodeModuleDirs);
  return { runtime: { ...runtime, runtimeRevision: revision, bridgeVersion: pkg.version,
    surfaces: computerUseSurfaces("official", browser),
    message: "官方桌面依赖与 MCP 已找到；浏览器通道按组件兼容性开放，实际连接、授权及后台行为需在 Session 中确认。" },
  config: { name: "Computer Use", transport: "stdio", command: process.execPath, args: [entry], cwd: root,
    env: {}, runtimeProfile: COMPUTER_USE_BRIDGE_PROFILE } };
}

export async function prepareComputerUseBridge(config, { runtime, discover = discoverComputerUseRuntime,
  buildEnvironment, discoverBrowser = discoverBrowserSurface } = {}) {
  runtime ??= await discover();
  if (runtime.status !== "dependencies_available") throw Object.assign(new Error("Official Computer Use runtime unavailable."), { code: runtime.errorCode });
  const root = join(config.cwd, `instance-${randomUUID()}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
  const modules = runtime.paths.nodeModuleDirs;
  const browser = await discoverBrowser(modules);
  const surfaces = browser.configured ? "browser,computer" : "computer";
  const builder = buildEnvironment ?? (async options => {
    const entry = fileURLToPath(new URL("../mcp/officialComputerUseMcpServer.mjs", import.meta.url));
    const {stdout} = await promisify(execFile)(process.execPath, [entry, "--build-environment", JSON.stringify(options)],
      {timeout:15000, maxBuffer:1024 * 1024, env:Object.fromEntries(["PATH","TMPDIR","LANG","HOME"].filter(key => process.env[key]).map(key => [key,process.env[key]]))});
    return JSON.parse(stdout);
  });
  const env = await builder({ env: {
    CUA_REPL_ENABLED_SURFACES: surfaces, NODE_REPL_NODE_PATH: runtime.paths.nodePath,
    NODE_REPL_NODE_MODULE_DIRS: modules, NODE_REPL_TRUSTED_CODE_PATHS: modules,
    SKY_CUA_SERVICE_PATH: runtime.paths.serviceAppPath, NODE_REPL_DISABLE_ANALYTICS: "1"
  }, instructions_directory: pathToFileURL(join(modules, "@oai", "cua-repl", "instructions") + "/"), platform: "darwin" });
  const services = JSON.parse(env.NODE_REPL_TRUSTED_SERVICES);
  if (env.CUA_REPL_ENABLED_SURFACES !== surfaces
    || services.sky !== "@oai/sky/service"
    || (browser.configured ? services.browser !== "@oai/browser-desktop/service" : Boolean(services.browser))) {
    throw Object.assign(new Error("Requested Computer Use surfaces or trusted services were not preserved."), { code: "COMPUTER_USE_SURFACE_UNSUPPORTED" });
  }
  let codexPath;
  if (runtime.paths.appPath) {
    for (const suffix of ["codex-cli/CodexCLI.app/Contents/MacOS/codex", "codex"]) {
      const candidate = join(runtime.paths.appPath, "Contents/Resources", suffix);
      try { if ((await stat(candidate)).isFile()) { codexPath = candidate; break; } } catch {}
    }
    if (!codexPath) throw Object.assign(new Error("The selected official application has no bundled tool host."),
      { code: "COMPUTER_USE_APP_SERVER_MISSING" });
  }
  // Sky starts its own app-server on a cold launch. Use the broker's verified
  // CLI there too, even when the desktop app is closed and PATH is minimal.
  const runtimeConfig = join(root, "native-runtime.json");
  await writeFile(runtimeConfig, JSON.stringify({ mcpServers: { cua_repl: {
    command: runtime.paths.nodeReplPath, args: [], env: codexPath ? { ...env, CODEX_CLI_PATH: codexPath } : env
  } } }), { mode: 0o600 });
  await writeFile(join(root, "config.json"), JSON.stringify({ cuaReplConfigPath: runtimeConfig,
    ...(codexPath ? { codexPath } : {}) }), { mode: 0o600 });
  return { ...config, cwd: root, stateRoot: root, env: {
    ...Object.fromEntries(["PATH", "TMPDIR", "LANG", "USER", "LOGNAME"].filter(k => process.env[k]).map(k => [k, process.env[k]])),
    CODEX_COMPUTER_USE_HOME: root
  }, isolatedEnv: true };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

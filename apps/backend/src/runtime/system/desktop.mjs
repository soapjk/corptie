import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { windowsDesktopCatalog, prepareWindowsComputerUse } from "./windowsDesktop.mjs";
import { closeOwnedWindowsWorker } from "./processes.mjs";
const exec = promisify(execFile);

// A desktop app alone is not a callable bridge for the backend's MCP process.
export function desktopRuntime(platform = process.platform) {
  if (platform === "darwin") return { supported: true };
  if (platform === "win32") return { supported: true, preset: windowsDesktopCatalog,
    prepare: prepareWindowsComputerUse, closeWorker: closeOwnedWindowsWorker };
  return { supported: false, message: "此平台尚未接入桌面操作组件。" };
}

// Presence is intentionally separate from readiness: a broken or uninitialized
// installed official app must never silently select a different input engine.
export async function findOfficialComputerUseApp({ home = homedir(), fs = { stat }, search = spotlightApps } = {}) {
  const candidates = ["/Applications/ChatGPT.app", "/Applications/Codex.app",
    join(home, "Applications/ChatGPT.app"), join(home, "Applications/Codex.app")];
  const installed = [];
  for (const path of candidates) {
    try { if ((await fs.stat(path)).isDirectory()) installed.push(path); }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
  }
  for (const path of installed) {
    try { if ((await fs.stat(join(path, "Contents/Resources/cua_node"))).isDirectory()) return { installed: true, appPath: path }; }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
  }
  for (const path of await search()) {
    if (!path.startsWith("/") || !path.endsWith(".app")) continue;
    try { if ((await fs.stat(path)).isDirectory()) return { installed: true, appPath: path }; }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
  }
  return { installed: installed.length > 0, appPath: installed[0] ?? null };
}

let spotlightCache;
async function spotlightApps() {
  if (spotlightCache && Date.now() - spotlightCache.at < 5000) return spotlightCache.paths;
  const { stdout } = await exec("/usr/bin/mdfind", [
    "kMDItemCFBundleIdentifier == 'com.openai.codex' || kMDItemCFBundleIdentifier == 'com.openai.chat'"
  ], { timeout: 3000, maxBuffer: 64 * 1024 });
  const paths = stdout.split("\n").map(x => x.trim()).filter(Boolean).sort();
  spotlightCache = { at: Date.now(), paths };
  return paths;
}

export function officialDesktopFiles(appPath) {
  return [join(appPath, "Contents/Info.plist"),
    join(appPath, "Contents/Resources/cua_node/bin/node_repl"),
    join(appPath, "Contents/Resources/cua_node/bin/node"),
    join(appPath, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    join(appPath, "Contents/Resources/codex"),
    join(homedir(), ".codex/computer-use/Codex Computer Use.app/Contents/Info.plist")];
}

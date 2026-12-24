import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { resolveCorptieRuntimePaths } from "./runtime/corptieCodexRuntime.mjs";
import { bundledProviderCommand } from "./utils/bundledProviderCommands.mjs";
import { captureHostRoots, hostDirectoryPolicy } from "./runtime/windowsHostDirectories.mjs";
import { prepareWindowsWorkspace } from "./runtime/windowsWorkspaceControl.mjs";
import { startWindowsWorkspaceHost } from "./runtime/windowsWorkspaceHost.mjs";
import { configureWorkspaceHost } from "./runtime/system/host.mjs";

const [flag, ...args] = process.argv.slice(2);
const login = args.at(-1) === "--login-codex";
if (login) args.pop();
if (process.platform !== "win32" || process.arch !== "x64" || flag !== "--allow-execution" || !args.length) {
  throw new Error("Use windows-host.ps1 -Action StartWorkspace -AllowExecution -Roots <local NTFS paths>.");
}
const directory = join(userInfo().homedir, "AppData", "Local", "Corptie", "SSHHost");
const roots = await captureHostRoots(args);
const layout = await prepareWindowsWorkspace(directory, roots);
if (login) {
  const binary = bundledProviderCommand("codex-app-server");
  if (!binary) throw new Error("The Windows Codex executable is missing.");
  const { codexHome: home } = resolveCorptieRuntimePaths({ environmentName: layout.environment });
  await mkdir(home, { recursive: true });
  execFileSync(binary, ["-c", 'cli_auth_credentials_store="file"', "login"], {
    stdio: "inherit", env: { ...process.env, CODEX_HOME: home }
  });
}
configureWorkspaceHost({
  directories: hostDirectoryPolicy(roots),
  async start(ports) {
    const listener = await startWindowsWorkspaceHost({ ...ports, directory, roots, environment: layout.environment });
    console.log("Windows SSH workspace ready. Use Ctrl+C to stop.");
    return listener;
  }
});
await import("./server.mjs");

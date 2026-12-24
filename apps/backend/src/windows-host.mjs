import { userInfo } from "node:os";
import { join } from "node:path";
import { manageWindowsHost, serveWindowsHost } from "./runtime/windowsHostProcess.mjs";

// The OpenSSH Subsystem entry fixes the executable, script and mode. Only
// explicit commands on the Windows machine can configure roots or issue codes.
const [action, ...args] = process.argv.slice(2);
if (process.platform !== "win32") throw new Error("This entry point requires native Windows.");
const directory = join(userInfo().homedir, "AppData", "Local", "Corptie", "SSHHost");
if (action === "subsystem" && !args.length) {
  const timeout = setTimeout(() => process.exit(1), 30_000);
  try {
    await serveWindowsHost(directory, process.stdin, process.stdout, () => clearTimeout(timeout));
    process.stdin.pause();
  } catch {
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
  }
} else {
  const scope = action === "enable" ? "directory" : args.shift();
  const request = action === "enable" && args.length ? { action, roots: args }
    : action === "revoke" && args.length === 2 ? { action, gatewayId: args[0], deviceId: args[1] }
    : ["health", "grants", "disable", "invite"].includes(action) && !args.length ? { action } : null;
  if (!request) throw new Error("Invalid local Windows host command.");
  const result = await manageWindowsHost(directory, scope, request, process.env.CORPTIE_ENV || "production");
  if (result.status === 200) console.log(JSON.stringify(result.body, null, 2));
  else {
    console.error(result.detail ?? result.body.code);
    process.exitCode = 1;
  }
}

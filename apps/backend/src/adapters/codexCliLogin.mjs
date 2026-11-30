import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// The official login command prints a complete browser URL on stderr. The
// process writes auth.json only to this disposable, account-owned Home.
export function startCodexCliLogin({ command, env, trustedURL, onExit }) {
  const processGroup = process.platform !== "win32";
  const child = spawn(command, ["-c", 'cli_auth_credentials_store="file"', "login"], {
    env, cwd: env.CODEX_HOME, detached: processGroup, stdio: ["ignore", "ignore", "pipe"]
  });
  const { promise: url, resolve: resolveUrl, reject: rejectUrl } = Promise.withResolvers();
  const lines = createInterface({ input: child.stderr });
  lines.on("line", line => {
    const address = line.trim();
    if (trustedURL(address)) resolveUrl(address);
  });
  const timer = setTimeout(() => rejectUrl(new Error("Login URL unavailable")), 15_000);
  const exited = new Promise(resolve => {
    child.once("error", rejectUrl);
    child.once("close", code => {
      clearTimeout(timer);
      rejectUrl(new Error("Login ended before authorization"));
      onExit(code === 0);
      resolve();
    });
  });
  return { url, async close() {
    clearTimeout(timer);
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      try { process.kill(processGroup ? -child.pid : child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await exited;
  } };
}

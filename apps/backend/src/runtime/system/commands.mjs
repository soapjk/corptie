import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const conditionSandbox = process.platform === "win32" ? null : process.platform === "darwin" ? "macos-readonly" : "resource-limited";

export function runCondition(spec, allowSsh) {
  if (!conditionSandbox) {
    // A POSIX observer must never run as an unrestricted PowerShell command.
    throw Object.assign(new Error("A restricted POSIX condition runner is unavailable on this host."),
      { code: "CONDITION_SANDBOX_UNAVAILABLE" });
  }
  const resourceWrappedScript = [
    "ulimit -t 5",
    "ulimit -f 128",
    spec.script
  ].join("\n");
  const sandboxProfile = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow file-read*)",
    '(allow file-write-data (literal "/dev/null"))',
    allowSsh ? "(allow network-outbound)" : null,
    "(allow sysctl-read)",
    "(allow mach-lookup)"
  ].filter(Boolean).join(" ");
  const command = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/bin/zsh";
  const args = process.platform === "darwin"
    ? ["-p", sandboxProfile, "/bin/zsh", "-f", "-c", resourceWrappedScript]
    : ["-f", "-c", resourceWrappedScript];
  return execute(
    command,
    args,
    {
      cwd: spec.workingDirectory ?? undefined,
      timeout: spec.timeoutSeconds * 1_000,
      maxBuffer: 65_536,
      env: {
        PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
        CORPTIE_SCHEDULED_TASK: "1",
        CORPTIE_AUTOMATION_OBSERVER: "readonly-v1"
      }
    }
  );
}

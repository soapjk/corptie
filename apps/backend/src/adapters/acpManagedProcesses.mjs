import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { environmentForCommand } from "../utils/externalCommand.mjs";

const exec = promisify(execFile);
const collaborationCommand = process.execPath + " " + fileURLToPath(new URL("../mcp/collaborationMcpServer.mjs", import.meta.url));

// Closing an ACP attachment reaps its entire process group. A shell, build,
// or custom MCP must never be silently classified as a managed helper.
export async function managedAcpProcesses({ child, cwd, providerId, executable }, path, execute = exec) {
  const live = () => child.pid && child.exitCode === null && child.signalCode === null && !child.killed;
  if (cwd !== path || !live() || process.platform === "win32") return [];
  const selector = process.platform === "darwin" ? ["-g", String(child.pid)] : ["-ax"];
  let stdout;
  try {
    ({ stdout } = await execute("ps", [...selector, "-ww", "-o", "pid=,ppid=,pgid=,command="],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024, env: environmentForCommand("ps") }));
  } catch {
    // Without a complete group snapshot, keep all candidates visible.
    return [];
  }
  const members = [];
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (match && Number(match[3]) === child.pid) members.push({ pid: Number(match[1]), parent: Number(match[2]), command: match[4] });
  }
  const root = members.find(p => p.pid === child.pid && p.parent === process.pid);
  if (!root || !live()) return [];
  const cli = members.find(p => p.parent === root.pid && executable && isAbsolute(executable) && (
    (providerId === "codex-app-server" && p.command === executable + " app-server") ||
    (providerId === "claude-sdk" && p.command.startsWith(executable + " ") && p.command.includes("--output-format stream-json"))
  ));
  if (members.some(p => p !== root && p !== cli && !(p.command === collaborationCommand &&
      (p.parent === root.pid || p.parent === cli?.pid)))) return [];
  return members.map(p => p.pid);
}

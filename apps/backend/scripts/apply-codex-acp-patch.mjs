import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@agentclientprotocol/codex-acp/package.json");
if (require(manifest).version !== "2.12.1") throw new Error("Review the Codex ACP account patch before changing the adapter version.");
const cwd = dirname(manifest);
function applyPatch(name, packageDirectory = cwd) {
  const input = readFileSync(fileURLToPath(new URL(name, import.meta.url)));
  const options = { cwd: packageDirectory, input, stdio: ["pipe", "pipe", "pipe"] };
  if (process.platform === "win32") {
    // Git for Windows includes patch.exe. Use it directly, without cmd.exe or a shell quoting layer.
    const git = execFileSync("git.exe", ["--exec-path"], { encoding: "utf8" }).trim();
    const patch = join(git, "../../../usr/bin/patch.exe");
    try { execFileSync(patch, ["--binary", "--dry-run", "--batch", "-R", "-f", "-p1"], options); }
    catch { execFileSync(patch, ["--binary", "--batch", "-f", "-p1"], options); }
    return;
  }
  try {
    execFileSync("patch", ["--dry-run", "--batch", "-R", "-f", "-p1"], options);
  } catch {
    execFileSync("patch", ["--batch", "-f", "-p1"], options);
  }
}
if (!readFileSync(join(cwd, "dist/index.js"), "utf8").includes('"corptie-read-quota"')) {
  applyPatch("./codex-acp-2.12.1.patch");
  applyPatch("./codex-acp-quota.patch");
}
applyPatch("./codex-acp-turn-start.patch");
applyPatch("./codex-acp-cancel-commands.patch");
applyPatch("./codex-acp-read-thread.patch");
applyPatch("./codex-acp-async-question.patch");
applyPatch("./codex-acp-startup-account.patch");
applyPatch("./codex-acp-audio.patch");
applyPatch("./codex-acp-fast-mode.patch");
applyPatch("./codex-acp-search-result.patch");

const claudeManifest = require.resolve("@agentclientprotocol/claude-agent-acp/package.json");
if (require(claudeManifest).version !== "0.113.0") throw new Error("Review the Claude prompt UUID patch before changing the adapter version.");
applyPatch("./claude-acp-prompt-uuid.patch", dirname(claudeManifest));

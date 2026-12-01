import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { externalCommandCandidates, resolveExternalCommand } from "./externalCommand.mjs";

const require = createRequire(import.meta.url);

// Resolve from each adapter, since the lockfile can install a different SDK
// at the backend root. Return the executable itself for version fingerprinting.
export function bundledProviderCommand(providerId) {
  try {
    const arch = process.arch;
    const platform = process.platform;
    if (providerId === "claude-sdk") {
      const adapter = createRequire(require.resolve("@agentclientprotocol/claude-agent-acp/package.json"));
      const sdk = createRequire(adapter.resolve("@anthropic-ai/claude-agent-sdk"));
      const musl = platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
      return sdk.resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}${musl ? "-musl" : ""}/claude${platform === "win32" ? ".exe" : ""}`);
    }
    if (providerId !== "codex-app-server") return null;
    const adapter = createRequire(require.resolve("@agentclientprotocol/codex-acp/package.json"));
    const cli = createRequire(adapter.resolve("@openai/codex/package.json"));
    const root = dirname(cli.resolve(`@openai/codex-${platform}-${arch}/package.json`));
    const cpu = { arm64: "aarch64", x64: "x86_64" }[arch];
    const os = { darwin: "apple-darwin", linux: "unknown-linux-musl", win32: "pc-windows-msvc" }[platform];
    const binary = join(root, "vendor", `${cpu}-${os}`, "bin", platform === "win32" ? "codex.exe" : "codex");
    return existsSync(binary) ? binary : null;
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

export function claudeExecutableCandidates() {
  const bundled = bundledProviderCommand("claude-sdk");
  return [...(bundled ? [{ path: bundled, source: "bundled" }] : []),
    ...externalCommandCandidates("claude").map(path => ({ path, source: "cli" }))];
}

export function resolveClaudeCommand() {
  return resolveExternalCommand("claude", { environmentVariables: ["CORPTIE_CLAUDE_PATH"],
    extraCandidates: [bundledProviderCommand("claude-sdk")] });
}

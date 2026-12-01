import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@agentclientprotocol/codex-acp/package.json");
if (require(manifest).version !== "2.12.1") throw new Error("Review the Codex ACP account patch before changing the adapter version.");
const patch = readFileSync(fileURLToPath(new URL("./codex-acp-2.12.1.patch", import.meta.url)));
const options = { cwd: dirname(manifest), input: patch, stdio: ["pipe", "pipe", "pipe"] };
try {
  execFileSync("patch", ["--dry-run", "--batch", "-R", "-f", "-p1"], options);
} catch {
  execFileSync("patch", ["--batch", "-f", "-p1"], options);
}

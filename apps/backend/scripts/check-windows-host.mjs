import { createRequire } from "node:module";
import { bundledProviderCommand } from "../src/utils/bundledProviderCommands.mjs";

if (process.platform !== "win32" || process.arch !== "x64" || !process.versions.node.startsWith("24.")) {
  throw new Error("Expected Windows x64 and Node.js 24.");
}
const require = createRequire(import.meta.url);
const native = require("../native/corptie_native.node");
if (!native.WindowsPathGuard || !native.windowsProcess || !require("node:sqlite").DatabaseSync) {
  throw new Error("Missing native host support. Rebuild the Windows package.");
}
require("node-pty");
require("ws");
require.resolve("@agentclientprotocol/codex-acp/package.json");
if (!bundledProviderCommand("codex-app-server")) throw new Error("Missing bundled Windows Codex executable.");

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { managedAcpProcesses } from "../src/adapters/acpManagedProcesses.mjs";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";

test("owned adapter, CLI and collaboration MCP are recognized only as a verified live group", async () => {
  const child = { pid: 120, exitCode: null, signalCode: null };
  const attachment = { child, cwd: "/target", providerId: "codex-app-server", executable: "/bin/codex" };
  const mcp = fileURLToPath(new URL("../src/mcp/collaborationMcpServer.mjs", import.meta.url));
  const rows = [`120 ${process.pid} 120 adapter`, "121 120 120 /bin/codex app-server",
    `122 121 120 ${process.execPath} ${mcp}`, "201 199 199 /bin/codex app-server"];
  const inspect = path => managedAcpProcesses(attachment, path, async (file, args, options) => {
    assert.equal(file, "ps");
    assert.ok(options.env.PATH.split(":").includes("/bin"));
    return { stdout: rows.join("\n") };
  });
  assert.deepEqual(await inspect("/target"), [120,121,122]);
  assert.deepEqual(await managedAcpProcesses(attachment, "/target", async () => {
    throw Object.assign(new Error("ps missing"), { code: "ENOENT" });
  }), []);
  assert.deepEqual(await inspect("/other"), []);
  rows.push("123 121 120 /usr/bin/vim");
  assert.deepEqual(await inspect("/target"), []);
  rows.pop();
  child.exitCode = 0;
  assert.deepEqual(await inspect("/target"), []);
});

test("Codex and Claude release only the selected idle attachment on confirmed cleanup", async () => {
  for (const runtime of [new CodexProviderRuntime(), new ClaudeAgentManager()]) {
    let closed = 0;
    const conversation = { managedProcesses: async () => [42], close: () => { closed++; } };
    const record = { id: "a", conversation, connection: {}, query: conversation, turnState: "idle" };
    runtime.sessions.set("a", record);
    assert.deepEqual(await runtime.worktreeProcesses("b", { path: "/target" }), []);
    assert.deepEqual(await runtime.worktreeProcesses("a", { path: "/target" }), [42]);
    assert.equal(closed, 0);
    await runtime.worktreeProcesses("a", { path: "/target", release: true });
    assert.equal(closed, 1);
  }
});

test("kernel group lookup recognizes the live child and rejects it after shutdown", { skip: process.platform !== "darwin" }, async () => {
  const { spawnAcpProcess } = await import("../src/adapters/acpProcess.mjs");
  const cwd = process.cwd();
  const fixture = spawnAcpProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { cwd, stdio: "ignore" });
  try {
    await new Promise((resolve, reject) => { fixture.child.once("spawn", resolve); fixture.child.once("error", reject); });
    assert.deepEqual(await managedAcpProcesses({ child: fixture.child, cwd }, cwd), [fixture.child.pid]);
  } finally { await fixture.stop(); }
  assert.deepEqual(await managedAcpProcesses({ child: fixture.child, cwd }, cwd), []);
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { windowsComputerUsePreset, prepareWindowsComputerUse } from "../src/runtime/system/windowsDesktop.mjs";
import { desktopRuntime } from "../src/runtime/system/desktop.mjs";
import { nativeDesktopProtocol } from "../src/mcp/nativeDesktopProtocol.mjs";
import { closeOwnedWindowsWorker } from "../src/runtime/system/processes.mjs";

const pkg = { family: "OpenAI.Codex_2p2nqsd0c76g0", signature: "Store", status: "Ok", session: 1, version: "fixture", root: tmpdir() };
const select = p => windowsComputerUsePreset({ lookup: async () => p });
test("Windows requires the signed registered package in a desktop session", async () => {
  assert.equal(desktopRuntime("win32").supported, true);
  assert.equal((await select(null)).runtime.status, "missing_app");
  for (const fields of [{ family: "Other" }, { signature: "None" }, { status: "Modified" }, { root: "relative" }]) {
    assert.equal((await select({ ...pkg, ...fields })).runtime.status, "invalid_signature");
  }
  assert.equal((await select({ ...pkg, session: 0 })).runtime.status, "requires_desktop");
  assert.equal((await windowsComputerUsePreset({ lookup: async () => { throw Error("denied"); } })).runtime.status, "discovery_failed");
});

test("signed Windows worker pins files, isolates state and does not inherit provider credentials", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "desktop worker ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "app", "resources", "cua_node", "bin");
  const data = { ...pkg, root };
  assert.equal((await select(data)).runtime.status, "missing_runtime");
  for (const name of ["node.exe","node_repl.exe","node_modules/@oai/cua-repl/bin/cua-repl.mjs",
    "node_modules/@oai/sky/bin/windows/codex-computer-use.exe"]) {
    const path = join(bin, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture");
  }
  const preset = await select(data);
  assert.equal(preset.runtime.status, "dependencies_available");
  const env = { SystemRoot: root, OPENAI_API_KEY: "secret", NODE_OPTIONS: "--inspect", CODEX_HOME: "private" };
  const worker = await prepareWindowsComputerUse(preset, root, env);
  const second = await prepareWindowsComputerUse(preset, root, env);
  assert.notEqual(worker.cwd, second.cwd);
  assert.equal(worker.env.CODEX_HOME, worker.stateRoot);
  assert.equal(worker.env.OPENAI_API_KEY, undefined);
  assert.equal(worker.env.NODE_OPTIONS, undefined);
  assert.equal(worker.env.CUA_REPL_ENABLED_SURFACES, "computer");
  assert.equal(worker.desktopRevision, await worker.observeDesktopRevision());
  await writeFile(worker.command, "changed and replaced");
  assert.notEqual(worker.desktopRevision, await worker.observeDesktopRevision());
  await assert.rejects(prepareWindowsComputerUse(preset, root, env), { code: "COMPUTER_USE_RUNTIME_CHANGED" });
});

test("Windows closes its own stdio before waiting for exit", async () => {
  const actions = [];
  const child = { exitCode: null, stdin: { end() { actions.push("eof"); } } };
  await closeOwnedWindowsWorker(child, null, async () => { actions.push("wait"); child.exitCode = 0; }, 50);
  assert.deepEqual(actions, ["eof","wait"]);
});

const options = { executionContext: { logicalSessionId: "test", turnId: "one", providerBindingId: "a" } };
const inspect = { name: "computer_use_status", arguments: { application: "Fusion" }, _meta: { session_id: "forged" } };
test("status has a fixed inventory operation, never discloses inventory, binds a single turn and hides cleanup", async () => {
  const requests = [];
  let inventory = { content: [{ type: "text", text: "private" }, { type: "image", data: "private" }],
    structuredContent: { apps: [{ name: "AUTODESK FUSION" }, { name: "personal" }] } };
  const protocol = nativeDesktopProtocol({
    listTools: async () => ({ tools: ["js","js_reset","turn_ended","other"].map(name => ({ name })) }),
    callTool: async request => { requests.push(request); return inventory; }
  });
  assert.deepEqual((await protocol.listTools()).tools.map(t => t.name), ["js","js_reset","computer_use_status"]);
  await assert.rejects(protocol.callTool(inspect), { code: "MCP_TURN_REQUIRED" });
  await assert.rejects(protocol.callTool({ name: "turn_ended" }, undefined, options));
  await assert.rejects(protocol.callTool({ ...inspect, arguments: { ...inspect.arguments, code: "unsafe" } }, undefined, options));
  assert.equal(requests.length, 0);
  const run = async () => protocol.callTool(inspect, undefined, options);
  assert.deepEqual(await run(), { content: [{ type: "text", text: "APP_LISTED" }], isError: false });
  assert.equal(requests[0].arguments.code, "await cua.getState();");
  assert.equal(requests[0]._meta["x-codex-turn-metadata"].session_id, "test");
  inventory = { content: [{ type: "text", text: "Confidential window" }] };
  assert.equal((await run()).content[0].text, "APP_NAME_NOT_OBSERVED");
  inventory = { content: [{ type: "text", text: "private failure" }], isError: true };
  assert.deepEqual(await run(), { content: [{ type: "text", text: "DESKTOP_INVENTORY_FAILED" }], isError: true });
  await assert.rejects(protocol.callTool(inspect, undefined, { executionContext: { ...options.executionContext, turnId: "two" } }),
    { code: "MCP_INTERACTION_STALE" });
  await protocol.endTurn();
  await protocol.endTurn();
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).name, "turn_ended");
});

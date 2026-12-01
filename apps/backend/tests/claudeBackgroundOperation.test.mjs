import test from "node:test";
import assert from "node:assert/strict";
import { runClaudeBackgroundPrompt } from "../src/adapters/claudeBackgroundOperation.mjs";
import { claudeAcpConnection } from "./helpers/claudeAcpConnection.mjs";

const ports = peer => ({ environment: () => ({}), connect: peer.connect });

test("no-tools background requests carry ACP isolation and close after a result", async () => {
  const peer = claudeAcpConnection();
  const result = await runClaudeBackgroundPrompt({ executionPolicy: "no-tools", prompt: "input", cwd: "/workspace" }, ports(peer));
  assert.deepEqual(result, { text: "Done" });
  assert.equal(peer.connections[0].closed, true);
  const params = peer.calls.find(call => call.method === "session/new").params;
  const options = params._meta.claudeCode.options;
  assert.equal(options.persistSession, false);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(params.mcpServers, []);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(peer.connections[0].options.onPermission({}), { outcome: { outcome: "cancelled" } });
});

test("failed ACP prompt closes the operation and redacts configured credentials", async () => {
  const peer = claudeAcpConnection({ prompt: () => { throw new Error("failure synthetic-private-key"); } });
  await assert.rejects(runClaudeBackgroundPrompt({}, {
    connect: peer.connect, environment: () => ({ ANTHROPIC_API_KEY: "synthetic-private-key" })
  }), error => !error.message.includes("synthetic-private-key"));
  assert.equal(peer.connections[0].closed, true);
});

test("unsupported permissions and an already-aborted request never launch ACP", async () => {
  const options = { environment: () => ({}), connect: () => assert.fail("must not launch") };
  await assert.rejects(runClaudeBackgroundPrompt({ executionPolicy: "no-tools", permissionProfile: "workspace-write" }, options), { code: "CAPABILITY_UNSUPPORTED" });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runClaudeBackgroundPrompt({ signal: controller.signal }, options));
});

test("deadline preserves BACKGROUND_TIMEOUT and releases the ACP operation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const peer = claudeAcpConnection({ prompt: ({ options }) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    started();
  }) });
  const result = runClaudeBackgroundPrompt({ timeoutMs: 120000, executionPolicy: "no-tools" }, ports(peer));
  const rejected = assert.rejects(result, { code: "BACKGROUND_TIMEOUT", phase: "wait_completion", timeoutMs: 120000 });
  await ready;
  t.mock.timers.tick(120000);
  await rejected;
  assert.equal(peer.connections[0].closed, true);
});

test("explicit cancellation preserves the caller reason and closes ACP", async () => {
  const controller = new AbortController();
  const reason = Object.assign(new Error("Stopped"), { code: "BACKGROUND_CANCELLED" });
  const peer = claudeAcpConnection({ prompt: () => { controller.abort(reason); throw new Error("ACP aborted"); } });
  await assert.rejects(runClaudeBackgroundPrompt({ signal: controller.signal }, ports(peer)), error => error === reason);
  assert.equal(peer.connections[0].closed, true);
});

test("background reply updates use the provider-neutral text callback", async () => {
  const updates = [];
  const peer = claudeAcpConnection({ prompt: ({ emit }) => {
    for (const text of ["reply", " done"]) emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return { stopReason: "end_turn" };
  } });
  const result = await runClaudeBackgroundPrompt({ executionPolicy: "no-tools", prompt: "hello", onText: text => updates.push(text) }, ports(peer));
  assert.deepEqual(updates, ["reply", "reply done"]);
  assert.equal(result.text, "reply done");
});

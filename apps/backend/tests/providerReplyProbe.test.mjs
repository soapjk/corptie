import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createClaudeReplyProbe, createOpenClackyReplyProbe, runProbeProcess } from "../src/agent-provider/providers/providerReplyProbe.mjs";

const cases = [
  ["OpenClacky", createOpenClackyReplyProbe, [{ type: "assistant_message", content: "CORPTIE_OK" }, { type: "complete" }]]
];
for (const [name, create, events] of cases) {
  test(`${name}: protocol reply proves availability and temporary directory is cleaned up`, async () => {
    let cwd;
    const probe = create({ execute: async (path, args, options) => {
      assert.equal(path, "/custom path/binary");
      assert.ok(args.some(arg => arg.includes("CORPTIE_OK")));
      cwd = options.cwd;
      assert.ok(!cwd.includes("worktree"));
      await access(cwd);
      return events.map(e => JSON.stringify(e)).join("\n");
    } });
    assert.deepEqual(await probe("/custom path/binary"), { ok: true });
    await assert.rejects(access(cwd));
  });
  test(`${name}: exit success/help/user echo/empty output does not pass`, async () => {
    for (const output of ["", "version 1.2.3", "CORPTIE_OK", '{"type":"user","content":"CORPTIE_OK"}']) {
      await assert.rejects(create({ execute: async () => output })("/bin/provider"));
    }
  });
  test(`${name}: timeout and process failure do not leak raw diagnostics`, async () => {
    const failure = Object.assign(new Error("secret-api-key"), { code: "PROBE_PROCESS_FAILED" });
    await assert.rejects(create({ execute: async () => { throw failure; } })("/bin/provider"), e => !e.message.includes("secret"));
    failure.code = "PROBE_TIMEOUT";
    await assert.rejects(create({ execute: async () => { throw failure; } })("/bin/provider"), /超时/);
  });
}

test("Claude checks the selected command, account environment and model using a no-tools ACP prompt", async () => {
  let cwd;
  const probe = createClaudeReplyProbe({ environment: async () => ({ CLAUDE_CONFIG_DIR: "/account" }),
    runPrompt: async (input, options) => {
      assert.equal(options.environment().CLAUDE_CONFIG_DIR, "/account");
      assert.equal(options.executable(), "/chosen/claude");
      assert.equal(input.model, "selected");
      assert.equal(input.executionPolicy, "no-tools");
      cwd = input.cwd;
      await access(cwd);
      return { text: "Hello" };
    } });
  assert.deepEqual(await probe("/chosen/claude", { model: "selected" }), { ok: true, effectiveModel: "selected" });
  await assert.rejects(access(cwd));
  const empty = createClaudeReplyProbe({ environment: () => ({}), runPrompt: async () => ({ text: "  " }) });
  await assert.rejects(empty("/chosen/claude"), /有效回复/);
});

test("subprocess timeout and cancellation terminate the probe", async () => {
  const options = { cwd: "/tmp", env: process.env, timeoutMs: 50 };
  await assert.rejects(runProbeProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], options), { code: "PROBE_TIMEOUT" });
  const controller = new AbortController();
  const pending = runProbeProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { ...options, timeoutMs: 5000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { code: "PROBE_CANCELLED" });
});

for (const [name, create, events] of cases) {
  test(`${name}: ordinary non-token assistant text passes, whitespace does not`, async () => {
    const output = JSON.stringify(events).replaceAll('CORPTIE_OK', 'Hello, connection is working.');
    const rows = JSON.parse(output);
    assert.deepEqual(await create({ execute: async () => rows.map(row => JSON.stringify(row)).join('\n') })('/provider'), { ok: true });
    await assert.rejects(create({ execute: async () => rows.map(row => JSON.stringify(row).replaceAll('Hello, connection is working.', '   ')).join('\n') })('/provider'));
  });
}

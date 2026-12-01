import assert from "node:assert/strict";
import test from "node:test";
import { openAcpSession } from "../src/adapters/acpSession.mjs";

test("restoration and extensions follow each adapter's initialization response", async () => {
  const calls = [];
  const connection = {
    handshake: { agentCapabilities: { loadSession: true } },
    agent: {
      request: async (method, params) => {
        calls.push([method, params]);
        return method === "session/fork" ? { sessionId: "forked" } : {};
      },
      notify: async (method, params) => calls.push([method, params])
    }
  };
  const input = { cwd: "/workspace", sessionId: "existing" };
  const restored = await openAcpSession(connection, input);
  assert.equal(restored.id, input.sessionId);
  assert.equal(calls[0][0], "session/load");
  await assert.rejects(openAcpSession(connection, { ...input, fork: true }), { code: "CAPABILITY_UNSUPPORTED" });
  assert.throws(() => restored.steer([]), { code: "CAPABILITY_UNSUPPORTED" });
  connection.handshake.agentCapabilities.sessionCapabilities = { resume: {}, fork: {} };
  connection.handshake._meta = { steering: { supported: true } };
  await openAcpSession(connection, input);
  assert.equal(calls.at(-1)[0], "session/resume");
  const fork = await openAcpSession(connection, { ...input, fork: true });
  assert.equal(fork.id, "forked");
  const prompt = [{ type: "text", text: "update" }];
  await fork.steer(prompt);
  assert.deepEqual(calls.at(-1), ["_session/steering", { sessionId: "forked", prompt,
    _meta: { steering: { idleBehavior: "promptRequired" } } }]);
  await fork.cancel();
  assert.deepEqual(calls.at(-1), ["session/cancel", { sessionId: "forked" }]);
});

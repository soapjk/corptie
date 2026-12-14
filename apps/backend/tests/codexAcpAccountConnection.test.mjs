import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectAcpAgent } from "../src/adapters/acpConnection.mjs";

// Exercise the installed ACP package, its stdio handshake, and the private
// credential channel. The fake app-server represents the protocol boundary.
test("cold ACP attachment authenticates in the history home and refreshes the same selected account", async t => {
  const home = await mkdtemp(join(tmpdir(), "corptie-acp-account-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const executable = join(home, "app-server.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const result = (id, value) => send({ id, result: value });
let login;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  if (request.method === "initialize") {
    assert.ok(process.argv.includes('cli_auth_credentials_store="ephemeral"'));
    assert.equal(process.env.CODEX_HOME, process.env.EXPECTED_HISTORY);
    assert.equal(process.env.APP_SERVER_LOGS, undefined);
    result(request.id, { codexHome: process.env.CODEX_HOME, userAgent: "fixture" });
  } else if (request.method === "account/login/start") {
    assert.equal(request.params.chatgptAccountId, "B");
    assert.equal(request.params.accessToken, "initial");
    login = request.id;
    send({ id: "refresh", method: "account/chatgptAuthTokens/refresh", params: { previousAccountId: "B" } });
  } else if (request.id === "refresh") {
    assert.equal(request.result.accessToken, "renewed");
    assert.equal(request.result.chatgptAccountId, "B");
    send({ id: "gateway", method: "item/tool/call", params: { tool: "corptie_tool_call" } });
  } else if (request.id === "gateway") {
    assert.equal(request.result.success, false);
    assert.match(request.result.contentItems[0].text, /GATEWAY_MCP_REQUIRED/);
    result(login, { type: "chatgptAuthTokens" });
  } else if (request.method === "account/read") {
    result(request.id, { account: { type: "chatgpt", email: "b@example.test", planType: "plus" }, requiresOpenaiAuth: true });
  } else result(request.id, { data: [] });
}
`);
  await chmod(executable, 0o700);
  const requests = [];
  const connection = await connectAcpAgent({ providerId: "codex-app-server", executable, cwd: home,
    env: { PATH: process.env.PATH, CODEX_HOME: home, EXPECTED_HISTORY: home, APP_SERVER_LOGS: home },
    executionAuthentication: async refresh => {
      requests.push(refresh);
      return { type: "chatgptAuthTokens", chatgptAccountId: "B", accessToken: refresh ? "renewed" : "initial" };
    }, onUpdate() {} });
  try {
    assert.deepEqual(requests, [null, { previousAccountId: "B" }]);
  } finally { await connection.close(); }
});

test("session/new joins the initial account lookup, keeps the login check and never caches it", async t => {
  const home = await mkdtemp(join(tmpdir(), "corptie-acp-lookup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const executable = join(home, "app-server.mjs");
  const log = join(home, "requests");
  await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = value => console.log(JSON.stringify({ jsonrpc: "2.0", id, result: value }));
  appendFileSync(process.env.LOG, method + "\\n");
  if (method === "initialize") result({ codexHome: process.env.CODEX_HOME, userAgent: "fixture" });
  else if (method === "config/read") result({ config: { model_provider: "openai" } });
  else if (method === "account/read") {
    if (params.refreshToken) process.exit(1);
    setTimeout(() => result({ account: null, requiresOpenaiAuth: true }), 150);
  } else result({ data: [] });
}
`, { mode: 0o700 });
  const connection = await connectAcpAgent({ providerId: "codex-app-server", executable, cwd: home,
    env: { PATH: process.env.PATH, CODEX_HOME: home, LOG: log }, onUpdate() {} });
  try {
    for (const count of [1, 2]) {
      await assert.rejects(connection.agent.request("session/new", { cwd: home, mcpServers: [] }), { code: -32000 });
      const calls = (await readFile(log, "utf8")).split("\n");
      assert.equal(calls.filter(method => method === "account/read").length, count);
      assert.ok(!calls.includes("thread/start"));
    }
  } finally { await connection.close(); }
});

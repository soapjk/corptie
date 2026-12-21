import { claudeAcpConnection } from "./helpers/claudeAcpConnection.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";
import { readClaudeTurnsForReconciliation, recoverClaudeSessionIdentity } from "../src/adapters/claudeSessionIdentity.mjs";

test("Claude persists native identity at init and resumes exact identity after manager restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-restart-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  try {
    await store.initialize();
    store.upsertSession({ id: "pty:one", title: "Recovery", sessionKind: "assistantChat", provider: "claude-sdk",
      status: "cancelled", external: { provider: "claude-sdk", sessionId: "one", cwd: dir } });
    const first = new ClaudeAgentManager({ store, connect: claudeAcpConnection({ id: "native-one" }).connect });
    first.start({ id: "one", cwd: dir });
    await first.ensureQueryStarted(first.get("one"));
    await first.close();
    assert.equal(store.getSession("pty:one").external.agentSessionId, "native-one");
    const peer = claudeAcpConnection();
    const restarted = new ClaudeAgentManager({ store, connect: peer.connect });
    await restarted.reconnect("one", { startQuery: false });
    assert.equal(restarted.get("one").currentTurnId, null);
    await restarted.probeBinding("one");
    assert.equal(peer.calls.find(call => call.method === "session/resume").params.sessionId, "native-one");
    await restarted.close();
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("routine Session projection updates preserve Claude's native resume identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-identity-projection-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  try {
    await store.initialize();
    store.upsertSession({ id: "pty:projection", title: "Projection", sessionKind: "assistantChat",
      provider: "claude-sdk", status: "complete", external: { provider: "claude-sdk", sessionId: "projection", cwd: dir } });
    const manager = new ClaudeAgentManager({ store, connect: claudeAcpConnection({ id: "native-projection" }).connect });
    manager.start({ id: "projection", cwd: dir });
    await manager.ensureQueryStarted(manager.get("projection"));
    await manager.close();
    const stored = store.getSession("pty:projection");
    assert.equal(stored.external.agentSessionId, "native-projection");
    store.upsertSession({ ...stored, summary: "Updated after a Provider event" });
    assert.equal(store.getSession("pty:projection").external.agentSessionId, "native-projection");
    const restarted = new ClaudeAgentManager({ store });
    await restarted.reconnect("projection", { startQuery: false });
    assert.equal(restarted.get("projection").agentSessionId, "native-projection");
    store.upsertSession({ ...store.getSession("pty:projection"),
      external: { ...store.getSession("pty:projection").external, agentSessionId: null } });
    assert.equal(store.getSession("pty:projection").external.agentSessionId, null);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("legacy repair requires exact cwd and Session evidence and rejects ambiguity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-identity-"));
  try {
    const cwd = await realpath(dir);
    const project = join(dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const input = { configDirectory: dir, cwd, logicalSessionId: "logical:one" };
    const row = { type: "user", cwd, sessionId: "native-one", message: {
      content: '<corptie_direct_user_message_evidence logical_session_id="logical:one" event_id="test">'
    } };
    await writeFile(join(project, "native-one.jsonl"), JSON.stringify(row));
    assert.equal(await recoverClaudeSessionIdentity(input), "native-one");
    assert.equal(await recoverClaudeSessionIdentity({ ...input, logicalSessionId: "logical:other" }), null);
    assert.equal(await recoverClaudeSessionIdentity({ ...input, configDirectory: null }), null);
    await writeFile(join(project, "native-two.jsonl"), JSON.stringify({ ...row, sessionId: "native-two" }));
    assert.equal(await recoverClaudeSessionIdentity(input), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("missing native identity with prior messages must not silently start fresh", async () => {
  const manager = new ClaudeAgentManager({ environment: () => ({}), store: {
    getSession: id => id === "pty:old" ? { id, external: { provider: "claude-sdk" } } : null,
    getItems: () => [{ type: "agentMessage", text: "history" }]
  }, query: () => assert.fail("must not launch a fresh query") });
  await assert.rejects(manager.reconnect("old"), { code: "PROVIDER_SESSION_UNAVAILABLE" });
});

test("legacy identity recovery streams transcripts larger than 32 MiB and still rejects ambiguity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-large-identity-"));
  try {
    const cwd = await realpath(dir);
    const project = join(dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const input = { configDirectory: dir, cwd, logicalSessionId: "logical:large" };
    const row = { type: "user", cwd, sessionId: "native-large", message: {
      content: [{ type: "text", text: '<corptie_direct_user_message_evidence logical_session_id="logical:large" event_id="test">' }]
    } };
    const padding = (JSON.stringify({ type: "assistant", text: "x".repeat(65536) }) + "\n").repeat(513);
    await writeFile(join(project, "native-large.jsonl"), padding + JSON.stringify(row));
    assert.equal(await recoverClaudeSessionIdentity(input), "native-large");
    assert.equal(await recoverClaudeSessionIdentity({ ...input, logicalSessionId: "logical:other" }), null);
    await writeFile(join(project, "native-other.jsonl"), JSON.stringify({ ...row, sessionId: "native-other" }));
    assert.equal(await recoverClaudeSessionIdentity(input), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("legacy identity recovery finds evidence after more than 64 Provider transcripts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-many-identities-"));
  try {
    const cwd = await realpath(dir);
    const project = join(dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    for (let index = 0; index < 65; index++) {
      await writeFile(join(project, `native-${index}.jsonl`), JSON.stringify({ type: "user", cwd,
        sessionId: `native-${index}`, message: { content: index === 64
          ? '<corptie_direct_user_message_evidence logical_session_id="logical:many" event_id="test">'
          : "unrelated" } }));
    }
    assert.equal(await recoverClaudeSessionIdentity({ configDirectory: dir, cwd,
      logicalSessionId: "logical:many" }), "native-64");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a cold Claude return resumes the saved native identity from its superseded binding", async () => {
  const manager = new ClaudeAgentManager({ store: {
    readClaudeStoredSession: () => null,
    getItems: () => [],
    getLogicalSessionByLegacySessionId: () => ({ activeBinding: { bindingId: "other-provider" } }),
    hasSessionTurnForBinding: (_sessionId, bindingId) => {
      assert.equal(bindingId, "previous-claude");
      return true;
    }
  } });
  await manager.reconnect("claude-route", {
    startQuery: false,
    bindingId: "previous-claude",
    storedSession: { id: "logical-session", external: { provider: "claude-sdk", agentSessionId: "sdk-native" } }
  });
  assert.equal(manager.get("claude-route").agentSessionId, "sdk-native");
});


test("Claude history keeps prompt UUIDs and traces replies through tool results", async t => {
  const dir = await mkdtemp(join(tmpdir(), "claude-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = await realpath(dir);
  const project = join(dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(project, { recursive: true });
  const rows = [
    { type: "user", uuid: "u", message: { content: "[[CORPTIE_CONTEXT_V1:3]]ctxhello" } },
    { type: "assistant", uuid: "a", parentUuid: "u", message: { content: [{ type: "tool_use" }] } },
    { type: "user", uuid: "r", parentUuid: "a", message: { content: [{ type: "tool_result" }] } },
    { type: "assistant", uuid: "f", parentUuid: "r", message: { content: "done", stop_reason: "end_turn" } },
    { type: "assistant", uuid: "other", parentUuid: "u", isSidechain: true, message: { content: "nested" } }
  ];
  await writeFile(join(project, "native.jsonl"), rows.map(row => JSON.stringify({ cwd, sessionId: "native", ...row })).join("\n"));
  const input = { configDirectory: dir, cwd, sessionId: "native" };
  const first = await readClaudeTurnsForReconciliation(input);
  assert.deepEqual(await readClaudeTurnsForReconciliation(input), first);
  assert.deepEqual(first.items.map(item => [item.id, item.turnId, item.text, item.turnStatus]),
    [["u", "u", "hello", "inProgress"], ["f", "u", "done", "completed"]]);
});

test("Claude deletion handles a removed worktree but never guesses between transcripts", async t => {
  const configDirectory = await realpath(await mkdtemp(join(tmpdir(), "claude-delete-")));
  t.after(() => rm(configDirectory, {recursive:true,force:true}));
  const cwd = join(configDirectory, "removed");
  const project = join(configDirectory, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0,100));
  const calls = [];
  const manager = new ClaudeAgentManager({ environment: () => ({CLAUDE_CONFIG_DIR:configDirectory}),
    connect: async options => ({ close(){}, agent:{ request: async (method, args) => calls.push([options.cwd, method, args.sessionId]) } }) });
  const reference = {hadConversation:true, logicalSessionId:"logical:one", metadata:{session:{external:{cwd}}}};
  await assert.rejects(manager.delete("one", reference), {code:"ENOENT"});
  await mkdir(project,{recursive:true});
  assert.equal(await manager.delete("one", reference), true);
  const write = id => writeFile(join(project, id+".jsonl"), JSON.stringify({type:"user",sessionId:id,cwd,
    message:{content:'<corptie_direct_user_message_evidence logical_session_id="logical:one" event_id="test">'}}));
  await write("native-one");
  await manager.delete("one", reference);
  await write("native-two");
  await assert.rejects(manager.delete("one", reference), {code:"CLAUDE_TRANSCRIPT_ID_MISSING"});
  assert.deepEqual(calls, [[configDirectory,"session/delete","native-one"]]);
});

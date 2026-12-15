import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { sha256, voiceWave } from "./helpers/voiceClip.mjs";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";
import { conversationMessageContent, normalizeConversationMessage } from "../src/application/conversationMessage.mjs";
import { inspectVoiceClip, readVoiceClip, voiceLabel } from "../src/application/voiceClip.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { acpPromptContent } from "../src/adapters/acpConversation.mjs";
import { acpModelCatalog, createProviderModelCatalogLoaders } from "../src/adapters/providerModelCatalogLoaders.mjs";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { withSessionActions } from "../src/agent-provider/sessionActions.mjs";
import { createCodexAcpProvider } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createOpenClackyProvider } from "../src/agent-provider/providers/openClackyProvider.mjs";
import { createAntigravityProvider } from "../src/agent-provider/providers/antigravityProvider.mjs";

const model = "voice-test";
const target = data => ({ model, sha256: sha256(data) });
const ref = { sessionId: "session-test", logicalSessionId: "logical-test" };

test("only providers that can deliver native audio advertise recording", () => {
  const canSend = provider => withSessionActions({}, provider).capabilities.canSendAudio;
  assert.equal(canSend(createCodexAcpProvider({})), true);
  for (const provider of [createClaudeAcpProvider({}), createOpenClackyProvider({}), createAntigravityProvider()]) {
    assert.equal(canSend(provider), false);
  }
});

test("clip length, format, digest and metadata are verified before admission", () => {
  for (const [samples, label] of [[6000, "🎙 0:01"], [24001, "🎙 0:02"], [720000, "🎙 0:30"]]) {
    const data = voiceWave(samples);
    const clip = inspectVoiceClip(data, target(data));
    assert.equal(voiceLabel(clip), label);
    const message = normalizeConversationMessage({ audio: { ...clip, absolutePath: "/ignored" } });
    assert.deepEqual(message, { text: label, images: [], audio: [clip] });
    assert.deepEqual(normalizeConversationMessage(message), message);
    const content = conversationMessageContent(message);
    assert.deepEqual(normalizeConversationMessage({ content }), message);
    assert.deepEqual(normalizeConversationMessage({ content: [...content, ...content] }).audio, [clip, clip]);
    assert.throws(() => normalizeConversationMessage({ content: Array(9).fill(content[0]) }), { code: "INVALID_AUDIO" });
    assert.throws(() => normalizeConversationMessage({ audio: [clip, { ...clip, model: "other" }] }), { code: "INVALID_AUDIO" });
    assert.throws(() => normalizeConversationMessage({ audio: [] }), { code: "INVALID_AUDIO" });
  }
  const bad = voiceWave();
  bad.writeUInt32LE(48_000, 24);
  for (const bytes of [voiceWave(5999), voiceWave(720001), bad, voiceWave().subarray(0, 50)]) {
    assert.throws(() => inspectVoiceClip(bytes, target(bytes)), { code: "INVALID_AUDIO" });
  }
  assert.throws(() => inspectVoiceClip(voiceWave(), target(bad)), { code: "INVALID_AUDIO" });
});

async function capture(t) {
  const home = await mkdtemp(join(tmpdir(), "corptie-voice-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const resources = new ChatResourceService({ environmentRoot: home });
  await resources.initialize();
  const data = voiceWave();
  const clip = await resources.importAudio(ref, data, target(data));
  const audio = await resources.resolveAudio(ref, clip);
  return { home, resources, data, audio, clip };
}

test("voice history never exposes file identifiers or infers audio from the text", async t => {
  const { clip } = await capture(t);
  const item = { type: "userMessage", id: "m", text: voiceLabel(clip) };
  const stored = { ...item, rawMetadataJSON: JSON.stringify({ audio: clip }) };
  assert.deepEqual(publicClientMessage(stored).audio, [{ sampleCount: clip.sampleCount }]);
  const mixed = { ...stored, text: "Compare them", rawMetadataJSON: JSON.stringify({ audio: [clip, clip] }) };
  assert.equal(publicClientMessage(mixed).text, mixed.text);
  assert.equal(publicClientMessage(mixed).audio.length, 2);
  for (const invalid of [
    item, { ...stored, type: "agentMessage" }, { ...stored, withdrawnMessage: {} },
    { ...stored, deleted: true }, { ...stored, rawMetadataJSON: '{"audio":' },
    { ...stored, rawMetadataJSON: JSON.stringify({ audio: { ...clip, sampleCount: 1 } }) }
  ]) assert.equal(publicClientMessage(invalid).audio, undefined);
});

test("playback requires the owning Session, a live message and an intact recording", async t => {
  const { resources, data, clip, audio } = await capture(t);
  const item = { id: "m", type: "userMessage", rawMetadataJSON: JSON.stringify({ audio: clip }) };
  let current = item, withdrawOnRead = false, reads = 0;
  const store = {
    initializeReliableMessageSchema: async () => {},
    getSession: () => ({}),
    getSessionItem: (id, messageId) => id === ref.sessionId && messageId === item.id ? current : null
  };
  const api = new ClientSessionAPI({ store, messageStore: store, imageUploads: {}, audio: {
    available: () => false,
    read: async (id, value) => {
      reads++;
      const original = await readVoiceClip(await resources.resolveAudio(ref, value));
      if (withdrawOnRead) current = { ...item, withdrawnMessage: {} };
      return original;
    }
  } });
  const play = (id = ref.sessionId, query = "itemId=m") => api.voice({}, id, new URLSearchParams(query));
  const missing = { code: "AUDIO_NOT_AVAILABLE" };
  await assert.rejects(play("another"), missing);
  for (const query of ["", "itemId=other", "itemId=m&path=bad", "itemId=m&itemId=n", "itemId=m&index=1",
      "itemId=m&index=-1", "itemId=m&index=00", "itemId=m&index=0&index=0"]) {
    await assert.rejects(play(ref.sessionId, query), missing);
  }
  assert.equal(reads, 0);
  assert.deepEqual(await play(), data);
  withdrawOnRead = true;
  await assert.rejects(play(), missing);
  await assert.rejects(play(), missing);
  current = null;
  await assert.rejects(play(), missing);
  assert.equal(reads, 2);
  current = item;
  const corrupt = Buffer.from(data);
  corrupt[44] ^= 1;
  await writeFile(audio.absolutePath, corrupt);
  await assert.rejects(play(), missing);
});

test("a retry reuses the verified clip and another Session cannot resolve it", async t => {
  const { resources, data, audio, clip } = await capture(t);
  assert.deepEqual(await resources.importAudio(ref, data, target(data)), clip);
  await assert.rejects(resources.resolveAudio({ sessionId: "someone-else" }, clip), { code: "INVALID_AUDIO" });
  const blocks = await acpPromptContent(voiceLabel(clip), [], audio);
  assert.deepEqual(blocks, [{ type: "audio", mimeType: "audio/wav", data: data.toString("base64") }]);
  const changed = Buffer.from(data);
  changed[100] ^= 1;
  await writeFile(audio.absolutePath, changed);
  await assert.rejects(acpPromptContent("context", [], audio), { code: "INVALID_AUDIO", dispatchState: "not_sent" });
});

// Use the actual installed ACP process. Only the next hop (app-server) is
// synthetic, so a dependency upgrade that drops audio fails at turn/start.
test("Codex ACP exposes model-specific audio and sends the original WAV in turn/start", { timeout: 20000 }, async t => {
  const { home, data, audio } = await capture(t);
  const command = join(home, "app-server.mjs");
  await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const thread = { id: "native-voice", cwd: process.cwd(), turns: [], status: { type: "idle" } };
const model = { id: "voice-test", model: "voice-test", displayName: "Voice", description: "Synthetic",
  isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "default" }],
  defaultReasoningEffort: "medium", inputModalities: ["text", "audio"], additionalSpeedTiers: [], serviceTiers: [] };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = { data: [], nextCursor: null };
  if (method === "initialize") result = { codexHome: process.env.CODEX_HOME, userAgent: "fixture" };
  if (method === "account/read") result = { account: { type: "apiKey" }, requiresOpenaiAuth: false };
  if (method === "config/read") result = { config: { model: model.id }, origins: {}, layers: [] };
  if (method === "model/list") result.data = [model, { ...model, id: "text-test", model: "text-test", isDefault: false, inputModalities: ["text"] }];
  if (method === "thread/start") result = { thread, model: model.id, modelProvider: "openai", reasoningEffort: "medium" };
  if (method === "turn/start") {
    writeFileSync(process.env.CODEX_HOME + "/captured", JSON.stringify(params.input));
    const turn = { id: "native-turn", status: "inProgress", items: [], error: null };
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId: thread.id, turn } });
    send({ method: "turn/completed", params: { threadId: thread.id, turn: { ...turn, status: "completed" } } });
    continue;
  }
  send({ id, result });
}
`, { mode: 0o700 });
  const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: home, APP_SERVER_LOGS: home };
  const { loadCodexModels } = createProviderModelCatalogLoaders({
    defaultWorkspacePath: () => home, codexCommand: () => command, codexEnvironment: () => env
  });
  const options = await loadCodexModels();
  assert.equal(options.models.find(m => m.id === model)?.audioInput, true);
  const runtime = new CodexProviderRuntime({ command, env });
  try {
    const { thread } = await runtime.startThread({ cwd: home });
    const session = runtime.sessions.get(thread.id);
    assert.equal(session.connection.handshake.agentCapabilities.promptCapabilities.audio, true);
    const catalog = acpModelCatalog(session.conversation.setup);
    assert.equal(catalog.models.find(m => m.id === model)?.audioInput, true);
    assert.equal(catalog.models.find(m => m.id === "text-test")?.audioInput, undefined);
    const message = { text: voiceLabel(audio), images: [], audio };
    await assert.rejects(runtime.startTurn(thread.id, message, { model: "text-test" }), { code: "AUDIO_INPUT_UNSUPPORTED" });
    await runtime.startTurn(thread.id, message, { model });
    const input = JSON.parse(await readFile(join(home, "captured"), "utf8"));
    assert.equal(input.length, 1);
    assert.equal(input[0].type, "audio");
    assert.ok(input[0].url === "data:audio/wav;base64," + data.toString("base64"));
    await assert.rejects(readFile(join(home, "app-server.log")), { code: "ENOENT" });
  } finally { await runtime.close(); }
});

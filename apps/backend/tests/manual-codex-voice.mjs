// Opt in with "node tests/manual-codex-voice.mjs" on macOS. Use a real
// app-server with a temporary model catalog and a loopback-only backend.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpModelCatalog } from "../src/adapters/providerModelCatalogLoaders.mjs";
import { inspectVoiceClip } from "../src/application/voiceClip.mjs";
import { codexAcpLoopback } from "./helpers/codexAcpLoopback.mjs";
import { sha256, voiceWave } from "./helpers/voiceClip.mjs";

const root = await mkdtemp(join(tmpdir(), "corptie-voice-probe-"));
const cwd = join(root, "workspace");
const home = join(root, "runtime");
const model = "fixture-voice";
const data = [voiceWave(24_000 * 30), voiceWave(12_000)];
const audio = data.map((bytes, i) => ({ ...inspectVoiceClip(bytes, { model, sha256: sha256(bytes) }),
  absolutePath: join(root, "fixture-" + i + ".wav") }));
const caption = "Compare these two recordings.";
const delivered = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const messages = body.input.filter(item => item.role === "user" && Array.isArray(item.content)
      && item.content.some(part => part.type === "input_audio"));
    delivered.resolve({ model: body.model, messages });
    const item = { id: "msg_voice", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "received", annotations: [] }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: "resp_voice", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_voice", status: "completed", output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
    ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    res.end();
  } catch (error) { delivered.reject(error); res.writeHead(400).end(); }
});

let client, timeout;
try {
  await mkdir(home);
  await mkdir(cwd);
  for (const [index, clip] of audio.entries()) await writeFile(clip.absolutePath, data[index]);
  const catalog = join(home, "fixture-models.json");
  await writeFile(catalog, JSON.stringify({ models: [{
    slug: model, display_name: "Voice fixture", visibility: "list", supported_in_api: true,
    base_instructions: "Local voice transport fixture. Reply with received.",
    priority: 1, input_modalities: ["text", "audio"], shell_type: "unified_exec",
    supported_reasoning_levels: [{ effort: "medium", description: "Default" }], default_reasoning_level: "medium",
    support_verbosity: false, truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: []
  }] }));
  await writeFile(join(home, "config.toml"), "model_catalog_json = " + JSON.stringify(catalog) + "\nmodel = " + JSON.stringify(model) + "\n");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  client = await codexAcpLoopback(root, home, server.address().port, model);
  const { thread } = await client.startThread({ cwd, model, sandbox: "read-only" });
  const session = client.sessions.get(thread.id);
  assert.equal(acpModelCatalog(session.conversation.setup).models.find(entry => entry.id === model)?.audioInput, true);
  const submitted = client.startTurn(thread.id, { text: caption, images: [], audio }, { model });
  const [received] = await Promise.race([
    Promise.all([delivered.promise, submitted]),
    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("No audio delivered")), 30000); })
  ]);
  assert.equal(received.model, model);
  assert.equal(received.messages.length, 1);
  const parts = received.messages[0].content;
  const clips = parts.filter(part => part.type === "input_audio");
  assert.equal(clips.length, data.length);
  for (const [i, bytes] of data.entries()) assert.ok(clips[i].audio_url === "data:audio/wav;base64," + bytes.toString("base64"));
  assert.ok(parts.some(part => part.type === "input_text" && part.text === caption));
  console.log("Verified two ordered WAVs and one caption in a single Codex app-server user message");
} finally {
  clearTimeout(timeout);
  await client?.close();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}

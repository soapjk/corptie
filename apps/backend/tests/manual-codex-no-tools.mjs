// Explicitly opt-in, synthetic, loopback-only protocol inspection. No real login
// or product data is read. macOS Seatbelt prevents Internet access by the child.
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { codexAcpLoopback } from "./helpers/codexAcpLoopback.mjs";
import { TASK_SUMMARY_OUTPUT_SCHEMA, validateTaskSummaryOutput } from "../src/application/taskSummaryContract.mjs";

const summary = { focus: "Synthetic task", progress: "Synthetic progress", intervention: "insufficient_evidence", disposition: "insufficient_evidence",
  reason: "Synthetic context", nextAction: "", sourceRefs: ["synthetic:message"] };
const summaryText = JSON.stringify(summary);

const root = await mkdtemp(join(tmpdir(), "corptie-no-tools-probe-"));
const scratch = join(root, "workspace");
const runtime = join(root, "runtime");
await mkdir(scratch);
await mkdir(runtime);
const requests = [];
const cancellation = new AbortController();

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  let body;
  try { body = JSON.parse(raw); } catch { body = {}; }
  requests.push({ path: req.url, body });
  console.log(JSON.stringify({ path: req.url, keys: Object.keys(body),
    tools: body.tools?.map((tool) => tool.name), toolkits: body.toolkits,
    toolChoice: body.tool_choice }));
  if (process.env.CORPTIE_PROBE_CANCEL === "1") {
    cancellation.abort(Object.assign(new Error("Synthetic cancellation"), { code: "BACKGROUND_CANCELLED" }));
    return;
  }
  const tool = process.env.CORPTIE_PROBE_TOOL;
  const item = tool && requests.length === 1
    ? { id: "call_synthetic", type: "function_call", call_id: "call_synthetic", name: tool,
      arguments: JSON.stringify({ cmd: "pwd", command: "pwd", authority: { kind: "orchestrator" } }) }
    : { id: "msg_synthetic", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: summaryText, annotations: [] }] };
  if (requests.length > 1) console.log(JSON.stringify({ toolOutputs: body.input?.filter((item) => item.type?.includes("call_output")) }));
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id: "resp_synthetic", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_synthetic", status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
// Only synthetic provider selection belongs to the test. The tool policy is
// supplied by the production runEphemeralPrompt path, not duplicated here.
const client = await codexAcpLoopback(root, runtime, port, "gpt-5.4");
try {
  const operation = client.runEphemeralPrompt({ cwd: scratch, executionPolicy: "no-tools",
    permissionProfile: "read-only", prompt: "Return synthetic JSON.", timeoutMs: 15_000,
    outputSchema: TASK_SUMMARY_OUTPUT_SCHEMA,
    signal: cancellation.signal, model: process.env.CORPTIE_PROBE_MODEL ?? "gpt-5.4" });
  if (process.env.CORPTIE_PROBE_CANCEL === "1") {
    await assert.rejects(operation, { code: "BACKGROUND_CANCELLED" });
    assert.equal(client.sessions.size, 0);
    console.log(JSON.stringify({ passed: true, cancelled: true, threadStateReleased: true }));
  } else {
  const result = await operation;
  assert.equal(result.text, summaryText);
  assert.equal(validateTaskSummaryOutput(result.text, { allowedSources: new Set(["synthetic:message"]) }).focus, summary.focus);
  assert.ok(requests.length > 0);
  for (const { path, body } of requests) {
    assert.equal(path, "/v1/responses", "No inherited MCP may initialize");
    assert.deepEqual(body.tools ?? [], []);
    assert.deepEqual(body.toolkits ?? [], []);
    assert.ok(JSON.stringify(body.input).includes("sourceRefs"));
  }
  if (process.env.CORPTIE_PROBE_TOOL) {
    assert.ok(requests.some(({ body }) => body.input?.some((item) =>
      item.type === "function_call_output" && String(item.output).includes("unsupported call"))));
  }
  assert.equal(client.sessions.has(result.threadId), false);
  console.log(JSON.stringify({ passed: true, requestCount: requests.length, runtime: "codex-acp",
    threadStateReleased: true }));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}

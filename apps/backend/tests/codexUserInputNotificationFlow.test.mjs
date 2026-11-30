import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { mapCodexProviderNotification } from "../src/application/providerEventEnvelope.mjs";
import { ProviderEventIngestionService } from "../src/application/providerEventIngestionService.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Codex native questions reach one shared timeline item and accept one secret-safe device reply", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-codex-input-flow-"));
  const dbPath = join(directory, "db.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath });
  try {
    await store.initialize();
    store.upsertSession({ id: "session:one", title: "Input", agent: "Agent",
      provider: "codex-app-server", status: "running" });
    const binding = { sessionId: "session:one", bindingId: "binding:one", providerId: "codex-app-server",
      providerSessionId: "thread:one", logicalSessionId: "logical:one", routingVersion: 1,
      isCurrentRoute: true };
    const projector = new ProviderEventProjector({ store });
    const ingestion = new ProviderEventIngestionService({ store, resolveBinding: () => binding,
      project: ({ event }) => projector.project({ event, binding }) });
    const accepted = [];
    const client = new CodexProviderRuntime({ onNotification: (message) => {
      const envelope = mapCodexProviderNotification({ message, binding,
        liveItems: client.liveItemsForThread("thread:one"), receivedAt: new Date().toISOString() });
      if (envelope) accepted.push(ingestion.ingest(envelope));
    } });
    const record = { id: "thread:one", turn: { id: "turn:one" } };
    client.emit(record, "turn/started", { turn: { id: "turn:one", status: "inProgress" } });
    const elicited = client.elicitation(record, { params: { sessionId: record.id, mode: "form",
      message: "Which route?", requestedSchema: { type: "object", properties: {
        route: { type: "string", enum: ["A"] }, note: { type: "string" }
      }, required: ["route", "note"] } } });
    const item = store.getItems("session:one").find((candidate) => candidate.type === "userInput");
    assert.ok(item);
    assert.equal(item.status, "pending");
    assert.equal(store.getSession("session:one").status, "blocked");
    const api = new ClientSessionAPI({ store,
      readWindow: async (sessionId) => ({ revision: store.sessionTimelineRevision(sessionId),
        hasEarlier: false, items: store.getItems(sessionId) }),
      respondToUserInput: async (_sessionId, input) => client.respondToUserInput("thread:one", input) });
    const identity = { deviceId: "device:one" };
    const page = await api.messages(identity, "session:one", new URLSearchParams());
    const publicItem = page.items.find((candidate) => candidate.id === item.id);
    assert.equal(publicItem.userInput.questions.length, 2);
    assert.equal(publicItem.userInput.questions[1].id, "field-1");
    assert.equal(Object.hasOwn(publicItem, "rawMetadataJSON"), false);
    const response = await api.userInput(identity, "session:one", {
      itemId: item.id, answers: { "field-0": ["A"], "field-1": ["secret-value"] }
    });
    assert.equal(response.status, "submitted");
    assert.equal(store.getSessionItem("session:one", item.id).status, "submitted");
    assert.deepEqual({ ...(await elicited).content }, { route: "A", note: "secret-value" });
    assert.equal(store.getSession("session:one").status, "running");
    client.emit(record, "turn/completed", { turn: { id: "turn:one", status: "completed" } });
    assert.equal(store.getSessionItem("session:one", item.id).turnStatus, "completed");
    assert.equal(store.getItems("session:one").filter((candidate) => candidate.id === item.id).length, 1);
    assert.equal(accepted.every((result) => result.status === "applied"), true);
    assert.equal(JSON.stringify(store.listSessionEvents("session:one")).includes("secret-value"), false);
    assert.equal(JSON.stringify(store.getSessionItem("session:one", item.id)).includes("secret-value"), false);
    await store.close();
    const restored = new CorptieStore({ dbPath, configPath });
    try {
      await restored.initialize();
      assert.equal(restored.getSessionItem("session:one", item.id).status, "submitted");
      assert.equal(restored.getSessionItem("session:one", item.id).turnStatus, "completed");
    } finally { await restored.close(); }
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CorptieStore,
  normalizedStoredProviderCapabilities
} from "../src/store/corptieStore.mjs";
import {
  activeStoredSessionProjections,
  canonicalSessionIdFromEventPayload,
  persistProviderSessionProjection,
  persistSessionModelSelection,
  visibleStoredSessionProjections
} from "../src/application/providerSessionProjection.mjs";

test("Claude failed Turn preserves explicit retry capability without bypassing a binding denial", () => {
  assert.equal(normalizedStoredProviderCapabilities("claude-sdk", "failed", { canSend: true }).canSend, true);
  assert.equal(normalizedStoredProviderCapabilities("claude-sdk", "failed", { canSend: false }).canSend, false);
  assert.equal(normalizedStoredProviderCapabilities("claude-sdk", "failed", null).canSend, false);
});

test("model selection persists for every Provider without rewriting execution or ownership", () => {
  for (const provider of ["claude-sdk", "codex-app-server", "openclacky"]) {
    let row = { id: "session:one", provider, status: "failed", workerSessionId: "session:one",
      capabilities: { canSend: true }, external: { currentModel: "old", activeTurnId: null } };
    const store = { getSession: () => row, upsertSession: (next) => { row = next; } };
    persistSessionModelSelection(store, { reference: { sessionId: row.id }, modelId: "new", providerSession: {} });
    assert.equal(row.currentModel, "new");
    assert.equal(row.external.currentModel, "new");
    assert.equal(row.status, "failed");
    assert.equal(row.workerSessionId, "session:one");
    assert.equal(row.capabilities.canSend, true);
  }
});

test("resident Session projection excludes archives and restored rows rejoin", () => {
  let archived = true;
  const active = { id: "active", sessionKind: "worker" };
  const restored = { id: "restored", sessionKind: "assistantChat" };
  const shadow = { id: "shadow", sessionKind: "worker", sessionPurpose: "coordinationShadow" };
  const store = {
    listSessions(options) {
      assert.deepEqual(options, { archived: false, includeCoordinationShadows: true });
      return archived ? [active, shadow] : [active, shadow, restored];
    }
  };

  assert.deepEqual(activeStoredSessionProjections(store).map((value) => value.id), ["active", "shadow"]);
  archived = false;
  assert.deepEqual(
    activeStoredSessionProjections(store).map((value) => value.id),
    ["active", "shadow", "restored"]
  );
});

test("legacy Codex capability snapshots cannot hide Provider reasoning switching", () => {
  const capabilities = normalizedStoredProviderCapabilities("codex-app-server", "running", {
      canSend: true,
      canSwitchModel: true,
      canSwitchReasoning: false,
      canInterrupt: true,
      canReconnect: false
    });
  assert.deepEqual(
    capabilities,
    {
      canSend: true,
      canSwitchModel: true,
      canSwitchReasoning: true,
      canInterrupt: true,
      canReconnect: false
    }
  );

});

test("a newly created Provider Session persists provider-neutral entity ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-created-provider-projection-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  try {
    await store.initialize();
    const agent = store.createAgent({ id: "agent:worker", name: "Worker" });
    const project = store.createProject({
      id: "work:one",
      name: "Project",
    });
    const task = store.createWorkerSession({
      id: "session:one",
      projectId: project.id,
      title: "Project-Item",
      mainAgentId: agent.agentId
    });
    const providerRow = {
      id: task.id,
      title: "Created Worker",
      status: "complete",
      external: { provider: "codex-app-server", sessionId: "codex:created", cwd: directory }
    };
    const ownership = {
      providerId: "codex-app-server",
      agentId: agent.agentId,
      sessionKind: "worker",
      projectId: project.id,
      workerSessionId: task.id
    };
    assert.throws(() => persistProviderSessionProjection(store, { ...providerRow, id: "codex:created" }, ownership),
      { code: "SESSION_BINDING_CHANGED" });
    persistProviderSessionProjection(store, providerRow, ownership);

    const stored = store.getSession(task.id);
    assert.equal(stored.agentId, agent.agentId);
    assert.equal(stored.sessionKind, "worker");
    assert.equal(stored.projectId, project.id);
    assert.equal(stored.workerSessionId, task.id);
    persistSessionModelSelection(store, {
      reference: { sessionId: stored.id }, modelId: "recovery-model", providerSession: {}
    });
    assert.equal(store.getSession(stored.id).external.currentModel, "recovery-model");
    assert.equal(store.getSession(stored.id).workerSessionId, task.id);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unbound Provider Session defaults to Assistant Chat and invalid explicit kinds are rejected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-unclassified-projection-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  try {
    await store.initialize();
    const providerSession = {
      id: "codex:unowned",
      title: "Provider-local thread",
      status: "complete",
      external: { provider: "codex-app-server", threadId: "unowned", sessionId: "unowned" }
    };
    const projected = persistProviderSessionProjection(store, providerSession);
    assert.equal(projected.sessionKind, "assistantChat");
    assert.throws(
      () => persistProviderSessionProjection(store, { ...providerSession, sessionKind: " " }),
      { code: "SESSION_KIND_INVALID" }
    );
    assert.equal(store.getSession(providerSession.id).sessionKind, "assistantChat");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session visibility is a pure local projection with no per-row Binding lookups", () => {
  const forbiddenStore = new Proxy({}, {
    get() {
      throw new Error("Session list projection must not query the Store");
    }
  });
  const sessions = [
    { id: "assistant", sessionKind: "assistantChat" },
    { id: "project", sessionKind: "projectChat" },
    { id: "worker", sessionKind: "worker" },
    { id: "provider-transport", sessionKind: "legacy" }
  ];

  assert.deepEqual(
    visibleStoredSessionProjections(forbiddenStore, sessions).map((session) => session.id),
    ["assistant", "project", "worker"]
  );
});

test("a switched Provider event keeps the stable namespaced Session id", () => {
  const id = canonicalSessionIdFromEventPayload({
    session: {
      id: "openclacky:stable",
      external: {
        provider: "codex-app-server",
        sessionId: "codex-target",
        threadId: "codex-target"
      }
    }
  }, {
    resolveStableSessionId: ({ providerId, providerSessionId }) => (
      providerId === "codex-app-server" && providerSessionId === "codex-target"
        ? "openclacky:stable"
        : null
    )
  });

  assert.equal(id, "openclacky:stable");
});

test("an unresolved namespaced Session id is never prefixed twice", () => {
  assert.equal(canonicalSessionIdFromEventPayload({
    session: {
      id: "openclacky:stable",
      external: { provider: "codex-app-server" }
    }
  }), "openclacky:stable");
  assert.equal(canonicalSessionIdFromEventPayload({
    session: {
      id: "plain-codex-thread",
      external: { provider: "codex-app-server" }
    }
  }), "codex:plain-codex-thread");
});

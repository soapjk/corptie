import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function createFixture() {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-collaboration-test-"));
  const dbPath = join(directory, "corptie.sqlite");
  const store = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
  await store.initialize();
  let sequence = 0;
  const core = new CollaborationCore(store, {
    idFactory: () => `generated-${++sequence}`,
    clock: () => `2026-07-17T00:00:${String(sequence).padStart(2, "0")}.000Z`
  });
  return { directory, dbPath, store, core };
}

function seedAgentsAndService(core) {
  core.registerAgent({
    agentId: "research-agent",
    name: "Research Agent",
    capabilities: ["research", "research"]
  });
  core.registerAgent({
    agentId: "journal-agent",
    name: "Journal Agent",
    capabilities: ["investment-journal"]
  });
  core.registerService({
    serviceId: "investment-journal",
    name: "Investment Journal",
    roleId: "journal-agent",
    currentVersion: "1.3.0",
    status: "running",
    endpoint: "local://investment-journal"
  });
}


async function withFixture(run) {
  const fixture = await createFixture();
  try {
    await run(fixture);
  } finally {
    if (fixture.store.saveTimer) clearTimeout(fixture.store.saveTimer);
    await rm(fixture.directory, { recursive: true, force: true });
  }
}

test("service role references are optional and do not control registration updates", async () => {
  await withFixture(async ({ core }) => {
    seedAgentsAndService(core);
    const service = core.updateService("investment-journal", { roleId: "research-agent" });
    assert.equal(service.roleId, "research-agent");
    assert.equal(core.listServices({ roleId: "research-agent" })[0].serviceId, service.serviceId);
    assert.equal(core.updateService(service.serviceId, { roleId: null }).roleId, null);
    assert.equal(core.registerService({ serviceId: "standalone", name: "Standalone" }).roleId, null);
  });
});

test("Session names resolve to stable IDs and renames replace old names", async () => {
  await withFixture(async ({ core, store, directory }) => {
    for (const [legacyId, logicalId, name, agentId] of [
      ["codex:sender-thread", "logical:sender", "sender_agent", "sender-agent"],
      ["claude:recipient-thread", "logical:recipient", "recipient_agent", "recipient-agent"]
    ]) {
      store.upsertSession({
        id: legacyId,
        title: name,
        agent: "Agent",
        provider: legacyId.startsWith("claude:") ? "claude-sdk" : "codex-app-server",
        cwd: directory,
        status: "complete"
      });
      store.createLogicalSessionRoute({
        logicalSessionId: logicalId,
        legacySessionId: legacyId,
        providerThreadId: legacyId.split(":")[1],
        providerId: legacyId.startsWith("claude:") ? "claude-sdk" : "codex-app-server",
        boundCwd: directory,
        title: name
      });
      core.registerAgent({ agentId, name });
      core.bindSession({ agentId, sessionId: legacyId });
    }

    const recipient = core.resolveAgentBySessionName("recipient_agent");
    assert.equal(recipient.agentId, "recipient-agent");
    assert.equal(recipient.sessionId, "logical:recipient");

    store.renameSession("claude:recipient-thread", "recipient_agent_v2");
    assert.equal(core.resolveAgentBySessionName("recipient_agent"), null);
  });
});

test("an Agent can own multiple active Sessions while each Session has one current owner", async () => {
  await withFixture(async ({ core, store }) => {
    seedAgentsAndService(core);
    core.bindSession({ agentId: "research-agent", sessionId: "codex:old-thread" });
    core.bindSession({ agentId: "research-agent", sessionId: "codex:new-thread" });

    assert.equal(core.getAgent("research-agent").currentSessionId, "codex:new-thread");
    const bindings = store.selectAll(
      "SELECT session_id, unbound_at FROM agent_sessions WHERE agent_id = ? ORDER BY bound_at ASC, session_id ASC",
      ["research-agent"]
    );
    assert.equal(bindings.length, 2);
    assert.equal(bindings.find((row) => row.session_id === "codex:old-thread").unbound_at, null);
    assert.equal(bindings.find((row) => row.session_id === "codex:new-thread").unbound_at, null);

    assert.throws(
      () => core.bindSession({ agentId: "journal-agent", sessionId: "codex:new-thread" }),
      (error) => error.code === "SESSION_ALREADY_BOUND"
    );
  });
});

test("re-observing existing Agent Session bindings is revision-idempotent", async () => {
  await withFixture(async ({ core, store }) => {
    seedAgentsAndService(core);
    core.bindSession({ agentId: "research-agent", sessionId: "codex:old-thread" });
    core.bindSession({ agentId: "research-agent", sessionId: "codex:new-thread" });
    const revision = store.stateRevision();

    core.bindSession({ agentId: "research-agent", sessionId: "codex:old-thread" });
    core.bindSession({ agentId: "research-agent", sessionId: "codex:new-thread" });

    assert.equal(store.stateRevision(), revision);
    assert.equal(core.getAgent("research-agent").currentSessionId, "codex:new-thread");
  });
});

test("detaching one Session keeps the Agent attached to its other active Session", async () => {
  await withFixture(async ({ core, store }) => {
    seedAgentsAndService(core);
    for (const id of ["codex:first-thread", "codex:second-thread"]) {
      store.upsertSession({ id, title: id, agent: "Codex", provider: "codex-app-server", status: "complete" });
      core.bindSession({ agentId: "research-agent", sessionId: id });
    }

    const agent = core.detachSession("codex:second-thread");

    assert.equal(agent.currentSessionId, "codex:first-thread");
    assert.notEqual(agent.status, "inactive");
    const activeBindings = store.selectAll(
      "SELECT session_id FROM agent_sessions WHERE agent_id = ? AND unbound_at IS NULL ORDER BY session_id",
      ["research-agent"]
    );
    assert.deepEqual(activeBindings.map((row) => row.session_id), ["codex:first-thread"]);
    assert.deepEqual(
      store.listSessionsByAgent("research-agent").map((session) => session.id).sort(),
      ["codex:first-thread", "codex:second-thread"]
    );
  });
});

test("deleting a Session detaches it without changing Agent lifecycle status", async () => {
  await withFixture(async ({ core, store }) => {
    seedAgentsAndService(core);
    store.upsertSession({
      id: "codex:temporary-thread",
      title: "Research Agent",
      agent: "Codex",
      provider: "codex-app-server",
      status: "complete"
    });
    core.bindSession({ agentId: "research-agent", sessionId: "codex:temporary-thread" });

    const detached = core.detachSession("codex:temporary-thread");
    store.deleteSession("codex:temporary-thread");

    assert.equal(detached.status, "available");
    assert.equal(detached.currentSessionId, null);
    const binding = store.selectOne(
      "SELECT unbound_at FROM agent_sessions WHERE agent_id = ? AND session_id = ?",
      ["research-agent", "codex:temporary-thread"]
    );
    assert.ok(binding.unbound_at);
  });
});

test("startup reconciliation detaches missing Sessions without deactivating Agents", async () => {
  await withFixture(async ({ core, store }) => {
    seedAgentsAndService(core);
    core.bindSession({ agentId: "research-agent", sessionId: "codex:missing-thread" });

    const detached = core.detachMissingSessionBindings();

    assert.deepEqual(detached.map((agent) => agent.agentId), ["research-agent"]);
    assert.equal(core.getAgent("research-agent").status, "available");
    assert.equal(core.getAgent("research-agent").currentSessionId, null);
    assert.ok(store.selectOne(
      "SELECT unbound_at FROM agent_sessions WHERE agent_id = ? AND session_id = ?",
      ["research-agent", "codex:missing-thread"]
    ).unbound_at);
    assert.deepEqual(core.detachMissingSessionBindings(), []);
  });
});

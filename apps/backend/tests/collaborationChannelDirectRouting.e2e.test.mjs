import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { AsyncCollaborationCore } from "../src/application/asyncCoordinationServices.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { SessionCollaborationService } from "../src/application/sessionCollaborationService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { callCollaborationDynamicTool, collaborationDynamicTools } from "../src/collaboration/collaborationDynamicTools.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { authorizeCollaborationTool } from "../src/collaboration/collaborationToolAuthorization.mjs";
import { handleCollaborationHttpRequest } from "../src/collaboration/collaborationHttpApi.mjs";
import { SessionChannelService } from "../src/collaboration/sessionChannelService.mjs";
import { CollaborationHttpClient } from "../src/mcp/collaborationHttpClient.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

for (const sessionKind of ["assistantChat", "projectChat", "worker"]) {
test(`${sessionKind}: catalog-to-HTTP Channel routing sends directly, reuses, and rejects invalid targets`, async t => {
  const value = await fixture(t, sessionKind);
  try {
    const direct = await measuredOpen(value, {
      recipient_session_name: "@automation工具维护",
      body: "Please inspect the Automation tool.",
      idempotency_key: "direct:first"
    });
    assert.equal(direct.calls, 1);
    assert.equal(direct.aliasLookups, 1);
    assert.ok(direct.durationMs < 500, `direct alias route took ${direct.durationMs}ms`);
    assert.equal(direct.result.request.status, "sent");
    assert.equal(direct.result.request.message.recipientSessionId, "session:automation");
    assert.equal(direct.result.coordination.requiresUserAction, false);
    assert.equal(value.staged.length, 0);
    const confirmed = direct.result.request.channel;

    const reused = await measuredOpen(value, {
      recipient_session_name: "automation工具维护",
      body: "Follow up through the existing Channel.",
      idempotency_key: "direct:reuse"
    });
    assert.equal(reused.calls, 1);
    assert.equal(reused.aliasLookups, 1);
    assert.ok(reused.durationMs < 500, `active Channel reuse took ${reused.durationMs}ms`);
    assert.equal(reused.result.request.status, "sent");
    assert.equal(reused.result.request.routeAuthorization, "active_channel");
    assert.equal(reused.result.request.channel.channelId, confirmed.channelId);

    const missing = await measuredOpenError(value, {
      recipient_session_name: "@missing-session",
      body: "This should not enumerate Agents.",
      idempotency_key: "direct:missing"
    });
    assert.equal(missing.calls, 1);
    assert.equal(missing.aliasLookups, 1);
    assert.equal(missing.error.code, "RECIPIENT_SESSION_NOT_FOUND");
    assert.equal(missing.error.details.resolution, "not_found");
    assert.equal(missing.error.details.nextAction, "corptie_sessions_discover");

    value.store.updateWorkerSession("session:ambiguous", { title: "automation工具维护" });
    const ambiguous = await measuredOpenError(value, {
      recipient_session_name: "@automation工具维护",
      body: "This should return candidates, not guess.",
      idempotency_key: "direct:ambiguous"
    });
    assert.equal(ambiguous.calls, 1);
    assert.equal(ambiguous.aliasLookups, 1);
    assert.equal(ambiguous.error.code, "RECIPIENT_SESSION_ALIAS_AMBIGUOUS");
    assert.equal(ambiguous.error.details.resolution, "ambiguous");
    assert.deepEqual(
      ambiguous.error.details.candidates.map((candidate) => candidate.sessionId).sort(),
      ["session:ambiguous", "session:automation"]
    );
  } finally {
    await new Promise((resolve) => value.server.close(resolve));
  }
});
}

test("bundled Skill and runtime instruction use exact-alias-first routing", async () => {
  const skill = await readFile(new URL(
    "../resources/skills/corptie-collaboration/SKILL.md", import.meta.url
  ), "utf8");
  const runtimeInstructions = await readFile(new URL(
    "../src/application/collaborationRuntimeInstructions.mjs", import.meta.url
  ), "utf8");

  assert.match(skill, /call `corptie_collaboration_channel_open` directly/);
  assert.match(skill, /do not pre-discover Sessions or Agents/);
  assert.match(skill, /Only after `RECIPIENT_SESSION_NOT_FOUND` or `RECIPIENT_SESSION_ALIAS_AMBIGUOUS`/);
  assert.match(skill, /requires the direct user's explicit confirmation/);
  assert.match(skill, /target Work and Agent resources/);
  assert.match(skill, /Send directly between existing Sessions/);
  assert.doesNotMatch(runtimeInstructions, /first-message confirmation setting/);
  assert.match(runtimeInstructions, /corptie_collaboration_channel_open.*recipient_session_name without pre-discovering/s);
});

async function measuredOpen(value, args) {
  const before = value.callCount();
  const lookupsBefore = value.aliasLookupCount();
  const started = performance.now();
  assert.ok(value.catalog.definitions({ metadata: value.metadata }).some(tool => tool.name === "corptie_collaboration_channel_open"));
  const result = await value.catalog.execute({ metadata: value.metadata, tool: "corptie_collaboration_channel_open", arguments: args });
  return {
    result,
    calls: value.callCount() - before,
    aliasLookups: value.aliasLookupCount() - lookupsBefore,
    durationMs: performance.now() - started
  };
}

async function measuredOpenError(value, args) {
  const before = value.callCount();
  const lookupsBefore = value.aliasLookupCount();
  const started = performance.now();
  let error;
  try {
    await callCollaborationDynamicTool(value.client, "corptie_collaboration_channel_open", args);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  return {
    error,
    calls: value.callCount() - before,
    aliasLookups: value.aliasLookupCount() - lookupsBefore,
    durationMs: performance.now() - started
  };
}

async function fixture(t, sessionKind) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-channel-direct-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json")
  });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();
  let aliasLookups = 0;
  const core = new CollaborationCore(store);
  const port = projectWorkspaceTestStore(store);
  const projects = new ProjectApplicationService({ store: port });
  const source = store.createAgent({ id: "agent:source", name: "Source", role: "independentContributor" });
  const target = store.createAgent({ id: "agent:target", name: "Target", role: "independentContributor" });
  const sourceProject = await projects.createProject({
    id: "work:source", name: "Source"
  });
  const targetProject = await projects.createProject({
    id: "work:target", name: "Target"
  });
  bind(store, core, directory, {
    logicalSessionId: "session:source", providerSessionId: "provider:source",
    sessionName: "source-session", agentId: source.agentId, sessionKind,
    projectId: sessionKind === "assistantChat" ? null : sourceProject.id,
    workerSessionId: sessionKind === "worker" ? "session:source" : null
  });
  bind(store, core, directory, {
    logicalSessionId: "session:automation", providerSessionId: "provider:automation",
    sessionName: "automation工具维护", agentId: target.agentId, projectId: targetProject.id, workerSessionId: "session:automation"
  });
  bind(store, core, directory, {
    logicalSessionId: "session:ambiguous", providerSessionId: "provider:ambiguous",
    sessionName: "another-session", agentId: target.agentId, projectId: targetProject.id, workerSessionId: "session:ambiguous"
  });

  const collaboration = new SessionCollaborationService({
    store: port, projectService: projects, collaborationCore: core, defaultProviderId: "test-provider",
    projectSessionStartApplicationService: { start: async () => { throw new Error("unexpected start"); } }
  });
  const channels = new SessionChannelService({ store, collaborationCore: core });
  const httpCore = new AsyncCollaborationCore({ store: { command: (...args) => port.command(...args), query: (name, args) => {
    if (name === "readCoordinationRecipientAlias") aliasLookups++;
    return port.query(name, args);
  } } });
  const staged = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (!handleCollaborationHttpRequest({
      request, response, url, core: httpCore, sessionCollaborationService: collaboration,
      sessionChannelService: channels,
      onChannelRequestStaged: async (requestValue) => staged.push(requestValue)
    })) response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let calls = 0;
  const metadata = { sessionId: sessionKind === "worker" ? "session:source" : "provider:source", sessionKind,
    providerBindingId: store.getLogicalSession("session:source").activeBinding.bindingId,
    projectId: sessionKind === "assistantChat" ? null : sourceProject.id,
    workerSessionId: sessionKind === "worker" ? "session:source" : null };
  const client = new CollaborationHttpClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    roleId: source.agentId,
    sessionScope: metadata,
    fetch: (...args) => { calls += 1; return fetch(...args); }
  });
  const catalog = new HostToolCatalog([{
    id: "collaboration", tools: collaborationDynamicTools,
    authorize: authorizeCollaborationTool,
    execute: input => callCollaborationDynamicTool(client, input.tool, input.arguments)
  }]);
  return {
    catalog, metadata,
    directory, store, server, channels, staged, client,
    callCount: () => calls,
    aliasLookupCount: () => aliasLookups
  };
}

function bind(store, core, directory, input) {
  const sessionId = input.workerSessionId ?? input.providerSessionId;
  if (input.workerSessionId) store.createWorkerSession({
    id: input.workerSessionId, projectId: input.projectId, title: input.sessionName, mainAgentId: input.agentId
  }, { originType: "direct_user" });
  store.createSession({
    id: sessionId, title: input.sessionName, agentId: input.agentId,
    sessionKind: input.sessionKind ?? "worker", projectId: input.projectId, workerSessionId: input.workerSessionId, cwd: directory
  });
  store.createLogicalSessionRoute({
    logicalSessionId: input.logicalSessionId, legacySessionId: sessionId,
    providerThreadId: `thread:${input.providerSessionId}`, providerSessionId: input.providerSessionId,
    providerId: "test-provider", boundCwd: directory, sessionName: input.sessionName
  });
  core.bindSession({ agentId: input.agentId, sessionId });
}

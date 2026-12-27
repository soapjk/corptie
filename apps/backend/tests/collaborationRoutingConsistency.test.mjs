import { createCollaborationConfirmationCommands } from "../src/collaboration/collaborationConfirmationCommands.mjs";
import { AsyncCollaborationCore, AsyncSessionChannelService } from "../src/application/asyncCoordinationServices.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { SessionCollaborationService } from "../src/application/sessionCollaborationService.mjs";
import { handleCollaborationHttpRequest } from "../src/collaboration/collaborationHttpApi.mjs";
import { CollaborationHttpClient } from "../src/mcp/collaborationHttpClient.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";


test("Channel HTTP routing opens a request to an exact peer Project Chat Session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-channel-project-chat-routing-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  let server;
  try {
    await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
    store.testDefaultProviderId="test-provider";
    const core = new AsyncCollaborationCore({ store: projectWorkspaceTestStore(store) });
    const projects = new ProjectApplicationService({ store: projectWorkspaceTestStore(store) });
    const source = store.createAgent({
      id: "agent:channel-source", name: "Channel Source", role: "independentContributor"
    });
    const target = store.createAgent({
      id: "agent:channel-target", name: "Channel Target", role: "independentContributor"
    });
    const sourceProject = (await projects.createProject({
      id: "work:channel-source", name: "Channel_Source"
    }));
    const targetProject = (await projects.createProject({
      id: "work:channel-target", name: "Channel_Target"
    }));
    const sourceTask = (await projects.createWorkerSession({
      id: "session:channel-source", projectId: sourceProject.id, title: "Open_exact_Channel",
      mainAgentId: source.agentId
    }));
    (await bindSession(store, core, {
      providerSessionId: "provider:channel-source", logicalSessionId: sourceTask.id,
      agentId: source.agentId, projectId: sourceProject.id, workerSessionId: sourceTask.id
    }));
    (await bindSession(store, core, {
      providerSessionId: "provider:channel-target", logicalSessionId: "logical:channel-target",
      agentId: target.agentId, projectId: targetProject.id, workerSessionId: null, kind: "projectChat"
    }));
    const collaboration = new SessionCollaborationService({
      store: projectWorkspaceTestStore(store), projectService: projects, collaborationCore: core,
      defaultProviderId: "test-provider",
      projectSessionStartApplicationService: { start: async () => { throw new Error("must not launch"); } }
    });
    const channels = new AsyncSessionChannelService({
      store: projectWorkspaceTestStore(store), collaborationCore: core, idFactory: deterministicIds()
    });
    const { resolveSessionChannelRequest } = createCollaborationConfirmationCommands({
      sessionChannelService: channels, sessionCollaborationService: collaboration, collaborationCore: core,
      emitEvent() {}, syncSessionChannelDeliveriesIntoAgentWorkQueue: async () => {}
    });
    const staged = [];
    server = http.createServer(async (request, response) => {
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (!await handleCollaborationHttpRequest({
        request, response, url, core,
        sessionCollaborationService: collaboration,
        sessionChannelService: channels,
        onChannelRequestResolved: resolveSessionChannelRequest,
        onChannelRequestStaged: async (channelRequest) => staged.push(channelRequest)
      })) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new CollaborationHttpClient({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      roleId: source.agentId,
      sessionScope: {
        sessionId: sourceTask.id, projectId: sourceProject.id, workerSessionId: sourceTask.id,
        providerBindingId: store.getLogicalSession(sourceTask.id).activeBinding.bindingId
      }
    });

    await assert.rejects(client.post("/internal/collaboration/task-confirmations", {}), { status: 404 });
    await assert.rejects(client.get("/internal/collaboration/inbox"), { status: 404 });
    const result = await client.post("/internal/collaboration/channel-requests", {
      recipientSessionId: "logical:channel-target",
      recipientSessionName: "Channel Target Project Chat",
      sessionAgentId: target.agentId,
      targetProjectId: targetProject.id,
      body: "Please coordinate Discovery v3 incrementally.",
      idempotencyKey: "channel:exact-project-chat"
    });

    assert.equal(result.request.status, "sent");
    assert.equal(result.request.message.recipientSessionId, "logical:channel-target");
    assert.equal(staged.length, 0);
    const failing = await channels.requestChannel({
      requestingSessionId: sourceTask.id, targetProjectId: targetProject.id, sessionAgentId: target.agentId,
      body: "Create a target", idempotencyKey: "channel:failure-test"
    });
    const failingCommands = createCollaborationConfirmationCommands({
      sessionChannelService: channels, emitEvent() {},
      sessionCollaborationService: { prepareChannelRequestTarget: async () => {
        throw Object.assign(new Error("Target unavailable"), {code:"RECIPIENT_SESSION_UNAVAILABLE"});
      } }
    });
    await assert.rejects(failingCommands.resolveSessionChannelRequest(failing.requestId,true),
      {code:"RECIPIENT_SESSION_UNAVAILABLE"});
    const failure = await channels.getRequest(failing.requestId);
    assert.equal(failure.status,"failed");
    assert.equal(failure.failure.message,"Target unavailable");
    assert.equal(failure.firstMessageId,null);
    const confirm = () => client.post(`/collaboration/confirmations/${result.request.requestId}/confirm`, {});
    const receipts = await Promise.all([confirm(),confirm()]);
    assert.equal(receipts[0].request.status,"confirmed");
    assert.ok(receipts[0].request.firstMessageId);
    assert.equal(receipts[0].request.firstMessageId,receipts[1].request.firstMessageId);
    assert.equal((await confirm()).request.firstMessageId,receipts[0].request.firstMessageId);

    assert.equal(store.listWorkerSessionsByProject(targetProject.id).length, 0);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function bindSession(store, core, input) {
  const sessionId = input.workerSessionId ?? input.providerSessionId;
  store.createSession({
    id: sessionId,
    title: input.logicalSessionId,
    agentId: input.agentId,
    sessionKind: input.kind ?? "worker",
    projectId: input.projectId,
    workerSessionId: input.workerSessionId
  });
  store.createLogicalSessionRoute({
    logicalSessionId: input.logicalSessionId,
    legacySessionId: sessionId,
    providerThreadId: `thread:${input.providerSessionId}`,
    providerSessionId: input.providerSessionId,
    providerId: "codex-app-server",
    boundCwd: "/tmp/corptie-collaboration-routing",
    sessionName: input.logicalSessionId
  });
  (await core.bindSession({ agentId: input.agentId, sessionId }));
}

function deterministicIds() {
  let index = 0;
  return () => `generated:${++index}`;
}

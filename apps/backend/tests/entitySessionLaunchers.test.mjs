import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEntitySessionLaunchers } from "../src/application/entitySessionLaunchers.mjs";

function fixture() {
  const calls = [];
  const projectService={getWorkerSession:async()=>({title:"Task",acceptance_criteria:""}),listProjects:async()=>[]};
  const launchers = createEntitySessionLaunchers({
    store: {
      resolveWorkspaceRoot: async () => "/workspace",
      getProjectChatSession:async id=>id==='work:existing'?{id:'session:existing'}:null,
      bindSessionToProject: (id, projectId) => { calls.push(["bindProject", id, projectId]); return { id, projectId }; }
    },
    projectService,
    collaborationCore: { bindSession: (value) => calls.push(["bind", value]) },
    projectChatContextService: { build: () => ({ prompt: "Project context" }) },
    projectDiscussionService: {ensure:async projectId=>{calls.push(["ensureProject",projectId]);return {id:`session:${projectId}`};}},
    agentProviderRegistry: { supports: () => false },
    environmentName: "development",
    resolveSessionProviderId: (id) => id === "known" ? "test-provider" : null,
    createSessionThroughApplication: async (...args) => { calls.push(["create", ...args]); const session = { id: "created" }; return await args[3]?.(session) ?? session; }
  });
  return { calls, launchers,projectService };
}

test("worker creation requires both a supported provider and a prepared execution space", async () => {
  const f = fixture();
  await assert.rejects(f.launchers.createProviderProjectSession({ providerId: "unknown" }), { code: "PROVIDER_UNSUPPORTED" });
  await assert.rejects(f.launchers.createProviderProjectSession({ providerId: "known" }), { code: "START_EXECUTION_SPACE_BINDING_REQUIRED" });
  assert.deepEqual(f.calls, []);
});

test("worker launch preserves deferred prompt and tool-finalization options", async () => {
  const f = fixture();
  await f.launchers.createProviderProjectSession({
    providerId: "known", workerSessionId: "task", assigneeAgentId: "agent",
    workingDirectory: "/workspace", prompt: "Start", deferInitialPromptUntilBound: true,
    deferToolHostFinalization: true
  });
  assert.equal(f.calls[0][1], "test-provider");
  assert.equal(f.calls[0][2].prompt, "");
  assert.equal(f.calls[0][2].sessionKind, "worker");
  assert.equal(f.calls[0][3].workerSessionId, "task");
  assert.equal(f.calls[0][3].deferToolHostFinalization, true);
});

test("project chat includes context for providers without tool attachment", async () => {
  const f = fixture();
  const input = { agent: { agentId: "agent", name: "Agent" }, project: {
    id: "project", name: "Project", workspaceId: "workspace"
  }, providerId: "known", prompt: "Hello" };
  await f.launchers.launchProjectChatSession(input);
  assert.match(f.calls[0][2].prompt, /Project context/);
  assert.deepEqual(f.calls.map(([name]) => name), ["create", "bind", "bindProject"]);
});


test("project chat can launch using the workspace without a configured Role", async () => {
  const f = fixture();
  await f.launchers.launchProjectChatSession({ project: { id: "project", name: "Project", workspaceId: "workspace" }, providerId: "known" });
  assert.deepEqual(f.calls.map(([name]) => name), ["create", "bindProject"]);
  assert.equal(f.calls[0][2].cwd, "/workspace");
  assert.equal(f.calls[0][3].actorId, null);
});

test('worker launch awaits the Task record before deriving its prompt and propagates read failures',async()=>{
  const f=fixture();
  f.projectService.getWorkerSession=async()=>({title:'Verified_task'});
  await f.launchers.createProviderProjectSession({providerId:'known',workerSessionId:'task',assigneeAgentId:'agent',workingDirectory:'/workspace'});
  assert.match(f.calls[0][2].prompt,/Verified_task/);
  f.calls.length=0;
  f.projectService.getWorkerSession=async()=>{throw Object.assign(new Error('read deadline'),{code:'STORE_READ_TIMEOUT'});};
  await assert.rejects(f.launchers.createProviderProjectSession({providerId:'known',workerSessionId:'task',workingDirectory:'/workspace'}),{code:'STORE_READ_TIMEOUT'});
  assert.deepEqual(f.calls,[]);
});

test('startup Project Chat backfill awaits Project lists and existing Session checks',async()=>{
  const f=fixture();f.projectService.listProjects=async()=>[{id:'work:existing'},{id:'work:missing'}];
  await f.launchers.reconcileProjectChatsAtStartup();
  assert.deepEqual(f.calls,[['ensureProject','work:missing']]);
  f.projectService.listProjects=async()=>{throw Object.assign(new Error('database unavailable'),{code:'STORE_UNAVAILABLE'});};
  await assert.rejects(f.launchers.reconcileProjectChatsAtStartup(),{code:'STORE_UNAVAILABLE'});
});

test("chat permissions reach the provider on the initial launch", async t => {
  const f = fixture();
  const workDir = await mkdtemp(join(tmpdir(), "corptie-chat-permissions-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const agent = { agentId: "agent:regular", name: "Writer", workDir };
  await f.launchers.launchAgentSession({ agent, providerId: "known", sandbox: "read-only", approvalPolicy: "on-request" });
  assert.equal(f.calls[0][2].sandbox, "read-only");
  assert.equal(f.calls[0][2].approvalPolicy, "on-request");
});

test("onboarding authorizes just the guide session, never the role or its next chat", async t => {
  const workDir = await mkdtemp(join(tmpdir(), "corptie-guide-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const grants = [];
  const agent = { agentId: "agent:regular", name: "Corptie", workDir };
  let count = 0;
  const launchers = createEntitySessionLaunchers({
    store: {
      createAgent: async input => { assert.deepEqual(input, { name: agent.name }); return agent; },
      grantSessionCapability: async (...args) => grants.push(args)
    },
    collaborationCore: { bindSession: async ({ agentId }) => assert.equal(agentId, agent.agentId) },
    resolveSessionProviderId: id => id,
    createSessionThroughApplication: async (_id, _request, _context, bind) => {
      const created = { id: "session:" + (++count) };
      await bind(created);
      return created;
    }
  });
  const guide = await launchers.launchFirstRunSession("codex-app-server");
  await launchers.launchAgentSession({ agent, providerId: "codex-app-server", platformAdmin: true });
  assert.deepEqual(grants, [[guide.id, "platform.manage"]]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { ProjectDiscussionApplicationService } from "../src/application/projectDiscussionApplicationService.mjs";

function fixture(launchOverride) {
  const projects = new Map(["one", "two"].map(id => [id, { id, name: id }]));
  const sessions = new Map();
  const calls = [];
  const projectService = {
    async getProject(id) {
      if (!projects.has(id)) throw Object.assign(new Error("Project not found"), { code: "PROJECT_NOT_FOUND" });
      return projects.get(id);
    },
    store: {
      listAgents: async () => [],
      getAgent: async id => ["agent", "other", "disabled"].includes(id)
        ? { agentId: id, name: id, status: id === "disabled" ? "inactive" : "available" } : null,
      getProjectChatSession: async id => sessions.get(id)
    }
  };
  const service = new ProjectDiscussionApplicationService({ projectService, launch: async input => {
    calls.push(input);
    if (launchOverride) await launchOverride(input);
    const session = { id: `discussion:${input.project.id}`, projectId: input.project.id, sessionKind: "projectChat" };
    sessions.set(input.project.id, session);
    return session;
  } });
  return { service, projects, sessions, calls };
}
const input = { projectId: "one", agentId: "agent", providerId: "codex-app-server" };

test("concurrent clients and startup repair share one launch, without replaying opening prompts", async () => {
  const { service, calls } = fixture();
  const results = await Promise.all([
    service.open({ ...input, prompt: " first " }),
    service.open({ ...input, providerId: "claude-sdk", prompt: "do not send twice" }),
    service.ensure("one", "another-provider")
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, "first");
  assert.equal(results[0].created, true);
  assert.equal(results[1].created, false);
  assert.equal(results[0].session.id, results[2].id);
  assert.equal((await service.open(input)).created, false);
  assert.equal(service.pending.size, 0);
});

test("validation is enforced even when a discussion already exists", async () => {
  const { service, calls } = fixture();
  await service.open(input);
  assert.equal((await service.open({ ...input, agentId: "other" })).created, false);
  for (const [change, code] of [
    [{ agentId: "disabled" }, "AGENT_NOT_ASSIGNABLE"],
    [{ agentId: "missing" }, "AGENT_NOT_FOUND"],
    [{ agentId: "" }, "INVALID_INPUT"],
    [{ providerId: "" }, "INVALID_INPUT"],
    [{ projectId: "missing" }, "PROJECT_NOT_FOUND"]
  ]) await assert.rejects(service.open({ ...input, ...change }), { code });
  assert.equal(calls.length, 1);
});

test("joining callers are revalidated after asynchronous creation", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, projects, calls } = fixture(() => gate);
  const first = service.open(input);
  const second = service.open(input);
  while (!calls.length) await new Promise(resolve => setImmediate(resolve));
  projects.delete("one");
  release();
  await first;
  await assert.rejects(second, { code: "PROJECT_NOT_FOUND" });
  assert.equal(service.pending.size, 0);
});

test("different Projects do not block each other and every Provider goes through the same launcher", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, calls } = fixture(input => input.project.id === "one" ? gate : undefined);
  const first = service.open(input);
  const second = await service.open({ ...input, projectId: "two", providerId: "claude-sdk" });
  assert.equal(second.session.projectId, "two");
  assert.deepEqual(calls.map(call => call.providerId), ["codex-app-server", "claude-sdk"]);
  release();
  await first;
});

test("failed concurrent requests never auto-relaunch and release the in-memory guard", async () => {
  const failure = Object.assign(new Error("Unavailable"), { code: "PROVIDER_UNAVAILABLE" });
  const { service, calls } = fixture(() => { throw failure; });
  const results = await Promise.allSettled([service.open(input), service.open(input), service.ensure("one", input.providerId)]);
  assert.equal(calls.length, 1);
  assert.ok(results.every(result => result.status === "rejected" && result.reason === failure));
  assert.equal(service.pending.size, 0);
});

test("startup can initialize a discussion without a Role and reuses existing discussions", async () => {
  const { service, sessions, calls } = fixture();
  await service.ensure("one", "any-provider");
  assert.equal(calls[0].agent, null);
  sessions.set("one", { id: "existing" });
  assert.equal((await service.ensure("one", "any-provider")).id, "existing");
  assert.equal(calls.length, 1);
});

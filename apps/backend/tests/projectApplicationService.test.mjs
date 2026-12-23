import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import {
  ProjectApplicationService,
  ProjectNotFoundError,
  TaskNotFoundError,
  DependencyCycleError,
  SessionNotFoundError,
  EntityCreationConflictError
} from "../src/application/projectApplicationService.mjs";

async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-work-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  store.createAgent({ id: "agent:test-worker", name: "Test Worker", role: "independentContributor" });
  return { store, directory };
}

async function createProject(service, input) {
  return (await service.createProject({ ...input, contributorAgentIds: ["agent:test-worker"] }));
}

test("Project CRUD：创建 / 列表 / 更新 / 删除", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });

    (await assert.rejects(async () => (await createProject(service, { name: "  " })), TypeError));

    const project = (await createProject(service, { name: "重构Corptie" }));
    assert.ok(project.id);
    assert.equal(project.name, "重构Corptie");
    assert.equal(project.status, "active");

    assert.equal((await service.listProjects()).length, 1);

    const updated = (await service.updateProject(project.id, { status: "archived" }));
    assert.equal(updated.status, "archived");

    (await service.deleteProject(project.id));
    (await assert.rejects(async () => (await service.getProject(project.id)), ProjectNotFoundError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("WorkerSession 挂项目，缺 work 或 title 报错", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));

    (await assert.rejects(
      async () => (await service.createWorkerSession({ projectId: project.id, title: " " })),
      TypeError
    ));
    (await assert.rejects(
      async () => (await service.createWorkerSession({ title: "无归属" })),
      TypeError
    ));
    (await assert.rejects(
      async () => (await service.createWorkerSession({ projectId: "missing", title: "x" })),
      { code: "PROJECT_NOT_FOUND", field: "projectId" }
    ));

    const item = (await service.createWorkerSession({ projectId: project.id, title: "建实体表" }));
    assert.equal(item.lifecycle_state, "todo");
    assert.equal(item.project_id, project.id);

    const items = (await service.listWorkerSessionsByProject(project.id));
    assert.equal(items.length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("稳定创建 ID 使项目和 WorkerSession 重试幂等，冲突输入明确失败", async () => {
  const { store, directory } = await createStore();
  try {
    const events = [];
    const service = new ProjectApplicationService({
      store:projectWorkspaceTestStore(store),
      onEntityChanged: (type, payload) => events.push({ type, payload })
    });
    const projectInput = {
      id: "work:background-create",
      name: "后台创建",
      tags: ["popup", "async"]
    };
    const firstProject = (await createProject(service, projectInput));
    const retriedProject = (await createProject(service, { ...projectInput, tags: ["async", "popup"] }));
    assert.equal(retriedProject.id, firstProject.id);
    assert.equal(store.listProjects().length, 1);
    assert.equal(events.filter((event) => event.type === "ProjectChanged").length, 1);
    (await assert.rejects(
      async () => (await createProject(service, { ...projectInput, name: "不同输入" })),
      EntityCreationConflictError
    ));

    const workerSessionInput = {
      id: "session:background-create",
      projectId: firstProject.id,
      title: "后台工作项"
    };
    const firstWorkerSession = (await service.createWorkerSession(workerSessionInput));
    const retriedWorkerSession = (await service.createWorkerSession(workerSessionInput));
    assert.equal(retriedWorkerSession.id, firstWorkerSession.id);
    assert.equal(firstWorkerSession.logical_session_id,workerSessionInput.id);
    assert.equal(firstWorkerSession.legacy_session_id,null);
    for (const changed of [{autoTitleEnabled:false},{mainAgentId:"agent:test-worker"}]) {
      await assert.rejects(service.createWorkerSession({...workerSessionInput,...changed}),EntityCreationConflictError);
    }
    await assert.rejects(service.createWorkerSession({...workerSessionInput,priority:"high"}),{code:"UNKNOWN_FIELD"});
    await assert.rejects(service.createWorkerSession(workerSessionInput, {
      creationOrigin:{originType:"session",creatorSessionId:"session:different"}
    }),EntityCreationConflictError);
    assert.equal(store.listWorkerSessions().length, 1);
    assert.equal(events.filter((event) => event.type === "WorkerSessionChanged").length, 1);
    (await assert.rejects(
      async () => (await service.createWorkerSession({ ...workerSessionInput, title: "不同输入" })),
      EntityCreationConflictError
    ));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("依赖环检测：自依赖与传递环被拒", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const a = (await service.createWorkerSession({ projectId: project.id, title: "A" }));
    const b = (await service.createWorkerSession({ projectId: project.id, title: "B" }));
    const c = (await service.createWorkerSession({ projectId: project.id, title: "C" }));

    // 自依赖
    (await assert.rejects(async () => (await service.addDependency(a.id, a.id)), DependencyCycleError));

    // 正常链 a -> b -> c
    assert.deepEqual(await service.addDependency(a.id, b.id),
      {id:a.id, targetWorkerSessionId:b.id, type:"depends_on"});
    (await service.addDependency(b.id, c.id));
    assert.equal((await service.listDependencies(a.id)).length, 1);
    assert.equal((await service.listDependents(c.id)).length, 1);
    assert.equal((await service.listDependencies(a.id))[0].target_worker_session_id, b.id);
    const other = await createProject(service, { name:"Other" });
    const foreign = await service.createWorkerSession({ projectId:other.id, title:"Outside" });
    await assert.rejects(service.addDependency(a.id,foreign.id),{code:"ASSOCIATION_OUT_OF_SCOPE"});

    // 传递环：c -> a（a 已传递依赖 c）
    (await assert.rejects(async () => (await service.addDependency(c.id, a.id)), DependencyCycleError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("删除项目级联删除其 WorkerSession", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createWorkerSession({ projectId: project.id, title: "X" }));
    assert.ok((await service.getWorkerSession(item.id)));

    (await service.deleteProject(project.id));
    (await assert.rejects(async () => (await service.getWorkerSession(item.id)), TaskNotFoundError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session 归属接线：upsertSession 写归属 + bindSession 绑定 + 按 WorkerSession 列出", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createWorkerSession({ projectId: project.id, title: "建实体表" }));

    store.upsertSession({
      id:item.id, title:"Provider", agent:"a", provider:"codex-app-server",
      status:"complete", projectId:project.id, workerSessionId:item.id
    });
    const s1 = store.getSession(item.id);
    assert.equal(s1.projectId, project.id);
    assert.equal(s1.workerSessionId, item.id);
    assert.equal(s1.logicalSessionId, item.id);
    assert.equal(s1.title, item.title);
    assert.equal("priority" in s1, false);

    store.upsertSession({ id:"s2", title:"Chat", provider:"codex-app-server", status:"complete" });
    await assert.rejects(service.bindSession("s2",item.id), {code:"SESSION_BINDING_CHANGED"});
    assert.equal(store.getSession("s2").workerSessionId,null);
    assert.equal((await service.bindSession(item.id,item.id)).id,item.id);
    assert.deepEqual((await service.listSessionsByWorkerSession(item.id)).map(s=>s.id),[item.id]);

    // 不存在的归属与运行投影分别报错。
    (await assert.rejects(async () => (await service.bindSession("s2", "missing-wi")), TaskNotFoundError));
    (await assert.rejects(async () => (await service.bindSession("missing-session", item.id)), SessionNotFoundError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("按当前活跃 session 反查 WorkerSession（session 落定自动推进状态用）", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createWorkerSession({ projectId: project.id, title: "建实体表" }));

    // 未绑定任何 session 时反查为空
    assert.equal(store.getWorkerSessionBySessionId(item.id), null);

    // 运行投影只通过公开 ID 反查原逻辑会话。
    store.upsertSession({ id: item.id, title: "跑实体表", agent: "a", provider: "codex-app-server", status: "running",
      projectId: project.id, workerSessionId: item.id });
    (await service.bindSession(item.id, item.id));
    const found = store.getWorkerSessionBySessionId(item.id);
    assert.ok(found);
    assert.equal(found.id, item.id);
    assert.equal("priority" in found, false);

    // 非当前活跃 session 反查为空
    assert.equal(store.getWorkerSessionBySessionId("other"), null);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

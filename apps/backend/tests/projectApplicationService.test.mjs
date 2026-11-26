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

test("Task 挂项目，缺 work 或 title 报错", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));

    (await assert.rejects(
      async () => (await service.createTask({ projectId: project.id, title: " " })),
      TypeError
    ));
    (await assert.rejects(
      async () => (await service.createTask({ title: "无归属" })),
      TypeError
    ));
    (await assert.rejects(
      async () => (await service.createTask({ projectId: "missing", title: "x" })),
      { code: "PROJECT_NOT_FOUND", field: "projectId" }
    ));

    const item = (await service.createTask({ projectId: project.id, title: "建实体表" }));
    assert.equal(item.lifecycle_state, "todo");
    assert.equal(item.project_id, project.id);

    const items = (await service.listTasksByProject(project.id));
    assert.equal(items.length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("稳定创建 ID 使项目和 Task 重试幂等，冲突输入明确失败", async () => {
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

    const taskInput = {
      id: "task:background-create",
      projectId: firstProject.id,
      title: "后台工作项"
    };
    const firstTask = (await service.createTask(taskInput));
    const retriedTask = (await service.createTask(taskInput));
    assert.equal(retriedTask.id, firstTask.id);
    assert.equal(store.listTasks().length, 1);
    assert.equal(events.filter((event) => event.type === "TaskChanged").length, 1);
    (await assert.rejects(
      async () => (await service.createTask({ ...taskInput, title: "不同输入" })),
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
    const a = (await service.createTask({ projectId: project.id, title: "A" }));
    const b = (await service.createTask({ projectId: project.id, title: "B" }));
    const c = (await service.createTask({ projectId: project.id, title: "C" }));

    // 自依赖
    (await assert.rejects(async () => (await service.addDependency(a.id, a.id)), DependencyCycleError));

    // 正常链 a -> b -> c
    (await service.addDependency(a.id, b.id));
    (await service.addDependency(b.id, c.id));
    assert.equal((await service.listDependencies(a.id)).length, 1);
    assert.equal((await service.listDependents(c.id)).length, 1);

    // 传递环：c -> a（a 已传递依赖 c）
    (await assert.rejects(async () => (await service.addDependency(c.id, a.id)), DependencyCycleError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("删除项目级联删除其 Task", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createTask({ projectId: project.id, title: "X" }));
    assert.ok((await service.getTask(item.id)));

    (await service.deleteProject(project.id));
    (await assert.rejects(async () => (await service.getTask(item.id)), TaskNotFoundError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session 归属接线：upsertSession 写归属 + bindSession 绑定 + 按 Task 列出", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createTask({ projectId: project.id, title: "建实体表" }));

    // 1) upsertSession 直接带上归属两列
    store.upsertSession({
      id: "s1",
      title: "跑实体表",
      agent: "a",
      provider: "codex-app-server",
      status: "complete",
      projectId: project.id,
      taskId: item.id
    });
    const s1 = store.getSession("s1");
    assert.equal(s1.projectId, project.id);
    assert.equal(s1.taskId, item.id);

    // 2) bindSession 把已有 Session 归属到 Task（自动带出 projectId）
    store.upsertSession({ id: "s2", title: "孤立 session", agent: "a", provider: "codex-app-server", status: "complete" });
    const bound = (await service.bindSession("s2", item.id));
    assert.equal(bound.taskId, item.id);
    assert.equal(bound.projectId, project.id);

    // 3) listSessionsByTask 返回该 Task 名下两个 Session
    const sessions = (await service.listSessionsByTask(item.id));
    assert.equal(sessions.length, 2);
    assert.deepEqual(
      sessions.map((s) => s.id).sort(),
      ["s1", "s2"]
    );

    // 4) 边界：task 不存在 / session 不存在
    (await assert.rejects(async () => (await service.bindSession("s2", "missing-wi")), TaskNotFoundError));
    (await assert.rejects(async () => (await service.bindSession("missing-session", item.id)), SessionNotFoundError));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("按当前活跃 session 反查 Task（session 落定自动推进状态用）", async () => {
  const { store, directory } = await createStore();
  try {
    const service = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const project = (await createProject(service, { name: "目标" }));
    const item = (await service.createTask({ projectId: project.id, title: "建实体表" }));

    // 未绑定任何 session 时反查为空
    assert.equal(store.getTaskBySessionId("s1"), null);

    // bindSession 写入 tasks.current_session_id 后可按 session 反查
    store.upsertSession({ id: "s1", title: "跑实体表", agent: "a", provider: "codex-app-server", status: "running" });
    (await service.bindSession("s1", item.id));
    const found = store.getTaskBySessionId("s1");
    assert.ok(found);
    assert.equal(found.id, item.id);

    // 非当前活跃 session 反查为空
    assert.equal(store.getTaskBySessionId("other"), null);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

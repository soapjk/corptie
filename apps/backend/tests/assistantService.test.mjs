import {projectWorkspaceTestStore} from './helpers/projectWorkspaceTestStore.mjs';
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { AssistantService, createAssistantIntentResolver } from "../src/application/assistantService.mjs";

async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-assistant-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  return { store, directory };
}

test("assistant.chat 建目标要求先选择 Contributor Agent", async () => {
  const { store, directory } = await createStore();
  try {
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const assistant = new AssistantService({ store, projectService });

    const result = await assistant.chat("建目标 重构 Corptie");
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[0].role, "user");
    const response = result.messages[1];
    assert.equal(response.role, "assistant");
    assert.match(response.content, /至少一个 Contributor Agent/);
    assert.deepEqual(store.listProjects(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("assistant.chat 建工作项在没有项目时要求先创建带 Contributor 的项目", async () => {
  const { store, directory } = await createStore();
  try {
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const assistant = new AssistantService({ store, projectService });

    const result = await assistant.chat("建工作项 拆巨文件");
    const response = result.messages[1];
    assert.equal(response.role, "assistant");
    assert.match(response.content, /先新建项目并选择 Contributor Agent/);
    assert.deepEqual(store.listWorkerSessions(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("assistant.chat 查记忆 + 兜底回复", async () => {
  const { store, directory } = await createStore();
  try {
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const assistant = new AssistantService({ store, projectService });

    const memory = await assistant.chat("查记忆");
    assert.equal(memory.messages[1].kind, "memory");

    const fallback = await assistant.chat("讲个笑话");
    assert.equal(fallback.messages[1].role, "assistant");
    assert.ok(fallback.messages[1].content.includes("建目标"));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("intentResolver 注入：LLM 识别的项目创建仍遵守 Contributor 门禁", async () => {
  const { store, directory } = await createStore();
  try {
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const mockLLM = async () => ({ tool: "project.create", args: { name: "LLM 识别的目标" } });
    const assistant = new AssistantService({ store, projectService, intentResolver: mockLLM });

    const result = await assistant.chat("随便说点什么");
    assert.match(result.messages[1].content, /至少一个 Contributor Agent/);
    assert.deepEqual(store.listProjects(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("intentResolver 失败回退规则版仍遵守 Contributor 门禁", async () => {
  const { store, directory } = await createStore();
  try {
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const failingLLM = async () => {
      throw new Error("boom");
    };
    const assistant = new AssistantService({ store, projectService, intentResolver: failingLLM });

    const result = await assistant.chat("建目标 回退测试");
    assert.match(result.messages[1].content, /至少一个 Contributor Agent/);
    assert.deepEqual(store.listProjects(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("createAssistantIntentResolver：无 openai 配置返回 null", () => {
  assert.equal(createAssistantIntentResolver({ provider: "disabled" }), null);
  assert.equal(createAssistantIntentResolver({ provider: "openai", openaiApiKey: "" }), null);
  assert.equal(createAssistantIntentResolver({ provider: "local-agent" }), null);
});

test('Task creation guidance awaits existing Projects and surfaces database failure',async()=>{
  const projectService={listProjects:async()=>[{id:'work:existing'}]};
  const assistant=new AssistantService({store:{},projectService});
  const result=await assistant.chat('创建 Task 已有项目');
  assert.match(result.messages[1].content,/新建 Task/);
  assert.doesNotMatch(result.messages[1].content,/先新建项目/);
  projectService.listProjects=async()=>{throw Object.assign(new Error('database unavailable'),{code:'STORE_UNAVAILABLE'});};
  await assert.rejects(assistant.chat('创建 Task 数据库不可用'),{code:'STORE_UNAVAILABLE'});
});

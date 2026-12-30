import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {environmentName} from "../src/store/storeDataLocation.mjs";
import {clientProjectionFixture} from "./helpers/clientProjectionFixture.mjs";
import { ClientReadAPI } from "../src/application/clientReadAPI.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
test("real Store inventory is paginated and excludes private implementation fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-client-inventory-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  try {
    await store.initialize();
    const agent = store.createAgent({ id: "agent:test", name: "TestAgent" });
    for (const suffix of ["One", "Two"]) {
      const project = store.createProject({ id: `work:${suffix}`, name: `Project${suffix}` });
      const task = store.createWorkerSession({ id: `session:${suffix}`, projectId: project.id, title: `Task${suffix}`,
        mainAgentId: agent.agentId});
      store.createSession({ id: `session:${suffix}`, title: `Session${suffix}`, sessionKind: "worker",
        projectId: project.id, workerSessionId: task.id, agentId: agent.agentId, status: "complete", summary: "PRIVATE_IMPLEMENTATION_MARKER" });
    }
    const api = new ClientReadAPI(projectWorkspaceTestStore(store));
    for (const kind of ["projects", "workerSessions", "sessions"]) {
      const first = (await api.list(kind, new URLSearchParams("limit=1")));
      assert.equal(first.items.length, 1);
      assert.equal(first.hasMore, true);
      const second = (await api.list(kind, new URLSearchParams({ limit: "1", cursor: first.nextCursor })));
      assert.notEqual(second.items[0].id, first.items[0].id);
      assert.equal(second.hasMore, false);
      assert.equal(JSON.stringify(first).includes("PRIVATE_IMPLEMENTATION_MARKER"), false);
      for (const row of first.items) {
        if (kind === "sessions") assert.equal(row.roleId, agent.agentId);
        for (const field of ["external", "workspacePath", "avatarPath", "description", "agentId", "capabilities"]) {
          assert.equal(Object.hasOwn(row, field), false);
        }
      }
      for (const query of ["limit=101", "limit=0", "limit=-1", "cursor=bad", "limit=1&limit=2", "unknown=a"]) {
        await assert.rejects(async () => (await api.list(kind, new URLSearchParams(query))), error => error.status === 400);
      }
    }
    const projectCursor = (await api.list("projects", new URLSearchParams("limit=1"))).nextCursor;
    await assert.rejects(async () => (await api.list("sessions", new URLSearchParams({ cursor: projectCursor }))), { code: "INVALID_CURSOR" });

    const task = store.getWorkerSession("session:One");
    store.db.run("UPDATE sessions SET archived = 1 WHERE id = ?", ["session:One"]);
    const projected = (await api.list("workerSessions", new URLSearchParams("limit=10"))).items.find(item => item.id === task.id);
    assert.equal(projected.currentSessionId, null, "an effectively archived worker Session is never advertised as openable");
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("projects advertise avatar availability only; bytes resolve solely from the managed avatars root", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-client-avatar-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  try {
    await store.initialize();
    const avatarsRoot = join(directory, "avatars");
    const managed = join(avatarsRoot, "projects", "work:managed", "avatar.png");
    await mkdir(join(avatarsRoot, "projects", "work:managed"), { recursive: true });
    await writeFile(managed, Buffer.from("89504e470d0a1a0a", "hex"));
    const stray = join(directory, "secret.png");
    await writeFile(stray, "PRIVATE");
    const agent = store.createAgent({ id: "agent:test", name: "TestAgent" });
    store.createProject({ id: "work:managed", name: "Managed", avatarPath: managed });
    store.createProject({ id: "work:stray", name: "Stray", avatarPath: stray });
    store.createProject({ id: "work:plain", name: "Plain" });
    const api = new ClientReadAPI(projectWorkspaceTestStore(store), { avatarsRoot });
    const items = (await api.list("projects", new URLSearchParams())).items;
    const byId = Object.fromEntries(items.map(item => [item.id, item]));
    assert.equal(byId["work:managed"].hasAvatar, true);
    assert.equal(byId["work:stray"].hasAvatar, true);
    assert.equal(byId["work:plain"].hasAvatar, false);
    assert.equal(JSON.stringify(items).includes(directory), false, "paths never leave the host");
    const resolved = await api.projectAvatar("work:managed");
    assert.equal(resolved.path, managed);
    assert.equal(resolved.contentType, "image/png");
    assert.equal(resolved.size, 8);
    assert.match(resolved.etag, /^"[0-9a-f]+-[0-9a-f]+"$/);
    for (const id of ["work:stray", "work:plain", "work:missing"]) {
      await assert.rejects(api.projectAvatar(id), error => error.status === 404);
    }
    await assert.rejects(api.projectAvatar(""), error => error.status === 400);
    await assert.rejects(api.projectAvatar("work:managed/../../secret"), error => error.status === 404);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});


test('real Worker inventory exposes logical identity and activity but no raw Provider fields',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession();
 const api=new ClientReadAPI(f.store);
 for(const activity of ['Running command','Waiting for approval',null]){
  f.seed.upsertSession({...session,activityStatus:activity,external:{...session.external,privateKey:'SECRET',rawProviderEvent:{private:'SECRET'}}});
  const row=(await api.list('sessions',new URLSearchParams())).items[0];
  assert.equal(row.id,session.id);assert.equal(row.logicalSessionId,session.logicalSessionId);assert.equal(row.activityStatus,activity);
  assert.equal(Object.hasOwn(row,'external'),false);assert.equal(JSON.stringify(row).includes('SECRET'),false);
 }
});

test("mobile, desktop and paired task lists only preview the current visible reply", async t => {
  const {seed, store, addSession} = await clientProjectionFixture(t);
  const task = addSession();
  const chat = addSession("session:chat", {sessionKind: "assistantChat", provider: "claude-code"});
  const api = new ClientReadAPI(store);
  const insert = (session, index, type, text, extra = {}) => seed.upsertTimelineItemProjection(session.id, {
    id: "message:" + index, turnId: "turn:one", type, text, createdAt: `2026-09-30T10:00:0${index}Z`, ...extra
  });
  insert(task, 1, "userMessage", "PRIVATE prompt");
  insert(task, 2, "agentMessage", "PRIVATE raw", {
    presentationRole: "final_answer", presentationText: "## **完成**\n请看 [结果](https://example.com)"
  });
  insert(task, 3, "agentMessage", "PRIVATE notes", {presentationRole: "commentary"});
  insert(task, 4, "agentMessage", "PRIVATE reasoning", {presentationRole: "reasoning"});
  insert(task, 5, "toolCall", "PRIVATE tool");
  insert(chat, 1, "agentMessage", "文字".repeat(100));
  const page = (await api.list("sessions", new URLSearchParams())).items;
  for (const rows of [page, (await api.realtimeSnapshot()).sessions, (await store.readClientInventoryChanges(null)).upserts.sessions]) {
    assert.equal(rows.find(row => row.id === task.id).replyPreview, "完成 请看 结果");
    const bot = rows.find(row => row.id === chat.id);
    assert.equal(bot.providerId, "claude-code");
    assert.equal(bot.replyPreview.length, 96);
    assert.ok(bot.replyPreview.endsWith("…"));
    assert.equal(JSON.stringify(rows).includes("PRIVATE"), false);
  }
  const desktop = (await store.readClientControlPlaneSnapshot({})).state.sessions;
  assert.equal(desktop.find(row => row.id === chat.id).replyPreview, page.find(row => row.id === chat.id).replyPreview);
  const hierarchy = () => seed.readOwnedSessionHierarchyPage(task.projectId).workerSessions
    .find(row => row.logicalSessionId === task.logicalSessionId);
  assert.equal(hierarchy().providerId, task.external.provider);
  assert.equal(hierarchy().replyPreview, "完成 请看 结果");
  assert.equal(Object.hasOwn(hierarchy(), "bindingId"), false);
  assert.equal(desktop.find(row => row.id === task.id).replyPreview, "完成 请看 结果");
  const desktopPage = await store.readClientSessionPage({limit: 50}, {});
  assert.equal(desktopPage.items.find(row => row.id === task.id).replyPreview, "完成 请看 结果");
  insert(task, 6, "userMessage", "PRIVATE next question", {turnId: "turn:two"});
  assert.equal((await store.readClientControlPlaneEntity("session", task.id, {})).replyPreview, null);
  assert.equal(hierarchy().replyPreview, null);
  const next = (await api.list("sessions", new URLSearchParams())).items;
  assert.equal(next.find(row => row.id === task.id).replyPreview, null);
  insert(chat, 2, "userMessage", "PRIVATE follow-up");
  insert(chat, 3, "agentMessage", "正在查找资料", {presentationRole: "commentary"});
  assert.equal((await api.realtimeSnapshot()).sessions.find(row => row.id === chat.id).replyPreview, "正在查找资料");
  assert.equal((await store.readClientControlPlaneEntity("session", chat.id, {})).replyPreview, "正在查找资料");
});

test("session list deltas show commentary until the final reply without advancing message order", async t => {
  const {seed, store, addSession} = await clientProjectionFixture(t);
  const session = addSession();
  const projector = new ProviderEventProjector({store: seed});
  const binding = {sessionId: session.id, logicalSessionId: session.logicalSessionId,
    providerId: "provider:test", bindingId: "binding:preview", routingVersion: 1, isCurrentRoute: true};
  const turnId = "turn:preview";
  const time = n => `2099-01-01T00:00:0${n}.000Z`;
  function project(n, type, item) {
    const revision = seed.stateRevision();
    projector.project({binding, event: {...binding, type, turnId, providerEventId: "event:" + n,
      occurredAt: time(n), receivedAt: time(n), itemId: item?.id,
      payload: item ? {item: {turnId, type: "agentMessage", createdAt: time(n), ...item}} : {}}});
    return revision;
  }
  project(0, "turn.started");
  seed.appendSessionEvent({eventId: "prompt", sessionId: session.id, type: "user.message.accepted",
    createdAt: time(1), payload: {}});
  async function check(revision, expected) {
    for (const delta of [await store.readClientControlPlaneChanges(revision, {}),
      await store.readClientInventoryChanges(revision)]) {
      const row = delta.upserts.sessions.find(row => row.id === session.id);
      assert.equal(row.replyPreview, expected);
      assert.equal(row.sortAt, time(1));
      assert.equal(row.lastMessageAt, time(1));
    }
    const worker = seed.readOwnedSessionHierarchyPage(session.projectId).workerSessions
      .find(row => row.logicalSessionId === session.logicalSessionId);
    assert.equal(worker.replyPreview, expected);
  }
  const note = {id: "note", presentationRole: "commentary", text: "正在检查"};
  await check(project(2, "assistant.message.delta", note), "正在检查");
  await check(project(3, "assistant.message.completed", {...note, text: "正在检查项目"}), "正在检查项目");
  const revision = project(4, "assistant.message.completed", {...note, id: "next", text: "raw",
    presentationText: "**正在验证**\n第二项"});
  for (const [id, item] of [
    ["reasoning", {presentationRole: "reasoning", text: "private"}],
    ["tool", {type: "toolCall", text: "private"}],
    ["queued", {type: "userMessage", text: "queued prompt", queuePending: true}],
    ["answer", {presentationRole: "final_answer", text: ""}]
  ]) {
    seed.upsertTimelineItemProjection(session.id, {...binding, turnId, type: "agentMessage",
      createdAt: time(5), ...item, id});
  }
  await check(revision, "正在验证 第二项");
  await check(project(6, "assistant.message.delta", {id: "answer", presentationRole: "final_answer",
    text: "最终结果"}), "最终结果");
  await check(project(7, "assistant.message.completed", {...note, id: "late"}), "最终结果");
  seed.upsertTimelineItemProjection(session.id, {id: "new", turnId: "turn:next", type: "userMessage",
    text: "next question", createdAt: time(8)});
  assert.equal((await store.readClientControlPlaneEntity("session", session.id, {})).replyPreview, null);
});

test('device inventory restores a failed session for review without a message preview and retains its cursor',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession();
 f.seed.upsertTimelineItemProjection(session.id,{id:'answer:1',type:'agentMessage',text:'reply',createdAt:'2026-09-30T10:00:00Z'});
 f.seed.appendSessionEvent({eventId:'cursor:answer',sessionId:session.id,type:'CodexThreadCompleted',surface:false,payload:{hasAgentMessage:true},createdAt:'2026-09-30T10:00:00Z'});
 const api=new ClientReadAPI(f.store),cursor=f.seed.listSessionMessageCursors([session.id]).get(session.id);
 const row=(await api.list('sessions',new URLSearchParams())).items[0];
 assert.equal(row.lastAgentMessageSequence,cursor.lastAgentMessageSequence);assert.equal(row.lastReadMessageSequence,cursor.lastReadMessageSequence);
 assert.equal(row.lastMessageAt,'2026-09-30T10:00:00Z');
 f.seed.createScheduledSessionTask({automationId:'scheduled:projection',logicalSessionId:session.logicalSessionId,message:{type:'text',text:'Wake'},scheduleType:'once',runAt:'2027-09-06T00:00:00.000Z',nextRunAt:'2027-09-06T00:00:00.000Z',expiresAt:'2027-09-07T00:00:00.000Z',intervalSeconds:null,timezone:'UTC',missedPolicy:'coalesce_once',sourceType:'session',sourceId:session.logicalSessionId,environment:environmentName});

 for(const status of ['deleting','delete_failed',null]){
  f.seed.markWorkerSessionDeletion(f.task.id, status);
  const projected=(await api.list('workerSessions',new URLSearchParams())).items.find(row=>row.id===f.task.id);
  const visible=(await api.list('sessions',new URLSearchParams())).items.find(row=>row.id===session.id);
  if (status === 'deleting') {
    assert.equal(projected,undefined);
    assert.equal(visible,undefined);
  } else if (status === 'delete_failed') {
    assert.equal(projected.deletionStatus,status);
    assert.equal(projected.currentSessionId,session.id);
    assert.equal(visible.deletionStatus,status);
    assert.equal(visible.replyPreview,null);
  } else {
    assert.equal(projected.hasPendingScheduledWake,true);
    assert.equal(visible.lastAgentMessageSequence,cursor.lastAgentMessageSequence);
  }
 }
});

test("desktop and device shortcuts follow the owning session without loading its inspector", async t => {
  const { seed, store, addSession } = await clientProjectionFixture(t);
  const owner = addSession();
  const other = addSession("session:chat", {sessionKind: "assistantChat", workerSessionId: null});
  const logicalSessionId = owner.logicalSessionId;
  const create = (automationId, changes = {}) => seed.createScheduledSessionTask({
    automationId, logicalSessionId, scheduleType: "condition", timezone: "UTC",
    sourceType: "session", sourceId: logicalSessionId, message: {text: "private schedule body"},
    missedPolicy: "coalesce_once", environment: environmentName, ...changes
  });
  const before = seed.stateRevision();
  create("scheduled:active");
  create("scheduled:expired", {expiresAt: "2000-01-01T00:00:00.000Z"});
  create("scheduled:elsewhere", {environment: "another-environment"});
  const desktop = await store.readClientControlPlaneSnapshot({});
  const device = await store.readClientInventorySnapshot();
  for (const sessions of [desktop.state.sessions, device.sessions]) {
    assert.equal(sessions.find(row => row.id === owner.id).activeScheduledTaskCount, 1);
    assert.equal(sessions.find(row => row.id === other.id).activeScheduledTaskCount, 0);
    assert.doesNotMatch(JSON.stringify(sessions), /private schedule body/);
  }
  assert.equal(desktop.state.sessions.find(row => row.id === owner.id).hasPendingScheduledWake, false);
  async function expectCount(after, count) {
    const full = await store.readClientControlPlaneChanges(after, {});
    const mobile = await store.readClientInventoryChanges(after);
    for (const change of [full, mobile]) {
      assert.deepEqual(change.upserts.sessions.map(row => [row.id, row.activeScheduledTaskCount]), [[owner.id, count]]);
    }
  }
  await expectCount(before, 1);
  const first = seed.stateRevision();
  create("scheduled:second", {nextRunAt: "2099-01-01T00:00:00.000Z"});
  await expectCount(first, 2);
  const both = seed.stateRevision();
  seed.updateScheduledSessionTask("scheduled:active", {status: "completed"});
  seed.updateScheduledSessionTask("scheduled:second", {status: "cancelled", nextRunAt: null});
  await expectCount(both, 0);
});

test("archived device rows are paged as Sessions with their individual titles", async t => {
  const f = await clientProjectionFixture(t);
  const api = new ClientReadAPI(f.store);
  for (const id of ["session:old", "session:older"]) {
    f.addSession(id, {sessionKind:"assistantChat"});
    f.seed.archiveSession(id, true);
  }
  f.addSession("session:active");
  const first = await api.list("sessions", new URLSearchParams("archived=true&limit=1"));
  assert.equal(first.items.length, 1);
  assert.equal(first.hasMore, true);
  await assert.rejects(api.list("sessions", new URLSearchParams({cursor:first.nextCursor})), {code:"INVALID_CURSOR"});
  const second = await api.list("sessions", new URLSearchParams({archived:"true", cursor:first.nextCursor}));
  assert.deepEqual([first, second].map(page => page.items[0].id).sort(), ["session:old", "session:older"]);
});

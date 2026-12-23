import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InitialMessageTitleService } from '../src/application/initialMessageTitleService.mjs';
import { CorptieStore } from '../src/store/corptieStore.mjs';
import { AsyncCorptieStore } from '../src/store/asyncCorptieStore.mjs';
const envelope = { sessionId: 'session:title', messageId: 'm' };
function fixture(run = async () => ({ text: '修复消息布局' })) {
  let session = { id: 'session:title', title: '新任务_abc123', workerSessionId: 'session:title' };
  let task = { id: 'session:title', title: session.title, auto_title_enabled: 1 };
  const events = [], calls = [], reads = [];
  let version = 1, committed = false;
  const service = new InitialMessageTitleService({
    store: {
      readInitialMessageTitleSnapshot: async input => {
        reads.push(input);
        return committed ? null : { session: structuredClone(session), messageText: '请修复消息布局', expected: { version } };
      },
      commitInitialMessageTitle: async (expected, title) => {
        if (expected.version !== version) return { applied: false };
        committed = true;
        session = { ...session, title }; task = { ...task, title };
        return { applied: true, session, task };
      }
    },
    backgroundAgent: { run: input => { calls.push(input); return run(input); } },
    emitEvent: (...args) => events.push(args)
  });
  return { service, calls, events, reads, session: () => session, task: () => task,
    rename: title => { version++; session = { ...session, title }; } };
}
test('title generation is hidden, no-tools and updates matching temporary task and Session titles', async () => {
  const f = fixture();
  await f.service.generate(envelope);
  assert.equal(f.calls[0].executionPolicy, 'no-tools');
  assert.deepEqual(f.calls[0].allowedRoots, []);
  assert.equal(f.session().title, '修复消息布局');
  assert.equal(f.task().title, f.session().title);
  assert.deepEqual(f.events.map(([type]) => type), ['WorkerSessionChanged', 'SessionRenamed']);
});
test('manual rename during generation wins, and a failed Provider has a local fallback', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const pending = f.service.generate(envelope);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  f.rename('用户标题'); release({ text: '模型标题' }); await pending;
  assert.equal(f.session().title, '用户标题'); assert.equal(f.events.length, 0);
  const failed = fixture(async () => { throw new Error('unavailable'); });
  await failed.service.generate(envelope);
  assert.equal(failed.session().title, '请修复消息布局');
});
test('acceptance callback does not synchronously read messages or dispatch and coalesces pending deliveries', async () => {
  const f = fixture();
  f.service.onCommittedMessageDelivery(envelope);
  f.service.onCommittedMessageDelivery(envelope);
  assert.equal(f.calls.length, 0); assert.equal(f.reads.length, 0); assert.equal(f.service.pending.size, 1);
  while (f.service.pending.size) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.calls.length, 1);
  f.service.onCommittedMessageDelivery(envelope);
  while (f.service.pending.size) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.calls.length, 1);
});

async function workerFixture(t, { rejectProjection = false, fault = false, standalone = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'corptie-initial-title-'));
  const paths = { dbPath: join(directory, 'state.sqlite'), configPath: join(directory, 'config.json'), dataRoot: directory };
  const seed = new CorptieStore(paths);
  let store;
  t.after(async () => { await store?.close(); await seed.close().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  await seed.initialize();
  seed.createAgent({ id: 'agent:title', name: 'Title', role: 'independentContributor' });
  seed.createProject({ id: 'work:title', name: 'Title', contributorAgentIds: ['agent:title'] });
  if (!standalone) seed.createWorkerSession({ id: 'session:title', projectId: 'work:title', title: '新任务_abc123', mainAgentId: 'agent:title' });
  seed.createSession({ id: 'session:title', title: standalone ? '新对话_abc123' : '新任务_abc123',
    provider: 'provider:test', agentId: 'agent:title', sessionKind: standalone ? 'assistantChat' : 'worker',
    ...(standalone ? {} : { projectId: 'work:title', workerSessionId: 'session:title' }) });
  const route = seed.createLogicalSessionRoute({ logicalSessionId: 'session:title', legacySessionId: 'session:title',
    providerId: 'provider:test', providerThreadId: 'native:title', providerSessionId: 'native:title',
    boundCwd: directory, sessionName: standalone ? '新对话_abc123' : '新任务_abc123' });
  seed.createUserMessageDelivery({ deliveryId: 'delivery:m', messageId: 'm', sessionId: 'session:title', binding: route.activeBinding,
    agentId: 'agent:title', text: '请修复消息布局', content: { text: '请修复消息布局', images: [] }, source: { type: 'desktop' } });
  if (rejectProjection) seed.db.run(`CREATE TRIGGER reject_initial_title BEFORE UPDATE OF title ON sessions
    BEGIN SELECT RAISE(ABORT, 'title projection fault'); END;`);
  await seed.close();
  const open = async (injectFault = false) => {
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000,
      ...(injectFault ? { createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs', import.meta.url)),
        writeTimeoutMs: 250, config: { messageDomainTestFault: { method: 'commitInitialMessageTitle', delayMs: 1000 } } } : {}) });
    await store.initialize();
    return store;
  };
  await open(fault);
  return { get store() { return store; }, reopen: async () => { await store.close(); return open(); } };
}

test('the real writer commits derived Task, Session and route titles together', { timeout: 40000 }, async t => {
  const f = await workerFixture(t), events = [];
  const service = new InitialMessageTitleService({ store: f.store,
    backgroundAgent: { run: async () => ({ text: '修复消息布局' }) }, emitEvent: (...args) => events.push(args) });
  await service.generate(envelope);
  assert.equal((await f.store.getWorkerSession('session:title')).title, '修复消息布局');
  assert.equal((await f.store.getSession('session:title')).title, '修复消息布局');
  assert.equal((await f.store.getLogicalSession('session:title')).sessionName, '修复消息布局');
  assert.deepEqual(events.map(([type]) => type), ['WorkerSessionChanged', 'SessionRenamed']);
  assert.equal(await f.store.readInitialMessageTitleSnapshot(envelope), null);
});

test('a rejected priority change leaves the pending title intact', { timeout: 40000 }, async t => {
  const f = await workerFixture(t);
  const before = await f.store.readInitialMessageTitleSnapshot(envelope);
  await assert.rejects(f.store.projectTaskUpdateWorkerSession('session:title', { priority: 'low' }),
    { code: 'UNKNOWN_PATCH_FIELD' });
  assert.equal((await f.store.commitInitialMessageTitle(before.expected, '生成标题')).applied, true);
  assert.equal((await f.store.getWorkerSession('session:title')).title, '生成标题');
  assert.equal((await f.store.getLogicalSession('session:title')).sessionName, '生成标题');
});

test('a manual Session rename wins the real writer CAS while background generation is in flight', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { standalone: true });
  const before = await f.store.readInitialMessageTitleSnapshot(envelope);
  await f.store.renameSession('session:title', '用户标题');
  assert.equal((await f.store.commitInitialMessageTitle(before.expected, '过期标题')).applied, false);
  assert.equal((await f.store.getSession('session:title')).title, '用户标题');
});

test('a late Session title write failure rolls back Task and Session title changes and publishes no success', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { rejectProjection: true }), events = [];
  const before = await f.store.getWorkerSession('session:title');
  const service = new InitialMessageTitleService({ store: f.store,
    backgroundAgent: { run: async () => ({ text: '不能部分保存' }) }, emitEvent: (...args) => events.push(args) });
  await service.generate(envelope);
  assert.equal((await f.store.getWorkerSession('session:title')).ownership_revision, before.ownership_revision);
  assert.equal((await f.store.getSession('session:title')).title, before.title);
  assert.equal((await f.store.getLogicalSession('session:title')).sessionName, before.title);
  const remaining = await f.store.readInitialMessageTitleSnapshot(envelope);
  assert.ok(remaining, 'a rolled-back write has no success receipt');
  assert.equal(remaining.expected.storedTitle, before.title, 'the stored Session row also rolls back');
  assert.deepEqual(events, []);
});

test('a lost title acknowledgement is recovered from its commit receipt and published only once', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { fault: true }), events = [];
  let generations = 0;
  const service = new InitialMessageTitleService({ store: f.store,
    backgroundAgent: { run: async () => { generations++; return { text: '已持久保存' }; } },
    emitEvent: (...args) => events.push(args) });
  await service.generate(envelope);
  assert.equal((await f.store.getWorkerSession('session:title')).title, '已持久保存');
  assert.equal((await f.store.getSession('session:title')).title, '已持久保存');
  assert.deepEqual(events.map(([type]) => type), ['WorkerSessionChanged', 'SessionRenamed']);
  const version = (await f.store.getWorkerSession('session:title')).ownership_revision;
  service.store = await f.reopen();
  await service.generate(envelope);
  assert.equal(generations, 1);
  assert.equal((await f.store.getWorkerSession('session:title')).ownership_revision, version);
  assert.deepEqual(events.map(([type]) => type), ['WorkerSessionChanged', 'SessionRenamed']);
});

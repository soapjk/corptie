import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InitialMessageTitleService } from '../src/application/initialMessageTitleService.mjs';
import { CorptieStore } from '../src/store/corptieStore.mjs';
import { AsyncCorptieStore } from '../src/store/asyncCorptieStore.mjs';
const envelope = { sessionId: 's', messageId: 'm' };
function fixture(run = async () => ({ text: '修复消息布局' })) {
  let session = { id: 's', title: '新任务_abc123', taskId: 't' };
  let task = { id: 't', title: session.title, auto_title_enabled: 1 };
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
  assert.deepEqual(f.events.map(([type]) => type), ['TaskChanged', 'SessionRenamed']);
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
  seed.createWork({ id: 'work:title', name: 'Title', contributorAgentIds: ['agent:title'] });
  seed.createTask({ id: 't', workId: 'work:title', title: '新任务_abc123', mainAgentId: 'agent:title' });
  seed.createSession({ id: 's', title: standalone ? '新对话_abc123' : '新任务_abc123',
    provider: 'provider:test', agentId: 'agent:title', sessionKind: standalone ? 'assistantChat' : 'worker',
    ...(standalone ? {} : { workId: 'work:title', taskId: 't' }) });
  const route = seed.createLogicalSessionRoute({ logicalSessionId: 'logical:title', legacySessionId: 's',
    providerId: 'provider:test', providerThreadId: 'native:title', providerSessionId: 'native:title',
    boundCwd: directory, sessionName: standalone ? '新对话_abc123' : '新任务_abc123' });
  seed.createUserMessageDelivery({ deliveryId: 'delivery:m', messageId: 'm', sessionId: 's', binding: route.activeBinding,
    agentId: 'agent:title', text: '请修复消息布局', content: { text: '请修复消息布局', images: [] }, source: { type: 'desktop' } });
  if (rejectProjection) seed.db.run(`CREATE TRIGGER reject_initial_title BEFORE UPDATE OF session_name ON logical_sessions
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
  assert.equal((await f.store.getTask('t')).title, '修复消息布局');
  assert.equal((await f.store.getSession('s')).title, '修复消息布局');
  assert.equal((await f.store.getLogicalSession('logical:title')).sessionName, '修复消息布局');
  assert.deepEqual(events.map(([type]) => type), ['TaskChanged', 'SessionRenamed']);
  assert.equal(await f.store.readInitialMessageTitleSnapshot(envelope), null);
});

test('Task version drift rejects an old title even when its temporary name is unchanged', { timeout: 40000 }, async t => {
  const f = await workerFixture(t);
  const before = await f.store.readInitialMessageTitleSnapshot(envelope);
  await f.store.workTaskUpdateTask('t', { autoTitleEnabled: true });
  const changed = await f.store.getTask('t');
  assert.notEqual(changed.resource_version, before.expected.task.resourceVersion);
  assert.deepEqual(await f.store.commitInitialMessageTitle(before.expected, '过期标题'), { applied: false, reason: 'context_changed' });
  assert.equal((await f.store.getTask('t')).title, '新任务_abc123');
  assert.equal((await f.store.getLogicalSession('logical:title')).sessionName, '新任务_abc123');
});

test('a manual Session rename wins the real writer CAS while background generation is in flight', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { standalone: true });
  const before = await f.store.readInitialMessageTitleSnapshot(envelope);
  await f.store.renameSession('s', '用户标题');
  assert.equal((await f.store.commitInitialMessageTitle(before.expected, '过期标题')).applied, false);
  assert.equal((await f.store.getSession('s')).title, '用户标题');
});

test('a late route-title failure rolls back Task and Session title changes and publishes no success', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { rejectProjection: true }), events = [];
  const before = await f.store.getTask('t');
  const service = new InitialMessageTitleService({ store: f.store,
    backgroundAgent: { run: async () => ({ text: '不能部分保存' }) }, emitEvent: (...args) => events.push(args) });
  await service.generate(envelope);
  assert.equal((await f.store.getTask('t')).resource_version, before.resource_version);
  assert.equal((await f.store.getSession('s')).title, before.title);
  assert.equal((await f.store.getLogicalSession('logical:title')).sessionName, before.title);
  const remaining = await f.store.readInitialMessageTitleSnapshot(envelope);
  assert.ok(remaining, 'a rolled-back write has no success receipt');
  assert.equal(remaining.expected.storedTitle, before.title, 'the stored Session row also rolls back');
  assert.equal(remaining.expected.logical.session_name, before.title, 'the stored route name also rolls back');
  assert.deepEqual(events, []);
});

test('lost title COMMIT acknowledgement publishes no success and a restart does not regenerate or overwrite', { timeout: 40000 }, async t => {
  const f = await workerFixture(t, { fault: true }), events = [];
  let generations = 0;
  const service = new InitialMessageTitleService({ store: f.store,
    backgroundAgent: { run: async () => { generations++; return { text: '已持久保存' }; } },
    emitEvent: (...args) => events.push(args) });
  await service.generate(envelope);
  assert.equal((await f.store.getTask('t')).title, '已持久保存');
  assert.equal((await f.store.getSession('s')).title, '已持久保存');
  assert.deepEqual(events, [], 'an unknown commit never emits an acknowledged success');
  const version = (await f.store.getTask('t')).resource_version;
  service.store = await f.reopen();
  await service.generate(envelope);
  assert.equal(generations, 1);
  assert.equal((await f.store.getTask('t')).resource_version, version);
  assert.deepEqual(events, []);
});

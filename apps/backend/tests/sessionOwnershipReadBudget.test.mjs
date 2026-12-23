import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionRouteRepository } from '../src/store/repositories/sessionRouteRepository.mjs';
import { clientProjectionFixture } from './helpers/clientProjectionFixture.mjs';

test('canonical identity and binding reuse one read without legacy ownership queries', () => {
  let reads = 0;
  const repository = new SessionRouteRepository({
    selectOne: sql => {
      reads++;
      return { logical_session_id: 'logical:one', legacy_session_id: 'old-session',
        title: 'canonical title', project_id: 'project', lifecycle_state: 'in_progress',
        session_kind: 'worker', role_id: 'role', ordinary:1, projection_agent:'role', projection_id:'old-session',
        projection_project:'project', projection_kind:'worker', routing_version: 8,
        binding_id: 'binding', provider_thread_id: 'thread', active_thread_id: 'thread',
        binding_routing_version: sql.includes("AS projection_id") ? 8 : 7, state: 'active', permission_snapshot_json: '{"mode":"workspace"}' };
    },
    getSession: () => { throw new Error('unexpected legacy projection read'); },
    getWorkerSession: () => { throw new Error('unexpected WorkerSession ownership read'); }
  });
  const session = repository.getLogicalSession('logical:one');
  assert.equal(reads, 1);
  assert.equal(session.title, 'canonical title');
  assert.equal(session.activeBinding.routingVersion, 7);
  assert.equal(session.routingVersion, 8);
  assert.deepEqual(session.activeBinding.permissionSnapshot, { mode: 'workspace' });
  const ownership = repository.assertLogicalProjectSessionBinding('logical:one');
  assert.equal(reads, 2);
  assert.equal(ownership.workerSessionId, 'logical:one');
  assert.equal(ownership.sessionId, 'old-session');
  assert.equal(ownership.projectId, 'project');
  assert.deepEqual(repository.getLogicalSessionByLegacySessionId('old-session'),session);
  assert.equal(reads, 3);
});

test('worker lists and message windows keep a constant ownership read budget as the page grows', async t => {
  const { seed, project, addSession } = await clientProjectionFixture(t);
  const first = addSession();
  const bindingId = seed.getLogicalSession(first.id).activeBinding.bindingId;
  const size = 32;
  for (let i = 0; i < size; i++) {
    if (i) addSession(`session:budget-${i}`);
    seed.upsertTimelineItemProjection(first.id, {
      id: `message-${i}`, turnId: `turn-${i}`, bindingId, type: 'userMessage', text: `Message ${i}`,
      status: 'consumed', turnStatus: 'completed', createdAt: new Date(1700000000000 + i).toISOString()
    });
  }
  const reads = ['get', 'all', 'iterate'].map(name => t.mock.method(seed.db, name).mock);
  function measure(read, limit) {
    for (const mock of reads) mock.resetCalls();
    const rows = read(limit);
    assert.equal(rows.length, limit);
    const queries = reads.flatMap(mock => mock.calls.map(call => call.arguments[0]));
    assert.ok(queries.length);
    for (const sql of queries) {
      assert.doesNotMatch(sql, /\b(tasks|task_presentation|legacy_session_resolution|session_ownership_migration|session_ownership_state|historical_task_id)\b/i);
    }
    // Turn clocks and history visibility have their own unrelated reads. Count only
    // statements that can resolve an owner, including the batched handler projection.
    return queries.filter(sql => /\b(?:FROM|JOIN)\s+(?:logical_sessions|sessions|projects|session_creation_origins|provider_thread_bindings|session_delivery_worktrees)\b/i.test(sql));
  }
  const list = limit => {
    const { items } = seed.listSessionPage({ projectId: project.id, sessionKind: 'worker', limit });
    assert.ok(items.every(row => row.workerSessionId === row.id && row.logicalSessionId === row.id));
    return items;
  };
  for (const limit of [1, size]) {
    const queries = measure(list, limit);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /JOIN logical_sessions projection_logical/i);
    const ids = Array.from({length:limit}, (_,i) => i ? 'session:budget-' + i : first.id);
    const batch = measure(() => {
      const { items } = seed.listSessionPage({sessionIds:ids, limit});
      assert.deepEqual(new Set(items.map(row => row.id)), new Set(ids));
      return items;
    }, limit);
    assert.equal(batch.length, 1);
    assert.match(batch[0], /sessions.id IN \(SELECT value FROM json_each/i);
  }
  for (const read of [
    limit => seed.getItems(first.id, limit),
    limit => seed.getLatestTimelineItemWindow(first.id, { limit }).items
  ]) {
    const small = measure(read, 1);
    assert.equal(small.filter(sql => /\blogical_sessions\b/i.test(sql)).length, 1);
    assert.ok(small.some(sql => /FROM coordination_requests/i.test(sql) && /json_each/i.test(sql)));
    assert.deepEqual(measure(read, size), small);
  }
});

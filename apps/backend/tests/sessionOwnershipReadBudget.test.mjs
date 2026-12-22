import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionRouteRepository } from '../src/store/repositories/sessionRouteRepository.mjs';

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

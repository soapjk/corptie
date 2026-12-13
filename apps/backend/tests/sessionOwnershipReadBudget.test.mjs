import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionRouteRepository } from '../src/store/repositories/sessionRouteRepository.mjs';

test('canonical identity and binding reuse one read without legacy ownership queries', () => {
  let reads = 0;
  const repository = new SessionRouteRepository({
    getDatabase: () => ({ sessionWorkTable: 'tasks' }),
    selectOne: () => {
      reads++;
      return { logical_session_id: 'logical:one', legacy_session_id: 'old-session',
        title: 'canonical title', project_id: 'project', lifecycle_state: 'in_progress', owner_lifecycle: 'in_progress',
        session_kind: 'worker', owner_agent_id: 'role', routing_version: 8,
        binding_id: 'binding', provider_thread_id: 'thread', active_thread_id: 'thread',
        binding_routing_version: 7, state: 'active', permission_snapshot_json: '{"mode":"workspace"}' };
    },
    getSession: () => { throw new Error('unexpected legacy projection read'); },
    getTask: () => { throw new Error('unexpected Task ownership read'); }
  });
  const session = repository.getLogicalSession('logical:one');
  assert.equal(reads, 1);
  assert.equal(session.title, 'canonical title');
  assert.equal(session.activeBinding.routingVersion, 7);
  assert.equal(session.routingVersion, 8);
  assert.deepEqual(session.activeBinding.permissionSnapshot, { mode: 'workspace' });
  const ownership = repository.assertLogicalProjectSessionBinding('logical:one');
  assert.equal(reads, 2);
  assert.equal(ownership.taskId, null);
  assert.equal(ownership.projectId, 'project');
});

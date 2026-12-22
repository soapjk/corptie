import test from 'node:test';
import assert from 'node:assert/strict';
import { clientProjectionFixture } from './helpers/clientProjectionFixture.mjs';
import { sessionOwnershipDTO } from '../src/application/sessionOwnershipDTO.mjs';
import { presentSessionManagement, clientSessionOwnershipCommand } from '../src/application/clientSessionOwnershipCommands.mjs';

test('worker identity follows the logical Session and never exposes Provider metadata', () => {
  const owner = {id:'logical:route',workerSessionId:'logical:route',sessionKind:'worker',logicalSessionId:'logical:route',ownershipRevision:4,
    parentWorkerSessionId:'logical:parent',parentLogicalSessionId:'logical:parent',projectId:'p',title:'Original',
    updatedAt:'2026-12-10T00:00:00Z',executionStatus:'idle',priority:'medium',lifecycleState:'todo',
    permissionSnapshotJson:'secret',providerSessionId:'native-secret'};
  for (const dto of [sessionOwnershipDTO(owner),presentSessionManagement(owner).workerSession]) {
    assert.equal(dto.id,'logical:route');assert.equal(dto.logicalSessionId,'logical:route');
    assert.equal(dto.parentWorkerSessionId,'logical:parent');assert.equal(dto.updatedAt,owner.updatedAt);
    assert.equal(dto.workerSessionId, dto.id);
    assert.equal(dto.ownershipRevision, 4);
    assert.equal('resourceKind' in dto, false);
    assert.equal(dto.executionStatus,'idle');assert.equal('permissionSnapshotJson' in dto,false);
    assert.equal('providerSessionId' in dto,false);
  }
  const fresh=sessionOwnershipDTO({...owner,logicalSessionId:'session:chat',workerSessionId:null,sessionKind:'projectChat'});
  assert.equal(fresh.id,'session:chat');assert.equal(fresh.workerSessionId,null);assert.equal(fresh.sessionKind,'projectChat');
});

test('deletion without a resource lifecycle flow never falls through to a tombstone', async () => {
  const api={store:{getSessionOwnership:()=>({id:'logical:r',logicalSessionId:'logical:r',workerSessionId:null}),
    tombstoneOwnedSession:()=>{throw new Error('must not tombstone');}}};
  await assert.rejects(clientSessionOwnershipCommand(api,{},'logical:r','delete',{
    requestId:'request_123',mode:'force',deleteWorktree:true,stopRunning:true,acknowledgeDataLoss:true
  },()=>({})),{code:'SESSION_DELETION_FLOW_REQUIRED'});
});

test('title targeting refuses other projections even within the same project', async t => {
  const f = await clientProjectionFixture(t);
  const session = f.addSession();
  const other = f.addSession('session:other');
  const id = session.workerSessionId;
  const owner = () => f.seed.getSessionOwnership(id);
  f.seed.patchOwnedSessionMetadata(id, {title:'changed', titleSessionId:session.id}, owner().routingVersion);
  const before = owner();
  assert.equal(before.title, 'changed');
  const otherBefore = f.seed.getSessionOwnership(other.workerSessionId);
  assert.throws(() => f.seed.patchOwnedSessionMetadata(id, {title:'wrong',titleSessionId:other.id}, before.routingVersion));
  assert.equal(owner().ownershipRevision, before.ownershipRevision);
  assert.equal(f.seed.getSessionOwnership(other.workerSessionId).title, otherBefore.title);
});

test('project-scoped hierarchy accepts only live worker parents in the same project', async t => {
  const f = await clientProjectionFixture(t);
  const create = (name, parentLogicalSessionId = null) => f.seed.createOwnedSession({
    logicalSessionId:'session:' + name, title:name, projectId:f.project.id, sessionKind:'worker',
    agentId:f.agent.agentId, providerId:'provider:test', parentLogicalSessionId
  });
  const parent = create('root');
  const child = create('leaf', parent.logicalSessionId);
  const children = project => f.seed.readOwnedSessionHierarchyPage(project, [['parentLogicalSessionId', parent.logicalSessionId]]);
  const page = children(f.project.id);
  assert.deepEqual(page.workerSessions.map(row => row.id), [child.logicalSessionId]);
  assert.equal(page.workerSessions[0].parentWorkerSessionId, parent.logicalSessionId);
  assert.equal(page.ancestors[0].parentWorkerSessionId, null);
  assert.throws(() => children('work:other'), {code:'SESSION_PARENT_UNAVAILABLE',statusCode:404});
  for (const change of ["session_kind='projectChat'", "deleted_at='2026-10-01T00:00:00Z'"]) {
    f.seed.db.run('SAVEPOINT invalid');
    try {
      f.seed.db.run('UPDATE logical_sessions SET ' + change + ' WHERE logical_session_id=?', [parent.logicalSessionId]);
      assert.throws(() => children(f.project.id), {code:'SESSION_PARENT_UNAVAILABLE',statusCode:404});
    } finally {
      f.seed.db.run('ROLLBACK TO invalid');
      f.seed.db.run('RELEASE invalid');
    }
  }
});

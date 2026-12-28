import test from 'node:test';
import assert from 'node:assert/strict';
import { clientProjectionFixture } from './helpers/clientProjectionFixture.mjs';
import { createAsyncSessionToolContextResolver } from '../src/application/sessionToolScope.mjs';
import { TaskWorktreeHierarchyService } from '../src/application/taskWorktreeHierarchyService.mjs';

function worker(fixture, name, parent = null, extra = {}) {
  return fixture.seed.createOwnedSession({
    logicalSessionId: 'logical:' + name, projectId: fixture.project.id, title: name, sessionKind: 'worker',
    parentLogicalSessionId: parent?.logicalSessionId ?? null, agentId: fixture.agent.agentId,
    providerId: 'provider:test', ...extra
  });
}

test('three levels of native workers preserve Work, paginate scoped children and use a single logical identity', async t => {
  const f = await clientProjectionFixture(t);
  const { seed, project } = f;
  const root = worker(f,'root');
  const child = worker(f,'child',root);
  assert.throws(()=>worker(f,'nested',child), {code:'CHILD_TASK_MANAGEMENT_FORBIDDEN'});
  const leaf = worker(f,'leaf');
  assert.throws(()=>seed.updateSessionOwnership(leaf.logicalSessionId,{title:'leaf',projectId:project.id,
    lifecycleState:'in_progress',expectedRoutingVersion:1,parentLogicalSessionId:child.logicalSessionId}),{code:'CHILD_TASK_MANAGEMENT_FORBIDDEN'});
  seed.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[child.logicalSessionId,leaf.logicalSessionId]);
  const sibling = worker(f,'sibling',root);
  const discussion = worker(f,'discussion',null,{ sessionKind: 'projectChat' });
  assert.ok(seed.getSession(sibling.id).sortOrder < seed.getSession(child.id).sortOrder);
  assert.equal(root.workerSessionId,root.logicalSessionId);
  assert.equal(root.parentLogicalSessionId,null);
  assert.equal('resourceKind' in root,false);
  assert.deepEqual(new Set(seed.listWorkerSessions().map(row => row.id)), new Set([f.task.id,root.id,child.id,leaf.id,sibling.id]));
  assert.deepEqual(seed.sessionAssociationIssues(),[]);
  assert.deepEqual(seed.readOwnedSessionHierarchyPage(project.id).workerSessions.map(row => row.logicalSessionId),[root.logicalSessionId]);
  const options = [['parentLogicalSessionId',root.logicalSessionId],['limit','1']];
  seed.appendSessionEvent({eventId:'first:input',sessionId:sibling.id,type:'SessionUserMessageCreated',
    payload:{},createdAt:'2099-01-01T10:00:00Z'});
  const first = seed.readOwnedSessionHierarchyPage(project.id,options);
  assert.equal(first.workerSessions[0].logicalSessionId,sibling.logicalSessionId);
  assert.equal(first.workerSessions[0].sortAt,'2099-01-01T10:00:00.000Z');
  assert.equal(first.hasMore,true);
  const second = seed.readOwnedSessionHierarchyPage(project.id,[...options,['cursor',first.nextCursor]]);
  assert.equal(second.workerSessions[0].logicalSessionId,child.logicalSessionId);
  assert.equal(second.hasMore,false);
  assert.doesNotMatch(JSON.stringify(second),/providerSessionId|providerThread|permissionSnapshot|boundCwd/);
  assert.throws(() => seed.readOwnedSessionHierarchyPage(project.id,[['cursor',first.nextCursor]]),/INVALID_SESSION_CURSOR/);
  const deepest = seed.readOwnedSessionHierarchyPage(project.id,[['parentLogicalSessionId',child.logicalSessionId]]);
  assert.equal(deepest.workerSessions[0].logicalSessionId,leaf.logicalSessionId);
  assert.equal(deepest.workerSessions[0].hierarchy.depth,2);
  assert.equal(deepest.workerSessions[0].hierarchy.rootLogicalSessionId,root.logicalSessionId);
  assert.equal(first.ancestors[0].hierarchy.childCount,2);
  const search = seed.readOwnedSessionHierarchyPage(project.id,[['q','leaf']]);
  assert.deepEqual(search.workerSessions.map(row => row.logicalSessionId),[leaf.logicalSessionId]);
  assert.deepEqual(new Set(search.ancestors.map(row => row.logicalSessionId)),new Set([root.logicalSessionId,child.logicalSessionId]));
  assert.deepEqual(new Set(deepest.ancestors.map(row => row.logicalSessionId)),new Set([root.logicalSessionId,child.logicalSessionId]));
  const other = seed.createProject({id:'work:other',name:'Other'});
  assert.throws(() => worker(f,'cross',root,{projectId:other.id}),/SESSION_PARENT/);
  assert.throws(() => worker(f,'bad',discussion),/SESSION_PARENT/);
  assert.throws(() => worker(f,'self',{logicalSessionId:'logical:self'}),/SESSION_PARENT/);
  assert.throws(() => worker(f,'unassigned',null,{agentId:'agent:other'}),{code:'AGENT_NOT_ASSIGNABLE'});
  assert.throws(() => seed.updateSessionOwnership(root.logicalSessionId,{projectId:project.id,title:'cycle',
    lifecycleState:'in_progress',expectedRoutingVersion:1,parentLogicalSessionId:leaf.logicalSessionId}),{code:'CHILD_TASK_MANAGEMENT_FORBIDDEN'});
  assert.equal(seed.getSessionOwnership(root.logicalSessionId).title,'root');
  assert.throws(() => seed.tombstoneOwnedSession(child.logicalSessionId,1),/CONFLICT_OR_BUSY/);
  seed.tombstoneOwnedSession(leaf.logicalSessionId,1);
  seed.tombstoneOwnedSession(child.logicalSessionId,1);
  assert.deepEqual(seed.listOwnedSessionChildren(root.logicalSessionId).map(row => row.title),['sibling']);
});

test('a moved Session keeps its identity, history and current routing version across Provider binding and device delta', async t => {
  const f = await clientProjectionFixture(t);
  const { seed, project, store } = f;
  const root = worker(f,'root');
  const destination = worker(f,'destination');
  const child = worker(f,'child',root);
  const id = child.logicalSessionId;
  const event = {sessionId:id,eventId:'evt:child',type:'message',payload:{text:'existing'}};
  seed.appendSessionEvent(event);
  assert.throws(() => seed.appendSessionEvent({...event,eventId:'evt:other',logicalSessionId:root.logicalSessionId}),{code:'SESSION_OWNER_CHANGED'});
  const before = await store.readClientInventoryChanges(null);
  const change = {title:'moved',projectId:project.id,parentLogicalSessionId:destination.logicalSessionId,
    expectedRoutingVersion:1,lifecycleState:'in_progress'};
  assert.equal(seed.updateSessionOwnership(id,change).routingVersion,2);
  assert.throws(() => seed.updateSessionOwnership(id,change),/REVISION_CONFLICT/);
  const delta = await store.readClientInventoryChanges(before.revision);
  assert.equal(delta.reset,false);
  const moved = delta.upserts.sessions.find(row => row.logicalSessionId === id);
  assert.equal(moved.parentLogicalSessionId,destination.logicalSessionId);
  assert.equal(moved.title,'moved');
  seed.createLogicalSessionRoute({logicalSessionId:id,legacySessionId:id,projectId:project.id,
    sessionKind:'worker',providerId:'provider:test',providerThreadId:'native:recreated',boundCwd:f.directory});
  const after = seed.getSessionOwnership(id);
  assert.equal(after.parentLogicalSessionId,destination.logicalSessionId);
  assert.equal(after.bindingRoutingVersion,2);
  assert.equal(seed.listOwnedSessionEventsAfter(id,0)[0].event_id,event.eventId);
  assert.deepEqual(seed.listOwnedSessionEventsAfter(root.logicalSessionId,0),[]);
});

test('inventory and hierarchy agree on ready versus pending workers, pin updates and recovery', async t => {
  const f = await clientProjectionFixture(t);
  const { seed, project, store } = f;
  const before = await store.readClientInventoryChanges(null);
  const row = worker(f, 'new-worker');
  const hierarchy = () => seed.readOwnedSessionHierarchyPage(project.id).workerSessions.find(item => item.id === row.id);
  const task = page => page.upserts.workerSessions.find(item => item.id === row.id);
  const session = page => page.upserts.sessions.find(item => item.id === row.id);
  const live = await store.readClientInventoryChanges(before.revision);
  assert.equal(live.reset, false);
  assert.equal(task(live).currentSessionId, session(live).id);
  assert.equal(task(live).mainAgentId, f.agent.agentId);
  assert.equal(hierarchy().currentSessionId, row.id);
  assert.ok(!Object.hasOwn(hierarchy(), 'legacySessionId'));
  seed.patchOwnedSessionMetadata(row.id, { pinned:true }, row.routingVersion);
  const pinned = await store.readClientInventoryChanges(live.revision);
  assert.equal(session(pinned).pinned, true);
  assert.throws(() => seed.patchOwnedSessionMetadata(row.id, { pinned:1 }, row.routingVersion), { statusCode:400 });
  seed.db.run("UPDATE sessions SET raw_json=? WHERE id=?", [JSON.stringify({awaitingStartupBinding:true}),row.id]);
  const pending = await store.readClientInventoryChanges(null);
  assert.equal(task(pending).currentSessionId, null);
  assert.equal(session(pending).awaitingStartupBinding, true);
  assert.equal(hierarchy().currentSessionId, null);
  seed.db.run("UPDATE sessions SET raw_json='{}' WHERE id=?", [row.id]);
  const resumed = await store.readClientInventoryChanges(null);
  assert.equal(task(resumed).currentSessionId, row.id);
  assert.equal(hierarchy().currentSessionId, row.id);
});

test('authorization must still match the reviewed Session on every asynchronous tool write', async () => {
  const metadata = {logicalSessionId:'logical:one',sessionId:'session:one',providerBindingId:'b',
    routingVersion:1,ownershipRevision:7,roleId:'editor',parentLogicalSessionId:'logical:parent',projectId:'p'};
  for (const key of Object.keys(metadata)) {
    let current = metadata;
    const resolve = createAsyncSessionToolContextResolver({
      readSessionToolInvocation: async () => ({binding:{},metadata:current})
    });
    const {context} = await resolve({evidence:{kind:'session-binding'}});
    await context.revalidate();
    current = {...metadata,[key]:'other'};
    await assert.rejects(context.revalidate(),{code:'SESSION_TOOL_SCOPE_REQUIRED'});
  }
});

test('a reviewed worktree cannot be applied after reassignment or a changed binding', async () => {
  const owner = {isCurrentWorker:true,logicalSessionId:'logical:root',historicalSessionId:'s',projectId:'p',workerSessionId:'logical:root'};
  const service = new TaskWorktreeHierarchyService({store:{getSessionOwnership:async () => owner}});
  service.resolveWorkerSessionDelivery = async () => ({task:{id:'logical:root',project_id:'p',legacy_session_id:'s',hierarchy_revision:2},
    binding:{binding_revision:4}});
  const scope = {rootLogicalSessionId:'logical:root',rootWorkerSessionId:'logical:root',expectedHierarchyRevision:2,expectedBindingRevision:4};
  assert.equal((await service.resolveScopedDelivery(scope)).task.id,'logical:root');
  for (const override of [{rootLogicalSessionId:'logical:other'},{rootWorkerSessionId:'another'},{expectedBindingRevision:3}])
    await assert.rejects(service.resolveScopedDelivery({...scope,...override}),{code:'TASK_HIERARCHY_CHANGED'});
  owner.historicalSessionId='reassigned';
  await assert.rejects(service.resolveScopedDelivery(scope),{code:'TASK_HIERARCHY_CHANGED'});
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { addWorker, installV48 } from './helpers/sessionIdentityFixture.mjs';
import { CorptieStore } from '../src/store/corptieStore.mjs';
import { readWorkerSession } from '../src/store/repositories/sessionOwnershipRepository.mjs';
import { clientProjectionFixture } from './helpers/clientProjectionFixture.mjs';
import { sessionOwnershipDTO } from '../src/application/sessionOwnershipDTO.mjs';
import { presentSessionManagement, clientSessionOwnershipCommand } from '../src/application/clientSessionOwnershipCommands.mjs';

test('worker identity follows the logical Session and never exposes Provider metadata', () => {
  const owner = {id:'logical:route',workerSessionId:'logical:route',sessionKind:'worker',logicalSessionId:'logical:route',ownershipRevision:4,
    parentWorkerSessionId:'logical:parent',parentLogicalSessionId:'logical:parent',projectId:'p',title:'Original',
    updatedAt:'2026-12-10T00:00:00Z',executionStatus:'idle',lifecycleState:'todo',
    permissionSnapshotJson:'secret',providerSessionId:'native-secret'};
  for (const dto of [sessionOwnershipDTO(owner),presentSessionManagement(owner).workerSession]) {
    assert.equal(dto.id,'logical:route');assert.equal(dto.logicalSessionId,'logical:route');
    assert.equal(dto.parentWorkerSessionId,'logical:parent');assert.equal(dto.updatedAt,owner.updatedAt);
    assert.equal(dto.workerSessionId, dto.id);
    assert.equal(dto.parentLogicalSessionId, owner.parentLogicalSessionId);
    assert.equal(dto.ownershipRevision, 4);
    assert.equal('priority' in dto, false);
    assert.equal('resourceKind' in dto, false);
    assert.equal(dto.executionStatus,'idle');assert.equal('permissionSnapshotJson' in dto,false);
    assert.equal('providerSessionId' in dto,false);
  }
  const fresh=sessionOwnershipDTO({...owner,logicalSessionId:'session:chat',workerSessionId:null,sessionKind:'projectChat'});
  assert.equal(fresh.id,'session:chat');assert.equal(fresh.workerSessionId,null);assert.equal(fresh.sessionKind,'projectChat');
});

test('deletion without a resource lifecycle flow never falls through to a tombstone', async () => {
  const api={store:{getSessionOwnership:()=>({id:'logical:r',logicalSessionId:'logical:r',workerSessionId:null,sessionKind:'assistantChat'}),
    tombstoneOwnedSession:()=>{throw new Error('must not tombstone');}}};
  await assert.rejects(clientSessionOwnershipCommand(api,{},'logical:r','delete',{
    requestId:'request_123',mode:'force',deleteWorktree:true,stopRunning:true,acknowledgeDataLoss:true
  },()=>({})),{code:'SESSION_DELETION_FLOW_REQUIRED'});
});

async function fixture(t, historicalRoot = null) {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-ownership-config",manageProcessEnvironment:false});
  t.after(()=>store.close());
  await store.initialize({resolveDataPath:false, performMigrations:!historicalRoot, initializeRuntimeIndexes:!historicalRoot});
  // Only migrated workers may have a public key distinct from the logical ID.
  if (historicalRoot) {
    installV48(store.db);
    store.db.run("INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at) VALUES('t:root','p','agent:1','then','now')");
    addWorker(store.db, "t:root", "public:"+historicalRoot, "session:"+historicalRoot, historicalRoot);
    store.migrate();
  }
  const agent = historicalRoot ? {agentId:"agent:1"} : store.createAgent({name:"Worker"});
  const project = historicalRoot ? {id:"p"} : store.createProject({name:"Project"});
  const other = store.createProject({name:"Outside"});
  const worker = (name, parent = null, projectId = project.id) => {
    const input = {id:"session:"+name,projectId,title:name,mainAgentId:agent.agentId,parentWorkerSessionId:parent?.id ?? null};
    const created = store.createWorkerSession(input);
    store.createSession({id:created.id,workerSessionId:created.id,agentId:agent.agentId,projectId,
      status:"idle",provider:"test"});
    return store.getWorkerSession(created.id);
  };
  return {store,project,other,worker};
}

test("metadata targets the exact runtime projection and rejects siblings, foreign projects and stale routes", async t => {
  const {store,worker,other} = await fixture(t, "One");
  const owner=store.getWorkerSession("session:One"), sibling=worker("Two"), foreign=worker("Foreign",null,other.id);
  const updated=store.patchOwnedSessionMetadata(owner.id,{title:"Renamed",titleSessionId:owner.legacy_session_id},1);
  assert.equal(updated.id,owner.id);
  assert.equal(updated.ownershipRevision,owner.ownership_revision+1);
  assert.equal(store.getSession(owner.legacy_session_id).title,"Renamed");
  for (const target of [sibling,foreign]) {
    const changes={title:"Wrong",titleSessionId:target.legacy_session_id};
    assert.throws(()=>store.patchOwnedSessionMetadata(owner.id,changes,1),{code:"TASK_SESSION_REQUIRED"});
    assert.throws(()=>store.updateWorkerSession(owner.id,changes),{code:"TASK_SESSION_REQUIRED"});
    assert.equal(store.getWorkerSession(target.id).title,target.title);
  }
  assert.throws(()=>store.patchOwnedSessionMetadata(owner.id,{title:"Stale"},2),{statusCode:409});
  assert.equal(store.getSessionOwnership(owner.id).ownershipRevision,updated.ownershipRevision);
  assert.throws(()=>store.patchOwnedSessionMetadata(owner.id,{title:"Wrong",priority:"low"},1),{statusCode:400});
  assert.equal("priority" in store.getSessionOwnership(owner.id),false);
  assert.equal(store.getSessionOwnership(owner.id).title,"Renamed");
  assert.equal(store.sessionOwnershipRepository.resolveHistoricalSessionOwner("session",owner.legacy_session_id).logicalSessionId,owner.id);
  assert.equal(store.sessionOwnershipRepository.resolveHistoricalSessionOwner("session",owner.id).status,"missing");
});

test("hierarchy pages use logical edges and never infer a parent from a projection", async t => {
  const {store,project,other,worker}=await fixture(t, "Parent");
  const root=store.getWorkerSession("session:Parent"), child=worker("Child",root), leaf=worker("Leaf");
  // A persisted tree from before the one-level creation rule.
  store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[child.id,leaf.id]);
  const children=()=>store.readOwnedSessionHierarchyPage(project.id,[["parentLogicalSessionId",root.id]]);
  const page=children();
  assert.deepEqual(page.workerSessions.map(row=>row.id),[child.id]);
  assert.equal(page.workerSessions[0].parentWorkerSessionId,root.id);
  assert.equal(page.workerSessions[0].parentLogicalSessionId,root.id);
  assert.equal(page.workerSessions[0].currentSessionId,child.legacy_session_id);
  assert.equal(Object.hasOwn(page.workerSessions[0],'legacySessionId'),false);
  assert.equal(page.ancestors[0].parentLogicalSessionId,null);
  assert.equal(page.ancestors[0].hierarchy.childCount,1);
  const search=store.readOwnedSessionHierarchyPage(project.id,[["q","Leaf"]]);
  assert.equal(search.workerSessions[0].id,leaf.id);
  assert.equal(search.workerSessions[0].hierarchy.depth,2);
  assert.deepEqual(new Set(search.ancestors.map(row=>row.id)),new Set([root.id,child.id]));
  assert.deepEqual(store.readOwnedSessionHierarchyPage(project.id).workerSessions.map(row=>row.id),[root.id]);
  assert.throws(()=>store.readOwnedSessionHierarchyPage(other.id,[["parentLogicalSessionId",root.id]]),
    {code:"SESSION_PARENT_UNAVAILABLE",statusCode:404});
  assert.throws(()=>store.readOwnedSessionHierarchyPage(project.id,[["parentLogicalSessionId",root.legacy_session_id]]),
    /INVALID_SESSION_PAGE/);
  store.db.run("UPDATE logical_sessions SET creation_state='pending' WHERE logical_session_id=?",[root.id]);
  assert.throws(children,{code:"SESSION_PARENT_UNAVAILABLE",statusCode:404});
});

test("creating an owned projection claims only the matching reservation and preserves its revision", async t => {
  const {store,project,other,worker} = await fixture(t);
  const root = worker("Root");
  const reserved = store.createWorkerSession({
    projectId:project.id, title:"Child", parentWorkerSessionId:root.id, mainAgentId:root.role_id
  }, {}, {creationPending:true});
  const input = {logicalSessionId:reserved.id, providerId:"test", title:reserved.title, sessionKind:"worker",
    projectId:project.id, parentLogicalSessionId:root.id, agentId:root.role_id};
  for (const change of [{projectId:other.id}, {parentLogicalSessionId:null}, {title:"Different"}]) {
    assert.throws(() => store.createOwnedSession({...input,...change}), {statusCode:409});
    assert.deepEqual(store.getWorkerSession(reserved.id),reserved);
    assert.equal(store.getSession(reserved.id),null);
  }
  const owned = store.createOwnedSession(input);
  assert.equal(owned.logicalSessionId,reserved.id);
  assert.equal(owned.workerSessionId,reserved.id);
  assert.equal(owned.historicalSessionId,reserved.id);
  assert.equal(owned.creationState,"pending");
  assert.equal(owned.ownershipRevision,reserved.ownership_revision+1);
  assert.equal(owned.revision,reserved.revision);
  assert.throws(() => store.createOwnedSession(input), {code:"SESSION_BINDING_CHANGED"});
  assert.equal(store.getWorkerSession(root.id).hierarchy_revision,root.hierarchy_revision+1);
});

test("native hierarchy revisions follow the logical edge and deletion receipts keep the original public key", async t => {
  const {store,project} = await fixture(t);
  const create = (id, parent = null) => store.createOwnedSession({
    logicalSessionId:"session:"+id, title:id, projectId:project.id, providerId:"test",
    sessionKind:"worker", parentLogicalSessionId:parent?.logicalSessionId ?? null
  });
  const first = create("First"), second = create("Second"), child = create("Child",first);
  const hierarchyRevision = owner => store.getWorkerSession(owner.logicalSessionId).hierarchy_revision;
  const fromRevision = hierarchyRevision(first), toRevision = hierarchyRevision(second);
  const moved = store.updateSessionOwnership(child.logicalSessionId,{
    expectedRoutingVersion:child.routingVersion, title:child.title, lifecycleState:child.lifecycleState,
    projectId:project.id, parentLogicalSessionId:second.logicalSessionId
  });
  assert.equal(moved.logicalSessionId,child.logicalSessionId);
  assert.equal(hierarchyRevision(first),fromRevision+1);
  assert.equal(hierarchyRevision(second),toRevision+1);
  assert.throws(() => store.tombstoneOwnedSession(child.logicalSessionId,child.routingVersion),/CONFLICT_OR_BUSY/);
  store.tombstoneOwnedSession(child.logicalSessionId,moved.routingVersion);
  assert.equal(hierarchyRevision(second),toRevision+2);
  assert.equal(store.getWorkerSession(child.logicalSessionId),null);
  const receipt = readWorkerSession(store.selectOne.bind(store),child.logicalSessionId,
    {includeDeleted:true,includeDeliveryRevision:true});
  assert.equal(receipt.id,child.logicalSessionId);
  assert.equal(receipt.legacy_session_id,child.historicalSessionId);
  assert.equal(receipt.delivery_revision,null);
  assert.ok(receipt.deleted_at);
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
  const standalone = create('standalone');
  for (const [change, error] of [["session_kind='projectChat'", /SESSION_CHILD_PROJECT_MISMATCH/],
    ["deleted_at='2026-10-01T00:00:00Z'", /SESSION_CHILDREN_EXIST/]]) {
    const changeParent = id => f.seed.db.run('UPDATE logical_sessions SET ' + change + ' WHERE logical_session_id=?', [id]);
    assert.throws(() => changeParent(parent.logicalSessionId), error);
    f.seed.db.run('SAVEPOINT invalid');
    try {
      changeParent(standalone.logicalSessionId);
      assert.throws(() => f.seed.readOwnedSessionHierarchyPage(f.project.id,
        [['parentLogicalSessionId', standalone.logicalSessionId]]), {code:'SESSION_PARENT_UNAVAILABLE',statusCode:404});
    } finally {
      f.seed.db.run('ROLLBACK TO invalid');
      f.seed.db.run('RELEASE invalid');
    }
  }
});

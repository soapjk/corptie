import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {startPreparedProjectSession} from '../src/application/sessionLaunchPreparation.mjs';
import {createSessionLaunchPreparationDomain} from '../src/store/sessionLaunchPreparationDomain.mjs';
import {startupContextHash} from '../src/application/projectSessionStartupCoordinator.mjs';

function preparedStart(input) {
  const { workerSessionId, assigneeAgentId, workspace } = input;
  const unsigned = { schemaVersion: 2, status: "ready", startupOperationId: "startup:one",
    workerSessionId, logicalSessionId: workerSessionId, worktreeId: workspace.worktreeId, providerBindingId: "binding:one" };
  return { status: "ready", receipt: { ...unsigned, receiptHash: startupContextHash(unsigned) },
    session: { id: workerSessionId, logicalSessionId: workerSessionId, workerSessionId, agentId: assigneeAgentId } };
}

async function fixture(t,{lostAck=false}={}){
  const directory=await mkdtemp(join(tmpdir(),'prepared-session-domain-'));
  const paths={dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
  const seed=new CorptieStore({...paths,manageProcessEnvironment:false});await seed.initialize({resolveDataPath:false});
  const agent=seed.createAgent({id:'agent:worker',name:'Worker'});
  seed.createWorkspace({workspaceId:'workspace:one',rootPath:directory,canonicalRootPath:directory,kind:'linkedLocal',ownership:'userManaged',status:'ready'});
  const now=new Date().toISOString();
  seed.db.run('INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)',
    ['repository:one','workspace:one',join(directory,'.git'),now,now]);
  seed.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,git_dir,is_main,availability,head_oid,branch_ref,branch_name,detached,inventory_version,observed_at,raw_json)
    VALUES(?,?,?,?,?,0,'available',?,'refs/heads/task','task',0,'inventory:one',?,'{}')`,
    ['worktree:prepared','repository:one',directory,directory,join(directory,'.git/worktrees/prepared'),'a'.repeat(40),now]);
  const project=seed.createProject({id:'work:one',name:'Integration',workspaceId:'workspace:one',contributorAgentIds:[agent.agentId]});
  const task=seed.createWorkerSession({id:'session:one',projectId:project.id,title:'Prepared_task',mainAgentId:agent.agentId});
  seed.createSession({id:'source:chat',sessionKind:'projectChat',projectId:project.id,agentId:agent.agentId,cwd:directory});
  seed.createLogicalSessionRoute({logicalSessionId:'session:source',legacySessionId:'source:chat',providerThreadId:'thread:source',
    providerSessionId:'source:chat',providerId:'provider:test',sessionKind:'projectChat',projectId:project.id,boundCwd:directory});
  const store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000,...(lostAck?{
    createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:150,
    config:{messageDomainTestFault:{method:'claimPreparedProjectSessionLaunch',delayMs:800}}
  }:{})});await store.initialize();
  t.after(async()=>{await store.close();await seed.close();await rm(directory,{recursive:true,force:true});});
  const input={workerSessionId:task.id,assigneeAgentId:agent.agentId,providerId:'provider:test',title:'Prepared_task',
    workspace:{worktreeId:'worktree:prepared',path:directory},idempotencyKey:'prepared-one',sourceSessionId:'session:source',dispatchInitialTurn:false};
  return {seed,store,input,task,directory};
}

test('prepared Worktree claims reject main-thread database execution',()=>{
  assert.throws(()=>createSessionLaunchPreparationDomain({}),/central database Worker/);
});

test('prepared launch commits its exact Task and Worktree claim before invoking startup',async t=>{
  const f=await fixture(t),starts=[];
  const result=await startPreparedProjectSession(f.input,{store:f.store,projectSessionStartApplicationService:{start:async command=>{
    starts.push(command);assert.equal(f.seed.getGitWorktree('worktree:prepared').dedicated,true);
    assert.match(f.seed.getGitWorktree('worktree:prepared').createdByStartupOperationId,/^startup:/);
    return preparedStart(f.input);
  }}});
  assert.equal(result.id,f.task.id);assert.equal(starts.length,1);
  assert.equal(starts[0].workerSessionId,f.task.id);
  assert.equal(starts[0].dispatchInitialTurn,false);
});

test('prepared launches require a ready receipt bound to the claimed worktree and worker', async () => {
  const input = { workerSessionId: 'session:one', assigneeAgentId: 'agent:one', workspace: { worktreeId: 'worktree:one' } };
  const ready = preparedStart(input);
  const responses = [
    { ...ready, status: 'pending' }, { ...ready, receipt: null },
    { ...ready, receipt: { ...ready.receipt, receiptHash: 'invalid' } },
    { ...ready, session: { ...ready.session, awaitingStartupBinding: true } },
    { ...ready, session: { ...ready.session, workerSessionId: 'session:other' } },
    preparedStart({ ...input, workspace: { worktreeId: 'worktree:other' } }),
    preparedStart({ ...input, workerSessionId: 'session:other' })
  ];
  for (const response of responses) {
    await assert.rejects(startPreparedProjectSession(input, { store: { command: async () => input },
      projectSessionStartApplicationService: { start: async () => response } }), { code: 'START_NOT_READY' });
  }
});

test('competing prepared claims arbitrate in one writer transaction and retain the first owner',async t=>{
  const f=await fixture(t);
  const claims=await Promise.allSettled([
    f.store.command('claimPreparedProjectSessionLaunch',[f.input]),
    f.store.command('claimPreparedProjectSessionLaunch',[{...f.input,idempotencyKey:'prepared-other'}])
  ]);
  assert.equal(claims.filter(row=>row.status==='fulfilled').length,1);
  assert.equal(claims.find(row=>row.status==='rejected').reason.code,'START_WORKTREE_COLLISION');
  const owner=f.seed.getGitWorktree('worktree:prepared').createdByStartupOperationId;
  await assert.rejects(f.store.command('claimPreparedProjectSessionLaunch',[{...f.input,workspace:{...f.input.workspace,path:join(f.directory,'different')}}]),{code:'START_WORKTREE_INVENTORY_MISMATCH'});
  assert.equal(f.seed.getGitWorktree('worktree:prepared').createdByStartupOperationId,owner);
  f.seed.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id=? AND session_kind='worker'",[f.task.id]);
  await assert.rejects(f.store.command('claimPreparedProjectSessionLaunch',[f.input]),{code:'START_TASK_STATE_CHANGED'});
});

test('a lost prepared claim reply uses the committed result to start one Session',async t=>{
  const f=await fixture(t,{lostAck:true});let starts=0;
  const session = await startPreparedProjectSession(f.input, {store:f.store,
    projectSessionStartApplicationService:{start:async command=>{
      starts++;
      assert.equal(command.workerSessionId, f.task.id);
      return preparedStart(f.input);
    }}});
  assert.equal(session.id, f.task.id);
  assert.equal(starts,1);
  assert.match(f.seed.getGitWorktree('worktree:prepared').createdByStartupOperationId,/^startup:/);
});

test('a committed claim without a recoverable result cannot start an external Session', async () => {
  const lostResult = Object.assign(new Error('Claim result unavailable'), {
    code: 'STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE', committed: true
  });
  await assert.rejects(startPreparedProjectSession({}, {
    store: {command: async () => { throw lostResult; }},
    projectSessionStartApplicationService: {start: () => assert.fail('No recovered claim')}
  }), lostResult);
});

test('a Worker cannot claim a sibling conflict workspace; the Project Chat can recover the original claim', async t => {
  const { seed, store, input, task, directory } = await fixture(t);
  const source = seed.createWorkerSession({id:'session:original',projectId:task.project_id,title:'Original',mainAgentId:input.assigneeAgentId});
  seed.createSession({id:'source:worker',sessionKind:'worker',workerSessionId:source.id,projectId:task.project_id,
    agentId:input.assigneeAgentId,cwd:directory});
  seed.createLogicalSessionRoute({logicalSessionId:source.id,legacySessionId:'source:worker',providerThreadId:'thread:worker',
    providerSessionId:'source:worker',providerId:'provider:test',sessionKind:'worker',projectId:task.project_id,boundCwd:directory});
  await assert.rejects(store.command('claimPreparedProjectSessionLaunch',[{...input,sourceSessionId:source.id}]),{code:'TASK_OUTSIDE_PROJECT'});
  assert.equal(seed.getGitWorktree(input.workspace.worktreeId).createdByStartupOperationId,null);
  seed.setWorkerSessionCreationState(task.id,'failed','TASK_OUTSIDE_PROJECT');
  assert.equal(await store.canResumeUnstartedIntegrationWorkerSession(task.id),true);
  const sourceSessionId = await store.readIntegrationProjectChatAuthority(task.project_id);
  assert.equal(sourceSessionId,'session:source');
  const claim = () => store.command('claimPreparedProjectSessionLaunch',[{...input,sourceSessionId}]);
  assert.deepEqual(await claim(),await claim());
  seed.setWorkerSessionCreationState(task.id,'failed','PROVIDER_RPC_TIMEOUT');
  assert.equal(await store.canResumeUnstartedIntegrationWorkerSession(task.id),false);
});

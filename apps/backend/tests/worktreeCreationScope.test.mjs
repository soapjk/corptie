import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {withWorktreeOperationLock} from '../src/runtime/worktreeOperationLock.mjs';
import {integrationBlocksWorkspaceCapture} from '../src/domain/worktreeCreationScope.mjs';

test('capture scopes permit unrelated branches and acceptance-only pauses, but fence actual parent writes',()=>{
 const job={phase:'merging',details:{plan:{targetWorktreeId:'other',items:[]}}};
 assert.equal(integrationBlocksWorkspaceCapture(job,'parent'),false);
 assert.equal(integrationBlocksWorkspaceCapture({...job,details:{plan:{targetWorktreeId:'parent',items:[]}}},'parent'),true);
 assert.equal(integrationBlocksWorkspaceCapture({phase:'awaiting_integration_acceptance',details:{plan:{writeWorktreeIds:['parent'],items:[]}}},'parent'),false);
 assert.equal(integrationBlocksWorkspaceCapture({details:{plan:{operationType:'sync',sourceWorktreeIds:['child'],targetWorktreeId:'parent'}}},'parent'),false);
 assert.equal(integrationBlocksWorkspaceCapture({details:{}},'parent'),true);
});

test('repository worktree lock serializes writes with capture, allows independent worktrees and supports nested Git calls',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'corptie-parent-lock-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const f={dir,path:join(dir,'parent')};await mkdir(f.path);
 const events=[];let release,entered;
 const started=new Promise(done=>entered=done),hold=new Promise(done=>release=done);
 const first=withWorktreeOperationLock(f.path,async()=>{events.push('first');entered();await hold;await withWorktreeOperationLock(f.path,async()=>events.push('nested'));});
 await started;const second=withWorktreeOperationLock(f.path,async()=>events.push('second'));
 await withWorktreeOperationLock(f.dir,async()=>events.push('independent'));assert.deepEqual(events,['first','independent']);
 release();await Promise.all([first,second]);assert.deepEqual(events,['first','independent','nested','second']);
});

test('released stale integration plan does not reserve the parent while live/unverified targets remain fenced',()=>{
 const details={resumeRequiresReplan:true,dispatchRevision:21,plan:{writeWorktreeIds:['parent'],items:[]},
   dispatchSafety:{verifiedRevision:21,safeWorktrees:[{worktreeId:'parent'}],blockedWorktreeIds:[]}};
 const job={status:'paused',phase:'failed',details};
 assert.equal(integrationBlocksWorkspaceCapture(job,'parent'),false);
 assert.equal(integrationBlocksWorkspaceCapture({...job,status:'running'},'parent'),true);
 assert.equal(integrationBlocksWorkspaceCapture({...job,details:{...details,resumeRequiresReplan:false}},'parent'),true);
 assert.equal(integrationBlocksWorkspaceCapture({...job,details:{...details,dispatchSafety:{...details.dispatchSafety,verifiedRevision:20}}},'parent'),true);
 assert.equal(integrationBlocksWorkspaceCapture({...job,details:{...details,dispatchSafety:{...details.dispatchSafety,blockedWorktreeIds:['parent']}}},'parent'),true);
 assert.equal(integrationBlocksWorkspaceCapture({...job,details:{...details,dispatchSafety:{...details.dispatchSafety,safeWorktrees:[]}}},'parent'),true);
});

test("occupied managed names get a short alternative and creation never adopts an existing directory", async t => {
  const { availableShortWorktreePath, createGitWorktree } = await import("../src/utils/createGitWorktree.mjs");
  const directory = await mkdtemp(join(tmpdir(), "corptie-name-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await availableShortWorktreePath(directory, "br", "feature/one");
  await mkdir(first);
  assert.equal(await availableShortWorktreePath(directory, "br", "feature/one"), first + "-2");
  await assert.rejects(createGitWorktree(assert.fail, directory, { targetPath: first, branch: "feature/one" }), /already exists/);
});

test("verified paused checkout lends a clean baseline only for its current revision",()=>{
  const details={dispatchRevision:3,plan:{targetWorktreeId:"parent",writeWorktreeIds:["parent"],items:[]},
    dispatchSafety:{verifiedRevision:3,safeWorktrees:[{worktreeId:"parent",path:"/parent",headOid:"abc",branchName:"topic"}]}};
  const job={status:"paused",phase:"failed",details};
  assert.equal(integrationBlocksWorkspaceCapture(job,"parent"),false);
  assert.equal(integrationBlocksWorkspaceCapture({...job,details:{...details,dispatchRevision:4}},"parent"),true);
  assert.equal(integrationBlocksWorkspaceCapture({...job,status:"running"},"parent"),true);
  assert.equal(integrationBlocksWorkspaceCapture(job,"alias",[{worktreeId:"parent",branchName:"topic"},{worktreeId:"alias",branchName:"topic"}]),true);
  details.plan.items.push({worktreeId:"source",mergeStatus:"conflict"});
  assert.equal(integrationBlocksWorkspaceCapture(job,"parent"),true);
  assert.equal(integrationBlocksWorkspaceCapture(job,"independent"),false);
});

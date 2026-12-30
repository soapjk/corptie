import {projectWorkspaceDataHandlers} from "../src/store/projectWorkspaceDataCommands.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rm, realpath, rename, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deletionDirectoryIdentity, inspectTaskDeletionRecovery, resumeTaskDeletionCleanup } from '../src/runtime/taskDeletionRecovery.mjs';
const exec = promisify(execFile);
async function fixture(t, checkpoint = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'delete-recovery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, 'main'), path = join(root, 'child'); await mkdir(main);
  const git = async (cwd, args) => (await exec('git', ['-C', cwd, ...args])).stdout;
  await git(main, ['init', '-b', 'main']); await git(main, ['config', 'user.name', 'Test']); await git(main, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(main, 'file'), 'fixture'); await git(main, ['add', '.']); await git(main, ['commit', '-m', 'initial']);
  await git(main, ['worktree', 'add', '-b', 'task/child', path]);
  const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
  const target = { workerSessionId: 'session:worker-child', repositoryId: 'repo', worktreeId: 'tree', path, branchName: 'task/child', headOid: head, bindingRevision: 1 };
  const operation = { operationId: 'deletion:one', workerSessionId: target.workerSessionId, state: 'failed', startedAt: new Date(Date.now() + 1000).toISOString(), input: { target }, result: null };
  if (checkpoint) operation.result = { cleanup: { removalStarted: true, directoryIdentity: await deletionDirectoryIdentity(path), sourceHead: head } };
  let binding = { repository_id:'repo',worktree_id: 'tree', binding_revision: 1 };
  const updates = [];
  const manager = { execFile: exec, store: {
    getWorkerSession: () => ({ id: target.workerSessionId, project_id:'project:test' }), getWorkerSessionDeliveryBinding: () => binding,
    selectOne: sql => { assert.match(sql,/FROM (?:project_git_bindings|session_delivery_worktrees)/); return null; },
    getGitWorktree: () => ({ repositoryId: 'repo', path, isMain: false }),
    getMainGitWorktree: repositoryId => repositoryId === 'repo' ? { isMain: true, path: main } : null,
    listLogicalSessionsByWorkspaceId: () => [],
    updateWorkerSessionDeletionOperation: (_id, patch) => { updates.push(patch); Object.assign(operation, patch); },
    upsertGitWorkspaceSnapshot: () => {}
  }, gitOutput: git, runGit: git, gitOptionalOutput: async (cwd, args) => { try { return await git(cwd, args); } catch (e) { if ([1,128].includes(e.code)) return null; throw e; } },
    invalidateInspectionCache: repositoryId => assert.equal(repositoryId, target.repositoryId) };
  manager.store.readWorkerSessionDeletionRecoveryScope=async target=>projectWorkspaceDataHandlers.readWorkerSessionDeletionRecoveryScope(manager.store,target);
  async function partiallyRemove() { await unlink(join(path, '.git')); await git(main, ['worktree', 'prune', '--expire=now']); }
  return { main, path, root, operation, manager, git, updates, partiallyRemove, rebind: () => { binding = { worktree_id: 'other', binding_revision: 2 }; } };
}

test('a prior cleanup cannot be replayed after the maintenance binding changed', async t => {
  const f = await fixture(t);
  const binding = {projectId:'project:test',repositoryId:'repo',worktreeId:'main',branchName:'main',revision:1,status:'ready'};
  f.operation.input.target.projectGitBinding = binding;
  f.manager.store.getProjectGitBinding = () => ({...binding,revision:2,branchName:'new-main'});
  await assert.rejects(inspectTaskDeletionRecovery(f.manager,f.operation),{code:'PROJECT_GIT_BINDING_CHANGED'});
  await access(f.path);
  assert.deepEqual(f.updates,[]);
});

test('an intact registered checkout is rechecked by Git after a failed remove', async t => {
  const f = await fixture(t);
  await f.git(f.path, ['commit','--allow-empty','-m','updated']);
  await f.git(f.main, ['merge','--ff-only','task/child']);
  assert.equal(await inspectTaskDeletionRecovery(f.manager, f.operation), null);
  assert.deepEqual(f.updates, []);
});

test('partial Git removal preserves inode and resumes through native deletion with a branch CAS', async t => {
  const f = await fixture(t); await f.partiallyRemove();
  f.operation.input.target.headOid = "outdated-preview";
  const recovery = await inspectTaskDeletionRecovery(f.manager, f.operation);
  assert.equal(recovery.pendingCleanup.recoveryRequired, true);
  assert.equal(recovery.pendingCleanup.sourceHead, f.operation.result.cleanup.sourceHead);
  const forged = {...recovery, pendingCleanup:{...recovery.pendingCleanup, sourceHead:"outdated-preview"}};
  await assert.rejects(resumeTaskDeletionCleanup(f.manager, f.operation, forged), {code:"TASK_DELETE_SCOPE_INVALID"});
  assert.deepEqual(f.updates, []);
  const result = await resumeTaskDeletionCleanup(f.manager, f.operation, recovery);
  assert.equal(result.worktreeRemoved, true);
  await assert.rejects(access(f.path));
  assert.equal(await f.manager.gitOptionalOutput(f.main, ['rev-parse', '--verify', 'refs/heads/task/child']), null);
  assert.equal(f.updates[0].stage, 'worktree_recovery');
  assert.equal(f.updates[1].stage, 'branch_cleanup');
  const replay = await inspectTaskDeletionRecovery(f.manager, f.operation);
  assert.equal((await resumeTaskDeletionCleanup(f.manager, f.operation, replay)).removed, true);
});

test('legacy failed receipt recovers only the old directory and unchanged branch', async t => {
  const f = await fixture(t, false); await f.partiallyRemove();
  assert.ok((await inspectTaskDeletionRecovery(f.manager, f.operation)).pendingCleanup.directoryIdentity);
  f.operation.startedAt = new Date(0).toISOString();
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'TASK_DELETE_IDENTITY_UNPROVEN' });
});

test('recreated directory cannot reuse the prior cleanup identity', async t => {
  const f = await fixture(t); await f.partiallyRemove();
  await rename(f.path, f.path + '-old'); await mkdir(f.path); await writeFile(join(f.path, 'keep'), 'new owner');
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'TASK_DELETE_SCOPE_INVALID' });
  await access(join(f.path, 'keep'));
});

test('symlink and changed binding fail closed', async t => {
  const f = await fixture(t); await f.partiallyRemove(); await rename(f.path, f.path + '-old'); await symlink(f.main, f.path);
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'TASK_DELETE_SCOPE_INVALID' });
  await unlink(f.path); await rename(f.path + '-old', f.path); f.rebind();
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'TASK_DELETE_SCOPE_INVALID' });
});

test('moved branch and a branch checked out elsewhere block residual cleanup', async t => {
  const f = await fixture(t); await f.partiallyRemove();
  await writeFile(join(f.main, 'second'), 'new'); await f.git(f.main, ['add', '.']); await f.git(f.main, ['commit', '-m', 'new']);
  await f.git(f.main, ['branch', '-f', 'task/child', 'main']);
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'TASK_DELETE_SCOPE_INVALID' });
  await f.git(f.main, ['branch', '-f', 'task/child', f.operation.input.target.headOid]);
  await f.git(f.main, ['worktree', 'add', join(f.root, 'other'), 'task/child']);
  await assert.rejects(inspectTaskDeletionRecovery(f.manager, f.operation), { code: 'WORKTREE_IN_USE' });
});

test('directory absent with stale Git registration resumes cleanup', async t => {
  const f = await fixture(t); await rm(f.path, { recursive: true });
  const recovery = await inspectTaskDeletionRecovery(f.manager, f.operation);
  assert.equal(recovery.registrationPresent, true);
  assert.equal((await resumeTaskDeletionCleanup(f.manager, f.operation, recovery)).removed, true);
});

test('identity is rechecked between preflight and removal', async t => {
  const f = await fixture(t); await f.partiallyRemove();
  const recovery = await inspectTaskDeletionRecovery(f.manager, f.operation);
  await rename(f.path, f.path + '-old'); await mkdir(f.path);
  await assert.rejects(resumeTaskDeletionCleanup(f.manager, f.operation, recovery), { code: 'TASK_DELETE_SCOPE_INVALID' });
});

test('recovery keeps new or edited files in the original directory without touching the parent index', async t => {
  const f = await fixture(t);
  await f.partiallyRemove();
  await writeFile(join(f.main, 'file'), 'parent staged change');
  await f.git(f.main, ['add', 'file']);
  const staged = await f.git(f.main, ['write-tree']);
  const recovery = await inspectTaskDeletionRecovery(f.manager, f.operation);
  const reject = () => assert.rejects(resumeTaskDeletionCleanup(f.manager, f.operation, recovery),
    {code:'TASK_DELETE_USER_CONFIRMATION_REQUIRED'});
  await writeFile(join(f.path, 'new-file'), 'untracked');
  await reject();
  await unlink(join(f.path, 'new-file'));
  await writeFile(join(f.path, 'file'), 'edited');
  await reject();
  await access(join(f.path, 'file'));
  assert.equal(await f.git(f.main, ['write-tree']), staged);
  assert.equal((await f.git(f.main, ['rev-parse', 'task/child'])).trim(), f.operation.input.target.headOid);
});

test('partial conflict cleanup skips ignored outputs but protects other new files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.main, '.git', 'info', 'exclude'), '*.node\n');
  await writeFile(join(f.path, 'binary.node'), 'build product');
  await f.partiallyRemove();
  const recovery = await inspectTaskDeletionRecovery(f.manager, f.operation);
  const resume = () => resumeTaskDeletionCleanup(f.manager, f.operation, recovery);
  await assert.rejects(resume(), {code:'TASK_DELETE_USER_CONFIRMATION_REQUIRED'});
  f.operation.input.actor = {type:'conflict_cleanup', id:'job'};
  await writeFile(join(f.path, 'draft'), 'keep');
  await assert.rejects(resume(), {code:'TASK_DELETE_USER_CONFIRMATION_REQUIRED'});
  await unlink(join(f.path, 'draft'));
  assert.equal((await resume()).worktreeRemoved, true);
  await assert.rejects(access(f.path), {code:'ENOENT'});
});

test('recovery cannot switch workers or reuse another checkout receipt', async t => {
  const f=await fixture(t);
  await f.partiallyRemove();
  const recovery=await inspectTaskDeletionRecovery(f.manager,f.operation);
  await assert.rejects(inspectTaskDeletionRecovery(f.manager,{...f.operation,workerSessionId:'session:other'}),{code:'TASK_DELETE_SCOPE_INVALID'});
  recovery.pendingCleanup.sourceWorktreeId='other';
  await assert.rejects(resumeTaskDeletionCleanup(f.manager,f.operation,recovery),{code:'TASK_DELETE_SCOPE_INVALID'});
  assert.deepEqual(f.updates,[]);
  await access(join(f.path,'file'));
});

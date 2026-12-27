import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseGitWorktreePorcelain } from '../utils/gitWorktreeInventory.mjs';
import { isTaskDeletionUser } from '../domain/taskDeletionUser.mjs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadNativeSafeDeletion } from '../runIsolation/nativeSafeDeletion.mjs';
import { assertGitBindingCurrent, assertTaskWorktree, maintenancePath } from './projectGitTarget.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 409, stage: 'worktree_recovery' }); };
const identityKeys = ['rootDeviceId', 'rootInode', 'targetDeviceId', 'targetInode'];
export const directoryKey = value => value && identityKeys.map(key => value[key]).join("/");
export async function deletionDirectoryIdentity(path) {
  if (!path || resolve(path) !== path || dirname(path) === path) fail('TASK_DELETE_SCOPE_INVALID', '删除路径不是明确的专属目录。');
  let target;
  try { target = await lstat(path, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!target.isDirectory() || target.isSymbolicLink() || await realpath(path) !== path) fail('TASK_DELETE_SCOPE_INVALID', '删除目标被替换或包含链接，请重新核对。');
  const root = await lstat(dirname(path), { bigint: true });
  return { rootDeviceId: String(root.dev), rootInode: String(root.ino), targetDeviceId: String(target.dev), targetInode: String(target.ino), birthtimeMs: Number(target.birthtimeMs) };
}

// Reconcile only a server-owned deletion intent. Missing Git metadata alone is
// never evidence that an arbitrary directory belongs to this operation.
export async function inspectTaskDeletionRecovery(manager, operation) {
  const target = operation?.input?.target;
  if (!target?.path || !target.worktreeId || !['running', 'failed', 'queued'].includes(operation.state)) return null;
  if(!operation.workerSessionId || operation.workerSessionId!==target.workerSessionId)fail('TASK_DELETE_SCOPE_INVALID','Deletion receipt targets another Task.');
  const {source,main,sessions}=await manager.store.readWorkerSessionDeletionRecoveryScope(target);
  await assertTaskWorktree(manager.store, target.repositoryId, target);
  await assertGitBindingCurrent(manager.store, target.projectGitBinding);
  const mainPath = target.projectGitBinding ? await maintenancePath(manager.store, target.projectGitBinding) : main.path;
  const identity = await deletionDirectoryIdentity(target.path);
  const checkpoint = operation.result?.cleanup ?? operation.input?.resumeCleanup ?? {};
  if (identity && checkpoint.directoryIdentity && !identityKeys.every(key => identity[key] === checkpoint.directoryIdentity[key])) {
    fail('TASK_DELETE_SCOPE_INVALID', '原目录已被替换，禁止清理新目录。');
  }
  const inventory = await manager.gitOutput(mainPath, ['worktree', 'list', '--porcelain', '-z']);
  const records = parseGitWorktreePorcelain(inventory);
  const targetPath = resolve(target.path);
  const registered = records.find(record => record.path && resolve(record.path) === targetPath);
  const hasGit = await lstat(`${target.path}/.git`).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  if (identity && hasGit && registered && !checkpoint.worktreeRemoved) {
    if (checkpoint.removalStarted && (await manager.gitOutput(target.path, ['rev-parse', '--verify', 'HEAD'])).trim() !== (checkpoint.sourceHead ?? target.headOid)) {
      fail('TASK_DELETE_SCOPE_INVALID', '清理开始后工作区提交已改变，不能覆盖原删除目标。');
    }
    return null;
  }
  if (hasGit) fail('TASK_DELETE_SCOPE_INVALID', '目标目录出现新的 Git 元数据，不能按残留清理。');
  const branch = checkpoint.sourceBranch ?? target.branchName;
  const head = checkpoint.sourceHead ?? target.headOid;
  if (!branch || !head) fail('TASK_DELETE_IDENTITY_UNPROVEN', '缺少原分支身份，需核对后再恢复删除。');
  if (records.some(record => record !== registered && record.branchName === branch)) fail('WORKTREE_IN_USE', '原分支已被其他工作区使用。');
  await assertTaskWorktree(manager.store, target.repositoryId, { ...target, branchName: branch });
  const currentHead = await manager.gitOptionalOutput(mainPath, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  if (currentHead?.trim() && currentHead.trim() !== head) fail('TASK_DELETE_SCOPE_INVALID', '原分支已发生变化，不能继续删除。');
  // Legacy receipts have no inode checkpoint. Require the original DB binding,
  // unchanged branch, and a directory demonstrably older than the deletion.
  if (identity && !checkpoint.directoryIdentity && (!source || !currentHead?.trim()
    || !(identity.birthtimeMs > 0 && identity.birthtimeMs < Date.parse(operation.startedAt ?? operation.createdAt)))) {
    fail('TASK_DELETE_IDENTITY_UNPROVEN', '旧删除记录无法证明残留目录身份，需核对后再清理。');
  }
  return { status: 'available', repositoryId: target.repositoryId,
    pendingCleanup: { ...checkpoint, recoveryRequired: true, directoryIdentity: identity ?? checkpoint.directoryIdentity ?? null,
      sourceWorktreeId: target.worktreeId, sourcePath: target.path, sourceBranch: branch, sourceHead: head },
    recoveryTarget: target,
    worktree: { worktreeId: target.worktreeId, path: target.path, branchName: branch, headOid: head,
      dirty: false, mergedIntoMain: true, sessions },
    registrationPresent: Boolean(registered), mainPath };
}

// Git removal can leave a partial tree without a .git link. A matching
// inode cannot prove that the remaining files are still disposable. Compare
// against the frozen commit using a private index, never the parent's index.
async function assertResidualFilesSafe(manager, mainPath, { target, actor }) {
  const directory = await mkdtemp(join(tmpdir(), 'corptie-recovery-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index'), GIT_OPTIONAL_LOCKS: '0' };
    const git = args => manager.execFile('git', ['-C', mainPath, '--work-tree', target.path,
      '-c', 'core.fsmonitor=false', '-c', 'core.sparseCheckout=false', ...args], { env, encoding: 'utf8' });
    await git(['read-tree', target.headOid]);
    const { stdout } = await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
      ...(actor?.type === 'conflict_cleanup' ? [] : ['--ignored']), '--ignore-submodules=none']);
    // X is the difference from the maintenance branch. Y compares this
    // checkout with the deletion target. Only missing files are expected.
    for (const entry of stdout.split('\0')) {
      if (entry && entry[1] !== ' ' && entry[1] !== 'D')
        fail('TASK_DELETE_USER_CONFIRMATION_REQUIRED', '残留目录中有新增或修改的文件，已保留现场。');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function resumeTaskDeletionCleanup(manager, operation, recovery) {
  const target = operation.input.target;
  const cleanup = recovery.pendingCleanup;
  if (!operation.workerSessionId || operation.workerSessionId!==target?.workerSessionId
      || !cleanup?.recoveryRequired || cleanup.sourceWorktreeId!==target.worktreeId
      || cleanup.sourcePath!==target.path || cleanup.sourceBranch!==target.branchName
      || cleanup.sourceHead!==target.headOid) fail('TASK_DELETE_SCOPE_INVALID','清理回执不属于原会话或工作区。');
  await manager.store.updateWorkerSessionDeletionOperation(operation.operationId, { stage: 'worktree_recovery', result: { ...operation.result, cleanup } });
  await manager.store.readWorkerSessionDeletionRecoveryScope(target);
  await assertTaskWorktree(manager.store, target.repositoryId, { ...target, branchName: cleanup.sourceBranch });
  await assertGitBindingCurrent(manager.store, target.projectGitBinding);
  const current = await deletionDirectoryIdentity(target.path);
  if (current) {
    if (!cleanup.directoryIdentity || !identityKeys.every(key => current[key] === cleanup.directoryIdentity[key])) fail('TASK_DELETE_SCOPE_INVALID', '清理前目录身份发生变化。');
    const input = operation.input;
    if (!(isTaskDeletionUser(input.actor) && input.mode === 'force' && input.acknowledgeDataLoss === true))
      await assertResidualFilesSafe(manager, recovery.mainPath, input);
    const git = await lstat(`${target.path}/.git`).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (git) fail('TASK_DELETE_SCOPE_INVALID','清理前出现新的 Git 元数据。');
    // Existing native openat/O_NOFOLLOW implementation rejects link/mount races.
    const safety = manager.taskDeletionNativeSafety ?? loadNativeSafeDeletion();
    safety.delete(dirname(target.path), basename(target.path), cleanup.directoryIdentity);
  }
  if (recovery.registrationPresent) {
    await manager.runGit(recovery.mainPath, ['worktree', 'remove', '--force', '--force', target.path]);
  }
  const removed = { ...cleanup, worktreeRemoved: true };
  await manager.store.updateWorkerSessionDeletionOperation(operation.operationId, { stage: 'branch_cleanup', result: { ...operation.result, cleanup: removed } });
  if (await manager.gitOptionalOutput(recovery.mainPath, ['rev-parse', '--verify', `refs/heads/${cleanup.sourceBranch}`])) {
    await assertTaskWorktree(manager.store, target.repositoryId, { ...target, branchName: cleanup.sourceBranch });
    await manager.runGit(recovery.mainPath, ['update-ref', '-d', `refs/heads/${cleanup.sourceBranch}`, cleanup.sourceHead]);
  }
  manager.invalidateInspectionCache(target.repositoryId);
  return { ...removed, removed: true, branchDeleted: true };
}

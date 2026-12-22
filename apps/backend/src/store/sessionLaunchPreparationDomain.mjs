import {createHash} from 'node:crypto';
import {isMainThread} from 'node:worker_threads';
import {resolve} from 'node:path';
import {authorizeStartupDatabase} from './projectSessionStartupDomain.mjs';

const fail=(code,message)=>{throw Object.assign(new Error(message),{code,statusCode:409});};

export function createSessionLaunchPreparationDomain(store){
  if(isMainThread)throw new Error('Prepared Worktree claims require the central database Worker.');
  return {
    claimPreparedProjectSessionLaunch({workerSessionId,assigneeAgentId,providerId,title,workspace,idempotencyKey,sourceSessionId,
      dispatchInitialTurn=true,initialPrompt}){
      const task=store.getWorkerSession(workerSessionId);
      if(!task||task.archived||task.deletion_status||task.role_id!==assigneeAgentId)
        fail('START_TASK_STATE_CHANGED','Task ownership changed before prepared Worktree admission.');
      if(typeof idempotencyKey!=='string'||!idempotencyKey.trim())fail('IDEMPOTENCY_KEY_REQUIRED','A stable prepared startup identity is required.');
      const repositoryId=store.getWorkerSessionWorkspaceContext(task)?.repository?.id;
      const inventory=workspace?.worktreeId?store.getGitWorktree(workspace.worktreeId):null;
      if(!inventory||inventory.repositoryId!==repositoryId||inventory.isMain===true||inventory.availability!=='available'
        ||store.selectOne("SELECT 1 FROM project_git_bindings WHERE worktree_id=?",[inventory.worktreeId])
        ||resolve(inventory.canonicalPath||inventory.path)!==resolve(workspace?.path??''))
        fail('START_WORKTREE_INVENTORY_MISMATCH','Prepared Integration Worktree does not match the Task Repository inventory.');
      const command = {workerSessionId:task.id,assigneeAgentId,providerId,title,
        idempotencyKey,sourceSessionId,dispatchInitialTurn,...(initialPrompt?{initialPrompt}:{})};
      if (authorizeStartupDatabase(store, command).forkRequestId)
        fail('FORK_START_FORBIDDEN','A fork must prepare its own isolated Worktree.');
      const startupOperationId=`startup:${createHash('sha256').update(`${task.id}\0${idempotencyKey}`).digest('hex').slice(0,32)}`;
      store.db.run(`UPDATE git_worktrees SET dedicated=1,created_by_startup_operation_id=?
        WHERE worktree_id=? AND repository_id=? AND (created_by_startup_operation_id IS NULL OR created_by_startup_operation_id=?)`,
      [startupOperationId,inventory.worktreeId,repositoryId,startupOperationId]);
      if(store.db.getRowsModified()!==1||store.getGitWorktree(inventory.worktreeId)?.createdByStartupOperationId!==startupOperationId)
        fail('START_WORKTREE_COLLISION','Prepared Integration Worktree is already owned by another startup operation.');
      store.scheduleSave();
      return command;
    }
  };
}

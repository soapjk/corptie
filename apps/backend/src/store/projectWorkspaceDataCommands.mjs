import { sessionCleanupHandlers } from "./sessionCleanupDomain.mjs";
import { sessionArchiveBlocked } from "./sessionArchiveGuard.mjs";
import { projectGitHandlers } from "./projectGitDomain.mjs";
import { canInspectInterruptedDeletion, isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { isDescendant } from "../domain/sessionAuthorization.mjs";
import { integrationWriteWorktreeIds } from "../domain/worktreeCreationScope.mjs";
import { conflictStepAnswered } from "./conflictDecisionState.mjs";
import { unboundStartupId } from "./unboundStartupCleanup.mjs";
import { readDesktopCreationOperation } from "./desktopCreationOperation.mjs";
import {isDeepStrictEqual} from 'node:util';
import {sessionHasActiveRun} from "../utils/sessionPresentation.mjs";
import * as queries from './projectWorkspaceDataQueries.mjs';
import {createHash,randomUUID} from 'node:crypto';
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
const topic='project-workspace-effects';
const presentEffect=row=>row?{effectId:row.outbox_id,status:row.status,...JSON.parse(row.payload_json)}:null;
// Apply the caller's detail changes to the current job inside the writer transaction.
function mergeJobDetails(previous, proposed, current) {
  const merged = { ...current };
  for (const key of new Set([...Object.keys(previous), ...Object.keys(proposed)])) {
    if (isDeepStrictEqual(previous[key], proposed[key])) continue;
    if (key === 'audit' && Array.isArray(proposed.audit)) {
      const prefix = previous.audit ?? [];
      if (isDeepStrictEqual(proposed.audit.slice(0, prefix.length), prefix)) {
        merged.audit = [...(current.audit ?? []), ...proposed.audit.slice(prefix.length)];
        continue;
      }
    }
    if (!isDeepStrictEqual(current[key], previous[key]) && !isDeepStrictEqual(current[key], proposed[key]))
      fail('INTEGRATION_JOB_STATE_CHANGED', 'Another executor updated the same integration step.');
    if (Object.hasOwn(proposed, key)) merged[key] = proposed[key];
    else delete merged[key];
  }
  return merged;
}
export const projectWorkspaceDataHandlers={
 ...projectGitHandlers,
 ...sessionCleanupHandlers,
 ...queries,
 claimWorkspacePathEffect(store,scope,phase){
  if(!['settings','resume'].includes(phase))fail('WORKSPACE_EFFECT_KIND_INVALID');
  const logical=store.getLogicalSession(scope.logicalSessionId),target=store.getGitWorktree(scope.worktreeId);
  if(logical?.routingVersion!==scope.routingVersion||logical.activeBinding?.bindingId!==scope.bindingId||logical.activeWorkspaceId!==scope.worktreeId||(target?.canonicalPath||target?.path)!==scope.targetCwd)fail('WORKSPACE_ROUTE_CHANGED');
  const owner=`workspace-path:${scope.logicalSessionId}:${scope.routingVersion}:${scope.bindingId}`;
  const effectId=`workspace-path:${createHash('sha256').update(JSON.stringify([owner,scope.targetCwd,phase])).digest('hex')}`;
  const row=store.selectOne('SELECT * FROM host_effect_outbox WHERE outbox_id=?',[effectId]);
  if(row){const old=presentEffect(row);if(old.outcome==='completed')return {...old,completed:true};if(old.outcome==='rejected')throw Object.assign(new Error(old.error?.message??'Provider rejected workspace path update.'),{code:old.error?.code??'WORKSPACE_PROVIDER_REJECTED'});throw Object.assign(new Error('Workspace path update has an unconfirmed Provider outcome.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});}
  const pending=store.selectOne("SELECT outbox_id FROM host_effect_outbox WHERE topic=? AND json_extract(payload_json,'$.owner')=? AND json_extract(payload_json,'$.outcome') IN ('executing','unknown') LIMIT 1",[topic,owner]);
  if(pending)throw Object.assign(new Error('Another workspace path update has an unconfirmed outcome.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
  const claimId=randomUUID();store.enqueueEventOutbox({outboxId:effectId,topic,eventType:'workspace-path-provider',sessionId:logical.legacySessionId,createdAt:new Date().toISOString(),payload:{owner,scope,phase,claimId,outcome:'executing'}});return {effectId,claimId};
 },

 readWorkspaceProviderEffects(store,transitionId){return store.selectAll("SELECT * FROM host_effect_outbox WHERE topic=? AND json_extract(payload_json,'$.owner')=? AND event_type='workspace-provider' ORDER BY created_at,outbox_id",[topic,transitionId]).map(presentEffect);},
 advanceWorkspaceTransition(store,expected,patch){
  const current=store.getWorkspaceTransition(expected.transitionId);
  if(!current || current.phase !== expected.phase || current.newThreadId !== expected.newThreadId
    || current.handoffTurnId !== expected.handoffTurnId || current.strategy !== expected.strategy
    || current.targetWorktreeId !== expected.targetWorktreeId || current.targetCwd !== expected.targetCwd
    || current.sourceRoutingVersion !== expected.sourceRoutingVersion)fail('WORKSPACE_TRANSITION_STATE_CHANGED');
  if(['committed','failed'].includes(current.phase)&&current.phase!==patch.phase)fail('WORKSPACE_TRANSITION_TERMINAL');
  const phases=['waitingForTurn','preflighting','forking','validatingInstructions','committingRoute','committed'];
  if(patch.phase!=='failed'&&(phases.indexOf(patch.phase)<phases.indexOf(current.phase)||!phases.includes(patch.phase)))fail('WORKSPACE_TRANSITION_PHASE_INVALID');
  const logical=store.getLogicalSession(current.logicalSessionId);
  if(current.phase!=='committed'&&(logical?.routingVersion!==current.sourceRoutingVersion||logical.activeThreadId!==current.sourceThreadId))fail('WORKSPACE_ROUTE_CHANGED');
  if(patch.phase==='failed'&&projectWorkspaceDataHandlers.readWorkspaceProviderEffects(store,current.transitionId).some(effect=>['executing','unknown'].includes(effect.outcome)))throw Object.assign(new Error('Provider outcome remains unconfirmed.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
  return store.updateWorkspaceTransition(current.transitionId,patch);
 },
 prepareSessionRuntimeRestore(store,sessionId){
  const key=`runtime-release:${sessionId}`,old=store.getRuntimeState(key);
  if(['executing','unknown','restoring'].includes(old?.outcome))throw Object.assign(new Error('The previous runtime operation has an unconfirmed outcome.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
  const logical=store.getLogicalSessionByLegacySessionId(sessionId),claimId=randomUUID();
  const claim={sessionId,claimId,routingVersion:logical?.routingVersion??null,bindingId:logical?.activeBinding?.bindingId??null};
  store.setRuntimeState(key,{...claim,outcome:'restoring'});return claim;
 },
 settleSessionRuntimeRestore(store,claim,outcome){
  if(!['completed','rejected'].includes(outcome))fail('SESSION_RESTORE_OUTCOME_INVALID');
  const key=`runtime-release:${claim.sessionId}`,old=store.getRuntimeState(key),logical=store.getLogicalSessionByLegacySessionId(claim.sessionId);
  if(old?.claimId!==claim.claimId||old.outcome!=='restoring'||(logical?.routingVersion??null)!==claim.routingVersion||(logical?.activeBinding?.bindingId??null)!==claim.bindingId)fail('SESSION_RELEASE_CLAIM_CHANGED');
  if(outcome==='completed')store.clearSessionRuntimeReleaseReceipt(claim.sessionId);
  store.setRuntimeState(key,outcome==='completed'?null:{...old,outcome:'rejected'});return {outcome};
 },

 readTaskDeletionRecoveryScope(store,target){
  const task=store.getTask(target.taskId),binding=store.getTaskDeliveryBinding(target.taskId),source=store.getGitWorktree(target.worktreeId);
  if(!task||source?.isMain||source&&(source.path!==target.path||source.repositoryId!==target.repositoryId)||binding&&(binding.worktree_id!==target.worktreeId||binding.binding_revision!==target.bindingRevision))fail('TASK_DELETE_SCOPE_INVALID','The persisted deletion target binding changed.');
  const maintenance=projectGitHandlers.getProjectGitBinding(store,task.project_id);
  if(maintenance && (maintenance.status!=="ready" || maintenance.repositoryId!==target.repositoryId))
    fail("PROJECT_BUSY","项目维护分支尚不可用。");
  const main=maintenance ? store.getGitWorktree(maintenance.worktreeId) : store.getMainGitWorktree(target.repositoryId);
  if(!main||main.path===target.path)fail('TASK_DELETE_SCOPE_INVALID','The main checkout and deletion target are not distinct.');
  const sessions=store.listLogicalSessionsByWorkspaceId(target.worktreeId);
  for(const route of sessions)if((route.taskId??store.getSession(route.legacySessionId)?.taskId)!==target.taskId)fail('SHARED_WITH_ACTIVE_TASK');
  return {source,main,sessions:sessions.map(route=>({logicalSessionId:route.logicalSessionId,sessionId:route.legacySessionId}))};
 },

 readMarkdownCommitOwners,
 assertMarkdownCommitWritable,
 readCommitPolicyArtifactBinding,
 readConflictResolutionAgentContext(store,items){for(const item of items){const value=resolveConflictResolutionAgentContext(item,store);if(value)return value;}return null;},
 readIntegrationProjectChatAuthority(store, projectId) {
   const session = store.getProjectChatSession(projectId);
   const logical = session && store.getLogicalSessionByLegacySessionId(session.id);
   if (!session || session.projectId !== projectId || session.sessionKind !== "projectChat" || session.archived
       || session.deletedAt || !logical || logical.archived || logical.activeBinding?.state !== "active") {
     throw Object.assign(new Error("请先打开此项目的讨论会话，待连接就绪后重试冲突处理。"), {
       code: "INTEGRATION_PROJECT_CHAT_REQUIRED", statusCode: 409
     });
   }
   return logical.logicalSessionId;
 },
 canResumeUnstartedIntegrationTask(store, taskId) {
   const task = store.getTask(taskId);
   if (!task || task.archived || task.deletion_status || task.current_session_id
       || !(task.creation_state === "pending" || task.creation_state === "failed" && task.creation_error_code === "TASK_OUTSIDE_PROJECT")) return false;
   return !store.selectOne("SELECT 1 FROM project_session_startup_operations WHERE task_id=? LIMIT 1", [taskId])
     && !store.selectOne("SELECT 1 FROM sessions WHERE task_id=? LIMIT 1", [taskId]);
 },
 readRecoverableIntegrationStartup(store,taskId,key){return store.selectOne("SELECT source_session_id,provider_id FROM project_session_startup_operations WHERE task_id=? AND idempotency_key=? AND state='provider_bound' LIMIT 1",[taskId,key]);},
 readTaskCreationPair:verifiedTaskCreationPair,
 readDesktopCreationOperation,
 markTaskCreationPending(store,taskId,target){
  const task=store.getTask(taskId);
  if(!task)fail('TASK_NOT_FOUND');
  if(task.current_session_id || task.deletion_status || task.project_id!==target.projectId
    || (task.parent_task_id??null)!==target.parentTaskId || task.main_agent_id!==target.agentId)fail('TASK_SESSION_BINDING_CHANGED');
  // Binding consumes task_start_title_inputs. Keep the original request for
  // replay without replacing a previously recorded creation intent.
  if(task.creation_intent_json==null && task.creation_intent_fingerprint==null && typeof target.requestedTitle==='string'){
    store.db.run('UPDATE tasks SET creation_intent_json=? WHERE id=? AND creation_intent_json IS NULL',
      [JSON.stringify({version:1,request:{title:target.requestedTitle}}),taskId]);
  }
  return store.setTaskCreationState(taskId,'pending');
 },
 commitTaskCreationReady(store,taskId,sessionId){const pair=verifiedTaskCreationPair(store,taskId,sessionId);const changed=pair.task.creation_state!=='ready';const task=store.setTaskCreationState(taskId,'ready');return {...pair,task,changed};},
 recordTaskCreationFailure(store,taskId,{code,pending}){const task=store.getTask(taskId);if(!task)return {task:null,status:'missing'};try{const pair=verifiedTaskCreationPair(store,taskId,task.current_session_id);return {...pair,status:'binding_ready'};}catch(error){if(error.code!=='TASK_SESSION_BINDING_INCOMPLETE')throw error;}return {task:store.setTaskCreationState(taskId,pending?'pending':'failed',code),status:pending?'pending':'failed'};},
 readTaskDeletionAutomations(store,taskId){return store.listSessionsByTask(taskId).flatMap(session=>{const logical=store.getLogicalSessionByLegacySessionId(session.id);return logical?store.listScheduledSessionTasks({environment:store.environmentName,logicalSessionId:logical.logicalSessionId}):[];});},
 cancelTaskDeletionWakeups(store,taskId){let count=0;for(const task of projectWorkspaceDataHandlers.readTaskDeletionAutomations(store,taskId)){if(!['active','paused','error'].includes(task.status))continue;store.updateScheduledSessionTask(task.taskId,{status:'cancelled',cancelledAt:new Date().toISOString(),nextRunAt:null,pendingScheduledFor:null},task.resourceVersion);count++;}return {count};},

 readWorktreeIntegrationAncestors(store,ids){if(!Array.isArray(ids)||ids.length>500)fail('INVALID_WORKTREE_IDS');if(!ids.length)return[];
  return store.selectAll(`WITH RECURSIVE ancestors(id,parent_task_id) AS (SELECT t.id,t.parent_task_id FROM tasks t JOIN task_delivery_worktrees d ON d.task_id=t.id WHERE d.worktree_id IN (${ids.map(()=>'?').join(',')}) UNION SELECT t.id,t.parent_task_id FROM tasks t JOIN ancestors a ON t.id=a.parent_task_id) SELECT d.worktree_id FROM ancestors a JOIN task_delivery_worktrees d ON d.task_id=a.id`,ids);
 },
 assertChildDeliveryCommitScope(store,input){
  const task=store.getTask(input.taskId),parent=store.getTask(input.parentTaskId),binding=store.getTaskDeliveryBinding(input.taskId),tree=store.getGitWorktree(input.worktreeId);
  if(!task||!parent||task.deletion_status||task.archived||parent.deletion_status||parent.archived||task.parent_task_id!==parent.id||task.project_id!==parent.project_id||tree?.isMain||binding?.repository_id!==input.repositoryId||binding.worktree_id!==input.worktreeId||(!input.reclaiming && binding.binding_revision!==input.bindingRevision)||(tree?.canonicalPath||tree?.path)!==input.path)fail('TASK_DELIVERY_BINDING_CHANGED');
  if(queries.readOtherTaskWorktreeOwner(store,input.worktreeId,task.id)||queries.readCompetingChildDelivery(store,task.id,input.operationId??'')||queries.readActiveRepositoryIntegrationJobs(store,input.repositoryId).some(job=>{const plan=JSON.parse(job.details_json).plan;return(plan.writeWorktreeIds??plan.items?.map(item=>item.worktreeId)??[]).includes(input.worktreeId);}))fail('REPOSITORY_BUSY');
  for(const logical of store.listLogicalSessionsByWorkspaceId(input.worktreeId))if((logical.taskId??store.getSession(logical.legacySessionId)?.taskId)!==task.id)fail('WORKTREE_IN_USE');
  return {bindingRevision:binding.binding_revision};
 },
 recordTaskDeletionTarget(store,operationId,taskId,input){
  const operation=store.getTaskDeletionOperation(operationId),task=store.getTask(taskId);
  if(!operation||operation.taskId!==taskId||!['queued','running'].includes(operation.state)||!task)fail('TASK_DELETE_STATE_CONFLICT');
  if(operation.input.actor?.type !== 'child_delivery') {
    const binding=store.getTaskDeliveryBinding(taskId);
    if(input.target?.bindingRevision!=null && binding?.binding_revision!==input.target.bindingRevision)fail('TASK_DELIVERY_BINDING_CHANGED');
    if(input.target?.worktreeId && binding && binding.worktree_id!==input.target.worktreeId)fail('TASK_DELIVERY_BINDING_CHANGED');
  }
  store.db.run('UPDATE task_deletion_operations SET input_json=? WHERE operation_id=? AND task_id=?',[JSON.stringify(input),operationId,taskId]);
  return store.getTaskDeletionOperation(operationId);
 },
 markProjectInitializationWorkspaceOwned(store,workspaceId,root){
  const workspace=store.getWorkspace(workspaceId);if(workspace?.canonicalRootPath!==root)fail('PROJECT_DIRECTORY_CHANGED');
  store.db.run("UPDATE workspaces SET kind='managedLocal',ownership='corptieManaged' WHERE workspace_id=?",[workspaceId]);return store.getWorkspace(workspaceId);
 },
 readProjectForWorkspace:(store,id)=>store.selectOne('SELECT id FROM projects WHERE workspace_id=?',[id]),
 rollbackProjectInitializationResources(store,{projectId,repositoryId,repositoryOwned,workspaceId,workspaceOwned,root}){
  if(store.listSessionsByProject(projectId).some(session=>!session.deletedAt))fail('ROLLBACK_CONCURRENT_SESSION');
  const project=store.getProject(projectId);
  if(project&&project.workspaceId!==workspaceId)fail('PROJECT_DIRECTORY_CHANGED');
  if(workspaceId && store.getWorkspace(workspaceId)?.canonicalRootPath!==root)fail('PROJECT_DIRECTORY_CHANGED');
  store.db.run('DELETE FROM projects WHERE id=?',[projectId]);store.setRuntimeState(`project-local-state:${projectId}`,null);
  store.setRuntimeState(`project-create-input:${projectId}`,null);
  if(repositoryId&&repositoryOwned){const repo=store.getGitRepository(repositoryId);if(repo?.workspaceId!==workspaceId)fail('PROJECT_REPOSITORY_CHANGED');store.db.run('DELETE FROM git_repositories WHERE repository_id=?',[repositoryId]);}
  if(workspaceId&&workspaceOwned){if(store.selectOne('SELECT id FROM projects WHERE workspace_id=?',[workspaceId]))fail('WORKSPACE_ALREADY_BOUND');store.db.run('DELETE FROM workspaces WHERE workspace_id=?',[workspaceId]);}
  store.scheduleSave();return {rolledBack:true};
 },
 readTaskIntegrationGroupOrder(store,groups){
  const depth=group=>{let n=0,current=store.getTask(group.rootTaskId);const seen=new Set();while(current?.parent_task_id&&!seen.has(current.id)){seen.add(current.id);n++;current=store.getTask(current.parent_task_id);}return n;};
  return groups.sort((a,b)=>depth(b)-depth(a)||a.rootTaskId.localeCompare(b.rootTaskId));
 },
 assertTaskIntegrationGraphFresh(store,graph) {
    if (graph.version !== 1) throw fail("TASK_HIERARCHY_CHANGED", "Unsupported integration graph version.");
    for(const group of graph.groups) {
      const root=store.getTask(group.rootTaskId);
      if(!root || root.archived || root.deletion_status) throw fail("TASK_PARENT_UNAVAILABLE","The Task was removed or archived.");
      for(const item of group.bindings) {
        const binding=store.getTaskDeliveryBinding(item.taskId),task=store.getTask(item.taskId);
        if(!binding || !task || binding.worktree_id!==item.worktreeId
          || (task.parent_task_id ?? null)!==item.parentTaskId || task.project_id!==root.project_id)
          throw fail("TASK_DELIVERY_BINDING_CHANGED","A delivery target is no longer owned by this Task.");
      }
    }
    return graph;
  },

 recordStartupSessionCompensationFailure(store,sessionId){store.db.run("UPDATE sessions SET status='failed',updated_at=? WHERE id=? AND status NOT IN ('completed','deleted')",[new Date().toISOString(),sessionId]);return store.getSession(sessionId);},

 claimWorkspaceProviderEffect(store,transitionId,phase){
  if(!['fork','start','resume','settings','handoff-turn'].includes(phase))fail('WORKSPACE_EFFECT_KIND_INVALID');
  const transition=store.getWorkspaceTransition(transitionId),logical=transition&&store.getLogicalSession(transition.logicalSessionId);
  if(!transition||!logical?.activeBinding||logical.routingVersion!==transition.sourceRoutingVersion||logical.activeThreadId!==transition.sourceThreadId)fail('WORKSPACE_ROUTE_CHANGED');
  const effectId=`workspace-provider:${createHash('sha256').update(transitionId+'\0'+phase).digest('hex')}`;
  const row=store.selectOne('SELECT * FROM host_effect_outbox WHERE outbox_id=?',[effectId]);
  if(row){const old=presentEffect(row);if(old.outcome==='completed')return {...old,completed:true};if(old.outcome==='rejected')throw Object.assign(new Error(old.error?.message??'Provider rejected the transition.'),{code:old.error?.code??'WORKSPACE_PROVIDER_REJECTED'});throw Object.assign(new Error('The previous Provider transition has an unknown outcome.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});}
  const claimId=randomUUID();store.enqueueEventOutbox({outboxId:effectId,topic,eventType:'workspace-provider',sessionId:logical.legacySessionId,createdAt:new Date().toISOString(),payload:{owner:transitionId,phase,claimId,outcome:'executing',sourceRoutingVersion:logical.routingVersion}});
  return {effectId,claimId};
 },
 settleWorkspaceProviderEffect(store,claim,{outcome,result=null,error=null}){
  if(!['completed','rejected'].includes(outcome))fail('WORKSPACE_EFFECT_OUTCOME_INVALID');
  const row=store.selectOne('SELECT * FROM host_effect_outbox WHERE topic=? AND outbox_id=?',[topic,claim.effectId]),old=presentEffect(row);
  if(!old||old.claimId!==claim.claimId||old.outcome!=='executing')fail('WORKSPACE_EFFECT_CLAIM_CHANGED');
  const payload={...JSON.parse(row.payload_json),outcome,result,error};
  if(Buffer.byteLength(JSON.stringify(payload))>256*1024)fail('WORKSPACE_EFFECT_RECEIPT_TOO_LARGE');
  store.db.run("UPDATE host_effect_outbox SET payload_json=?,status='published',published_at=? WHERE outbox_id=? AND topic=?",[JSON.stringify(payload),new Date().toISOString(),claim.effectId,topic]);
  return {completed:true};
 },

 recordChildStartupWorktreeIntent(store,{startupId,taskId,repositoryId,targetPath,branchName,parentPath}){
  const startup=store.selectOne('SELECT state,task_id,repository_id FROM project_session_startup_operations WHERE startup_operation_id=?',[startupId]);
  if(startup?.state!=='allocated'||startup.task_id!==taskId||startup.repository_id!==repositoryId)fail('START_READY_COMMIT_CONFLICT');
  if(store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE task_id=?',[taskId]))fail('CHILD_RECLAMATION_ACTIVE');
  store.db.run('INSERT INTO child_startup_worktree_intents VALUES(?,?,?,?,?)',[startupId,targetPath,branchName,parentPath,repositoryId]);
  return true;
 },
 claimWorktreeForStartup(store,operationId,worktreeId,repositoryId,{includeInventory=true}={}){
  const operation=store.selectOne('SELECT * FROM project_session_startup_operations WHERE startup_operation_id=?',[operationId]);
  const task=operation&&store.getTask(operation.task_id),tree=store.getGitWorktree(worktreeId);
  if(!operation||operation.state!=='allocated'||operation.repository_id!==repositoryId||!task||task.deletion_status||store.getTaskWorkspaceContext(task)?.repository?.id!==repositoryId||tree?.repositoryId!==repositoryId||tree.isMain)fail('START_READY_COMMIT_CONFLICT');
  if(store.selectOne("SELECT 1 FROM project_git_bindings WHERE worktree_id=?",[worktreeId]) ||
    (tree.createdByStartupOperationId&&tree.createdByStartupOperationId!==operationId))fail('START_WORKTREE_COLLISION');
  store.db.run('UPDATE git_worktrees SET dedicated=1,created_by_startup_operation_id=? WHERE worktree_id=? AND repository_id=? AND (created_by_startup_operation_id IS NULL OR created_by_startup_operation_id=?)',[operationId,worktreeId,repositoryId,operationId]);
  if(store.db.getRowsModified()!==1)fail('START_WORKTREE_COLLISION');
  return includeInventory ? store.getGitWorktree(worktreeId) : { worktreeId };
 },

 transitionWorktreeIntegrationJob(store,expected,patch){
  const current=store.getWorktreeIntegrationJob(expected.id);
  if (current?.phase === "superseded" && !current.details.supersededByDeliveryId)
    fail("PROJECT_BINDING_CHANGED","项目维护分支已更换，请重新预览。");
  if (current?.phase === "superseded") fail("INTEGRATION_JOB_SUPERSEDED", `该作业已由交付 ${current.details.supersededByDeliveryId} 接替。`);
  const reviewingRollback = ['rollback_stop_requested','rollback_review_opened','rollback_interrupted'].includes(patch.auditEvent);
  const stopping = (patch.status === 'cancellation_requested' && patch.phase !== 'rollback_running')
    || patch.auditEvent === 'cancellation_requested';
  if (!current || current.status !== expected.status || (!stopping && (current.phase !== expected.phase
      || current.details.currentWorktreeId !== expected.details.currentWorktreeId
      || current.details.dispatchRevision !== expected.details.dispatchRevision)))
    fail('INTEGRATION_JOB_STATE_CHANGED','The integration step is no longer current.');
  if (patch.details) patch = { ...patch, details: mergeJobDetails(expected.details, patch.details, current.details) };
  const transitions={awaiting_confirmation:['queued','completed','canceled'],queued:['running','paused','cancellation_requested','canceled','replanning','completed'],running:['queued','paused','cancellation_requested','completed','failed','canceled','replanning'],paused:['queued','running','cancellation_requested','canceled','replanning','completed'],cancellation_requested:['paused','canceled','completed'],replanning:['queued','paused','canceled','completed'],failed:['queued','paused','replanning','canceled'],completed:[],canceled:[]};
  if(patch.status&&patch.status!==current.status&&!transitions[current.status]?.includes(patch.status))fail('INTEGRATION_JOB_TRANSITION_INVALID');
  const canceling = stopping || reviewingRollback || patch.auditEvent === 'rollback_confirmed' || current.status === 'cancellation_requested' || patch.status === 'canceled'
    || patch.auditEvent === 'execution_canceled' || patch.auditEvent === 'sync_source_cancellation_verified'
    || patch.phase === 'cancellation_cleanup_failed';
  const plan=canceling ? null : (patch.details?.plan??current.details?.plan);
  if(plan?.orchestration)projectWorkspaceDataHandlers.assertTaskIntegrationGraphFresh(store,plan.orchestration);
  if(plan?.taskScope){const root=store.getTask(plan.taskScope.rootTaskId),binding=root&&store.getTaskDeliveryBinding(root.id);
   if(!root||root.deletion_status||root.archived||binding?.repository_id!==current.repositoryId)fail('TASK_DELIVERY_BINDING_CHANGED');
  }
  const verified = patch.auditEvent === "conflict_resolution_verified";
  if (!verified && !["conflict_waiting_for_user","conflict_resolution_blocked"].some(phase => phase === current.phase || phase === patch.phase))
    return store.updateWorktreeIntegrationJob(current.id,patch);
  return store.runInTransaction(() => {
    const updated = store.updateWorktreeIntegrationJob(current.id,patch);
    if (verified) {
      const resolution = current.details.conflictResolution;
      const plan = store.records.executionChecklist.currentPlan(resolution.taskId);
      if (plan?.lifecycle === "completed" && plan.instructionId === resolution.instructionId &&
          store.getLogicalSession(plan.logicalSessionId)?.legacySessionId === resolution.sessionId) {
        const cards = store.selectAll(`SELECT id FROM session_items WHERE session_id=? AND binding_id=?
          AND created_at BETWEEN ? AND ? AND type='userInput' AND status='pending'
          AND json_extract(raw_metadata_json,'$.userInput.responseMode')='message'`,
          [resolution.sessionId,plan.anchorBindingId,plan.createdAt,plan.updatedAt]);
        for (const card of cards) {
          const item = store.getSessionItem(resolution.sessionId,card.id);
          store.upsertTimelineItemProjection(resolution.sessionId,{...item,status:"cancelled"});
        }
      }
    }
    const previous = ["conflict_waiting_for_user","conflict_resolution_blocked"].includes(current.phase) && current.details.conflictResolution?.decisionNotice;
    const next = ["conflict_waiting_for_user","conflict_resolution_blocked"].includes(updated.phase) && updated.details.conflictResolution?.decisionNotice;
    if (previous?.id !== next?.id) {
      if (previous) {
        if (previous.messageId === previous.id) {
          const card = store.getSessionItem(previous.sessionId,previous.id);
          if (card?.type === "userInput" && card.status === "pending")
            store.upsertTimelineItemProjection(previous.sessionId,{...card,status:"cancelled"});
        }
        store.db.run("DELETE FROM child_progress_attention WHERE owner_id=? AND notice_id=?",[current.id,previous.id]);
        store.db.run("INSERT OR IGNORE INTO child_progress_resolved_notices VALUES(?,?,?)",[previous.id,previous.sessionId,new Date().toISOString()]);
      }
      if (next?.messageId === next?.id && next) {
        const question = updated.phase === "conflict_waiting_for_user";
        const userInput = question && {schemaVersion:1,kind:"question",responseMode:"message",isBlocking:false,canCancel:false,
          questions:[{id:"decision",header:"",question:next.body,isOther:true,isSecret:false,selectionMode:"single"}]};
        store.upsertTimelineItemProjection(next.sessionId,{id:next.id,turnId:next.id,type:question ? "userInput" : "agentMessage",
          status:question ? "pending" : "completed",turnStatus:"completed",createdAt:next.occurredAt,text:next.body,
          ...(question && {rawMetadataJSON:JSON.stringify({userInput,conflictStepId:next.stepId})})});
      }
      if (next) store.db.run("INSERT OR REPLACE INTO child_progress_attention(owner_id,session_id,reason,state,notice_id,title,occurred_at) VALUES(?,?,?,?,?,?,?)",
        [current.id,next.sessionId,next.body,updated.phase === "conflict_resolution_blocked" ? "blocked" : "waiting_input",next.id,next.title,next.occurredAt]);
    }
    return updated;
  });
 },
 claimArchivedSessionRuntimeRelease(store,sessionId,reason){
  const session=store.getSession(sessionId);
  if(!session?.archived)return {allowed:false,reason:'session_not_archived'};
  if(store.hasUnsettledSessionRuntimeWork(sessionId))return {allowed:false,reason:'session_busy'};
  const key=`runtime-release:${sessionId}`,old=store.getRuntimeState(key);
  if(['executing','unknown','restoring'].includes(old?.outcome))return {allowed:false,reason:'outcome_unknown'};
  const claimId=randomUUID();store.setRuntimeState(key,{claimId,outcome:'executing',reason,archivedAt:session.archivedAt??null});return {allowed:true,claimId,sessionId};
 },
 settleArchivedSessionRuntimeRelease(store,claim,{outcome,reason}){
  const key=`runtime-release:${claim.sessionId}`,old=store.getRuntimeState(key);
  if(!old||old.claimId!==claim.claimId||old.outcome!=='executing')fail('SESSION_RELEASE_CLAIM_CHANGED');
  if(!['completed','rejected','unknown'].includes(outcome))fail('SESSION_RELEASE_OUTCOME_INVALID');
  if(outcome==='completed')store.markSessionRuntimeReleased(claim.sessionId,reason);
  store.setRuntimeState(key,{...old,outcome});return {outcome};
 },

 claimTaskDeletionPass(store,operationId,inspection=null){
  const operation=store.getTaskDeletionOperation(operationId);if(!operation)fail('TASK_DELETE_OPERATION_NOT_FOUND');
  if(operation.state==='succeeded')return {settled:operation};
  if(!['queued','running'].includes(operation.state))fail('TASK_DELETE_STATE_CONFLICT');
  // Ordinary task reads intentionally hide tombstones. Only this operation's
  // recovery command may inspect its persisted target identity after a lost ACK.
  const task=store.selectOne("SELECT id,deletion_status,deletion_worktree_removed_at,resource_version,updated_at FROM tasks WHERE id=?",[operation.taskId]);
  if(task?.deletion_status==='deleted'){
   const latest=store.selectOne('SELECT operation_id FROM task_deletion_operations WHERE task_id=? ORDER BY rowid DESC LIMIT 1',[operation.taskId]);
   const claims=store.selectAll("SELECT outbox_id,payload_json FROM host_effect_outbox WHERE topic='task-deletion-effects' AND json_extract(payload_json,'$.owner')=? AND status='pending'",[operationId]);
   if(latest?.operation_id!==operationId||!claims.length||!['finalizing','outcome_unknown'].includes(operation.stage))fail('TASK_DELETE_STATE_CONFLICT');
   const completedAt=task.updated_at??new Date().toISOString();
   const result={...operation.result,ok:true,taskId:operation.taskId,resources:{...operation.result?.resources,alreadyDeleted:true}};
   const settled=store.updateTaskDeletionOperation(operationId,{state:'succeeded',stage:'completed',errorCode:null,errorMessage:null,retryable:false,result,completedAt});
   for(const row of claims)store.db.run("UPDATE host_effect_outbox SET status='published',published_at=?,payload_json=? WHERE outbox_id=? AND status='pending'",[completedAt,JSON.stringify({...JSON.parse(row.payload_json),outcome:'succeeded',evidence:{kind:'task_tombstone',taskId:task.id,resourceVersion:task.resource_version}}),row.outbox_id]);
   return {settled};
  }
  const pending = store.selectAll(`SELECT outbox_id,payload_json FROM host_effect_outbox
    WHERE topic='task-deletion-effects' AND status='pending' AND json_extract(payload_json,'$.owner')=? LIMIT 2`, [operationId]);
  const old = pending[0];
  if (old && pending.length === 1 && operation.state === "running" && operation.input.quickCleanup
      && task?.deletion_status === "deleting" && operation.input.target.sessionIds.length === 1
      && (!operation.input.deleteWorktree || task.deletion_worktree_removed_at)) {
    // Resume only this operation's exact job or its committed handoff. Neither
    // an absent session nor a temporary erasure fence proves completion.
    const [sessionId] = operation.input.target.sessionIds;
    const claim = JSON.parse(old.payload_json);
    if (claim.owner === operationId && claim.effectId === old.outbox_id && claim.claimId && claim.outcome === "executing"
        && !store.selectOne("SELECT 1 FROM sessions WHERE task_id=? AND deleted_at IS NULL",[operation.taskId])) {
      if (operation.stage === "finalizing" && operation.result?.sessionErased === true)
        return {...claim, resumeStage:"finalizing"};
      if (operation.stage === "session_cleanup" && store.selectOne(`SELECT 1 FROM session_erasure_jobs
          WHERE session_id=? AND logical_id=? AND task_id=? AND json_extract(targets_json,'$.cleanupOperationId')=?`,
        [sessionId,operation.input.expected.logicalSessionId,operation.taskId,operationId]))
        return {...claim, resumeStage:"session_cleanup"};
    }
  }
  if (inspection && pending.length === 1 && task?.deletion_status === "deleting" && !task.deletion_worktree_removed_at
      && canInspectInterruptedDeletion(operation) && inspection.attempt === operation.attempt
      && inspection.updatedAt === operation.updatedAt && isDeepStrictEqual(inspection.target, operation.input.target)) {
    const claim = JSON.parse(old.payload_json);
    if (claim.effectId === old.outbox_id && claim.claimId && claim.outcome === "executing"
        && matchesDeletionScope(store, operation)) {
      const message = "上次清理在删除工作树前中断。请重新检查后重试。";
      const settled = projectWorkspaceDataHandlers.settleTaskDeletionPass(store, claim, {
        state: "failed", stage: operation.input.quickCleanup ? "retained" : "cleanup", errorCode: "TASK_DELETE_INTERRUPTED", errorMessage: message,
        retryable: !operation.input.quickCleanup, completedAt: new Date().toISOString()
      });
      if (!operation.input.quickCleanup) store.markTaskDeletion(operation.taskId, "delete_failed", message);
      return { settled };
    }
  }
  // Earlier versions held the entire cleanup pass when this precondition
  // failed before any Provider stop was issued. Close only that known pass.
  if(old && operation.stage==='outcome_unknown' && operation.errorCode==='TASK_DELETE_RECEIPT_MISSING'
    && operation.errorMessage==='清理任务资源时缺少完成回执。Delivery outcome is unknown; no Provider stop was confirmed.'){
   const message='会话停止前发现未核对的消息状态，请重试以重新检查。';
   const settled=projectWorkspaceDataHandlers.settleTaskDeletionPass(store,JSON.parse(old.payload_json),{
    state:'failed',stage:'cleanup',errorCode:'SESSION_DELIVERY_UNSETTLED',errorMessage:message,
    retryable:true,completedAt:new Date().toISOString()});
   store.markTaskDeletion(operation.taskId,'delete_failed',message);
   return {settled};
  }
  if(old || inspection)throw Object.assign(new Error('The prior task cleanup has no durable outcome; existing resources need inspection.'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown',statusCode:409});
  const effect={effectId:`task-deletion-effect:${randomUUID()}`,claimId:randomUUID(),owner:operationId};
  store.enqueueEventOutbox({outboxId:effect.effectId,topic:'task-deletion-effects',eventType:'task-cleanup',createdAt:new Date().toISOString(),payload:{...effect,outcome:'executing'}});return effect;
 },
 settleTaskDeletionPass(store,claim,patch){
  const row=store.selectOne("SELECT * FROM host_effect_outbox WHERE topic='task-deletion-effects' AND outbox_id=?",[claim.effectId]);
  if(!row||JSON.parse(row.payload_json).claimId!==claim.claimId||row.status!=='pending')fail('TASK_DELETE_STATE_CONFLICT');
  if(!['succeeded','failed'].includes(patch.state))fail('TASK_DELETE_STATE_CONFLICT');
  const result=store.updateTaskDeletionOperation(claim.owner,patch);
  if (result.input.quickCleanup && result.stage === "retained") store.markTaskDeletion(result.taskId,null);
  store.db.run("UPDATE host_effect_outbox SET status='published',published_at=?,payload_json=? WHERE outbox_id=?",[new Date().toISOString(),JSON.stringify({...JSON.parse(row.payload_json),outcome:patch.state}),claim.effectId]);return result;
 },
 holdTaskDeletionOutcome(store,id,detail){
  const operation=store.getTaskDeletionOperation(id);if(!operation||['failed','succeeded'].includes(operation.state))return operation;
  if(operation.stage==='outcome_unknown')return operation;
  const stage={session_cleanup:'清理会话',artifact_cleanup:'清理文件',finalizing:'登记删除完成',cleanup:'清理任务资源'}[operation.stage] ?? operation.stage;
  return store.updateTaskDeletionOperation(id,{stage:'outcome_unknown',errorCode:'TASK_DELETE_RECEIPT_MISSING',errorMessage:`${stage}时缺少完成回执。${detail || ''}`,retryable:false});
 },
 holdWorktreeIntegrationOutcome(store,id,diagnostic=null){
  const job=store.getWorktreeIntegrationJob(id);if(!job||['completed','canceled'].includes(job.status))return job;
  return store.updateWorktreeIntegrationJob(id,{status:'paused',phase:'outcome_unknown',error:diagnostic?.message ?? 'Git 或 Provider 操作结果待确认，系统不会自动重放。',details:{...job.details,...(diagnostic && {failureDiagnostic:diagnostic})}});
 },
 recordConflictSessionCleanup(store,id,receipt){
  const job=store.getWorktreeIntegrationJob(id);
  if(job?.status!=="completed" || !job.details.conflictAutomation?.taskId)return null;
  if(job.details.conflictAutomation.cleanup?.state === "completed" || isDeepStrictEqual(job.details.conflictAutomation.cleanup,receipt))return null;
  const audit=[...(job.details.audit ?? []),{at:new Date().toISOString(),event:"conflict_cleanup_"+receipt.state,
    ...(receipt.code && {code:receipt.code}),...(receipt.reason && {message:receipt.reason})}];
  return store.updateWorktreeIntegrationJob(id,{details:{...job.details,audit,
    conflictAutomation:{...job.details.conflictAutomation,cleanup:receipt}}});
 },
 readTaskDeletionAuthorization(store,actor,taskId){
  const task=store.getTask(taskId);if(!task)return false;
  if(actor?.type==='user')return isTaskDeletionUser(actor);
  if (actor?.type === "startup_cleanup") {
    const latest = store.selectOne("SELECT startup_operation_id,state,initial_turn_state FROM project_session_startup_operations WHERE task_id=? ORDER BY rowid DESC LIMIT 1",[taskId]);
    return Boolean(task.parent_task_id && task.creation_state === "failed" && !task.current_session_id &&
      latest?.startup_operation_id === actor.id && latest.initial_turn_state !== "accepted" &&
      ["failed_compensated","failed_manual_cleanup"].includes(latest.state) &&
      !store.selectOne("SELECT 1 FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' LIMIT 1",[taskId]));
  }
  if (actor?.type === "conflict_cleanup") {
    const job = store.getWorktreeIntegrationJob(actor.id), owner = job?.details.conflictAutomation;
    if (job?.status !== "completed" || owner?.taskId !== taskId || !owner.sessionId || !owner.workspaceId ||
        !["worktree_management","child_reclamation"].includes(task.processing_source) ||
        task.processing_job_id !== job.id || task.parent_task_id) return false;
    if ((!task.deletion_status && task.current_session_id !== owner.sessionId) ||
        store.selectOne("SELECT 1 FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')!='deleted' LIMIT 1",[taskId])) return false;
    const sessions = store.selectAll(`SELECT s.id, s.archived, ${sessionArchiveBlocked} AS busy FROM sessions s
      WHERE s.task_id=? AND s.deleted_at IS NULL LIMIT 2`,[taskId]);
    if (sessions.some(session => session.id !== owner.sessionId)) return false;
    if ((!task.deletion_status && sessions.length !== 1) || sessions[0]?.archived || sessions[0]?.busy
      || store.hasPendingScheduledWakeForTask(taskId)) {
      fail("CONFLICT_CLEANUP_BUSY","冲突会话还有待处理的消息或执行，已保留。");
    }
    // A completed process wake, checklist continuation or answer can be part of
    // the merge itself. Require its original record in this Session, never infer
    // ownership from the message text.
    if (store.selectOne(`SELECT 1 FROM agent_operations a WHERE a.session_id=? AND a.kind='user'
      AND CASE json_extract(a.source_json,'$.type')
        WHEN 'session-initialization' THEN 0
        WHEN 'worktree-integration' THEN 0
        WHEN 'mailbox_event' THEN NOT EXISTS (
          SELECT 1 FROM agent_operations origin WHERE origin.task_id=json_extract(a.source_json,'$.checklistContinuation.instructionId')
          AND origin.session_id=a.session_id AND json_extract(origin.source_json,'$.type') IN ('session-initialization','worktree-integration'))
        WHEN 'scheduled_session_task' THEN NOT EXISTS (
          SELECT 1 FROM scheduled_session_tasks t JOIN logical_sessions l ON l.logical_session_id=t.logical_session_id
          WHERE t.task_id=json_extract(a.source_json,'$.scheduledTaskId') AND l.legacy_session_id=a.session_id
          AND t.source_type='session' AND t.source_id=t.logical_session_id AND t.schedule_type='process' AND t.status='completed')
        ELSE NOT EXISTS (
          SELECT 1 FROM session_items i WHERE i.id=json_extract(a.source_json,'$.userInputItemId')
          AND i.session_id=a.session_id AND i.turn_id=json_extract(a.source_json,'$.userInputTurnId')
          AND i.type='userInput' AND i.status='submitted')
      END
      LIMIT 1`,[owner.sessionId])) fail("CONFLICT_SESSION_CONTINUED","冲突会话收到其他指令，已保留。");
    const plan = store.records.executionChecklist.currentPlan(taskId);
    if (plan && !plan.closed && plan.lifecycle !== "completed" &&
        plan.steps.some(step => step.status === "blocked" && /需要用户决定|等待用户(?:选择|决定)/u.test(step.reason ?? "")
          && !conflictStepAnswered(store, owner.sessionId, plan, step))) {
      fail("CONFLICT_CLEANUP_WAITING_INPUT","冲突会话还有待答问题，答复后继续清理。");
    }
    if (store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND type IN ('userInput','approval','choice') AND status IN ('pending','dispatching') LIMIT 1",[owner.sessionId]) ||
        store.selectOne("SELECT 1 FROM child_progress_attention WHERE session_id=? LIMIT 1",[owner.sessionId]))
      fail("CONFLICT_CLEANUP_WAITING_INPUT","冲突会话还有待答问题，答复后继续清理。");
    return true;
  }
  if(actor?.type==='parent_session')return authorizesParentDeletion(store,actor.id,task);
  if(actor?.type==='child_delivery'){
    const row=store.selectOne('SELECT * FROM child_task_delivery_operations WHERE operation_id=?',[actor.id]);
    if(!row||row.child_task_id!==taskId||row.phase!=='cleanup'||!['running','waiting'].includes(row.state))return false;
    const progress=JSON.parse(row.progress_json);return progress.codeDelivered===true&&progress.artifactsDelivered===true;
  }
  return false;
 },
 beginAuthorizedTaskDeletion(store,taskId,input,key,options={}){
  // Concurrent retries can retire the task before the final receipt is
  // recorded. The server recomputes the target after removing the worktree.
  // Compare the original actor and options, never the transient target.
  if (options.retryFailed) {
    const prior = store.getTaskDeletionOperationByKey(taskId,key);
    if (prior && prior.state !== "failed" &&
        isDeepStrictEqual({...prior.input, target:null}, {...input, target:null})) return prior;
  }
  if(!projectWorkspaceDataHandlers.readTaskDeletionAuthorization(store,input.actor,taskId))fail('TASK_DELETE_FORBIDDEN');
  if (input.actor?.type==='child_delivery') {
    const row=store.selectOne('SELECT progress_json FROM child_task_delivery_operations WHERE operation_id=?',[input.actor.id]);
    const retained=row && JSON.parse(row.progress_json).preserveStartup;
    if (retained && (input.deleteWorktree!==false || unboundStartupId(store,store.getTask(taskId))!==retained.startupId)) fail('STARTUP_CLEANUP_SCOPE_CHANGED');
  }
  return store.beginTaskDeletionOperation(taskId,input,key,options);
 },
 prepareTaskDeletionSessionStop(store,sessionId){
  const session=store.getSession(sessionId),route=store.getLogicalSessionByLegacySessionId(sessionId);
  const deliveries=store.selectAll("SELECT delivery_id,status,provider_turn_id FROM message_deliveries WHERE session_id=? AND status IN ('queued','dispatching','accepted','processing')",[sessionId]);
  for(const row of deliveries)if(row.status==='queued')store.updateMessageDelivery(row.delivery_id,{status:'cancelled'});
  for(const task of store.listAgentTasksForSession(sessionId,{statuses:['queued']}))store.updateAgentTask(task.taskId,{status:'cancelled',cancellation:{actor:'task_deletion',reason:'TASK_DELETED'}});
  const running=store.listAgentTasksForSession(sessionId,{statuses:['running']});
  const turns=store.listUnsettledSessionTurns(sessionId);
  const active=['running','blocked'].includes(session?.status)||turns.length>0;
  return {sessionId,bindingId:route?.activeBinding?.bindingId,routingVersion:route?.routingVersion,active,deliveries:deliveries.filter(d=>d.status!=='queued'),running,
    expectedExecution:{sessionId,logicalSessionId:route?.logicalSessionId,bindingId:route?.activeBinding?.bindingId,routingVersion:route?.routingVersion,providerId:route?.activeBinding?.providerId,providerSessionId:route?.activeBinding?.providerSessionId,turnId:session?.activeTurnId??turns[0]?.turnId??null}};
 },
 commitTaskDeletionSessionStop(store,scope){
  const route=store.getLogicalSessionByLegacySessionId(scope.sessionId);
  if(route?.activeBinding?.bindingId!==scope.bindingId||route?.routingVersion!==scope.routingVersion)fail('STALE_WORKSPACE_ROUTE');
  for(const previous of scope.deliveries){const current=store.getMessageDelivery(previous.delivery_id);
   if(!current||['completed','failed','cancelled','withdrawn'].includes(current.status))continue;
   if(current.sessionId!==scope.sessionId||current.providerTurnId!==previous.provider_turn_id)fail('SESSION_EXECUTION_CHANGED');
   if(!scope.active){
    const turn=store.selectOne(`SELECT t.execution_status FROM message_deliveries d
     JOIN session_turns t ON t.session_id=d.session_id AND t.binding_id=d.binding_id
      AND t.routing_version=d.routing_version AND t.turn_id=d.provider_turn_id
     WHERE d.delivery_id=? AND t.execution_status IN ('completed','failed','cancelled')`,[previous.delivery_id]);
    if(!turn)fail('SESSION_DELIVERY_UNSETTLED','消息仍在处理中，尚无对应轮次结束的记录，请稍后重试。');
    store.updateMessageDelivery(previous.delivery_id,{status:turn.execution_status});
   }else store.updateMessageDelivery(previous.delivery_id,{status:'cancelled'});
  }
  for(const previous of scope.running){const current=store.getAgentTask(previous.taskId);
   if(!current||current.status!=='running')continue;
   if(current.sessionId!==scope.sessionId||current.startedAt!==previous.startedAt||current.targetTurnId!==previous.targetTurnId)fail('SESSION_EXECUTION_CHANGED');
   store.updateAgentTask(previous.taskId,{status:'cancelled',cancellation:{actor:'task_deletion',reason:'TASK_DELETED'}});
  }
  return {stopped:true};
 },

};

// Recheck the persisted owner and session identities in the transaction that
// closes the abandoned claim. All Git inspection happens before taking the lock.
function matchesDeletionScope(store, { taskId, operationId, input: { target } }) {
  const latest = store.selectOne("SELECT operation_id FROM task_deletion_operations WHERE task_id=? ORDER BY rowid DESC LIMIT 1", [taskId]);
  if (latest?.operation_id !== operationId) return false;
  const binding = store.getTaskDeliveryBinding(taskId);
  if ((binding?.binding_revision ?? null) !== target.bindingRevision
      || binding && (binding.repository_id !== target.repositoryId || binding.worktree_id !== target.worktreeId)) return false;
  if (store.selectOne("SELECT 1 FROM session_erasure_jobs WHERE task_id=? LIMIT 1", [taskId])) return false;
  const active = store.selectAll("SELECT id FROM sessions WHERE task_id=? AND deleted_at IS NULL", [taskId]);
  return isDeepStrictEqual(active.map(s => s.id).sort(), target.sessionIds);
}

function authorizesParentDeletion(store, logicalSessionId, child) {
  const logical = store.getLogicalSession(logicalSessionId);
  const session = logical && store.getSession(logical.legacySessionId);
  const parent = session?.taskId && store.getTask(session.taskId);
  return Boolean(logical?.activeBinding?.state === "active" && !logical.archived && session && !session.archived && !session.deletedAt
    && session.sessionKind === "worker" && parent && !parent.archived && !parent.deletion_status
    && parent.lifecycle_state !== "done" && isDescendant(store,parent,child));
}

function readCommitPolicyArtifactBinding(store, item) {
  const taskIds = new Set();
  const projectIds = new Set();
  for (const association of item.associations ?? []) {
    const session = association.sessionId ? store.getSession(association.sessionId) : null;
    const logical = association.logicalSessionId && store.getLogicalSession
      ? store.getLogicalSession(association.logicalSessionId)
      : null;
    const taskId = association.taskId ?? session?.taskId ?? session?.task_id
      ?? logical?.taskId ?? logical?.task_id ?? null;
    const task = taskId ? store.getTask(taskId) : null;
    const projectId = task?.project_id ?? task?.projectId ?? session?.projectId ?? session?.project_id
      ?? logical?.projectId ?? logical?.project_id ?? null;
    if (taskId && task) taskIds.add(taskId);
    if (projectId) projectIds.add(projectId);
  }
  if (projectIds.size !== 1) {
    const error = new Error(
      "The blocked Worktree must be associated with exactly one Project before its Markdown can become an Artifact."
    );
    error.code = "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS";
    error.statusCode = 409;
    throw error;
  }
  const projectId = [...projectIds][0];
  const taskId = taskIds.size === 1
    ? [...taskIds].find((id) => {
      const task = store.getTask(id);
      return (task?.project_id ?? task?.projectId) === projectId;
    }) ?? null
    : null;
  return { projectId, taskId };
}

function resolveConflictResolutionAgentContext(item, store) {
  const taskIds = [];
  for (const association of item?.associations ?? []) {
    if (association?.taskId) taskIds.push(association.taskId);
  }
  if (item?.worktreeId && typeof store?.listLogicalSessionsByWorkspaceId === "function") {
    for (const logical of store.listLogicalSessionsByWorkspaceId(item.worktreeId)) {
      const session = logical?.legacySessionId ? store.getSession(logical.legacySessionId) : null;
      if (session?.taskId) taskIds.push(session.taskId);
    }
  }
  for (const taskId of new Set(taskIds)) {
    const sourceTask = store.getTask(taskId);
    const project = sourceTask?.project_id ? store.getProject(sourceTask.project_id) : null;
    const agent = sourceTask?.main_agent_id ? store.getAgent(sourceTask.main_agent_id) : null;
    if (sourceTask && project && agent) {
      return { sourceTask, project, agent };
    }
  }
  return null;
}

function verifiedTaskCreationPair(store,taskId,sessionId){
 const task=store.getTask(taskId),session=sessionId?store.getSession(sessionId):null;
 if(!task||!session||(task.current_session_id??task.currentSessionId)!==session.id||(session.taskId??session.task_id)!==task.id||(session.projectId??session.project_id)!==(task.project_id??task.projectId)||session.deletedAt||session.deleted_at||session.status==='deleted'||session.sessionKind&&session.sessionKind!=='worker')fail('TASK_SESSION_BINDING_INCOMPLETE','The persisted companion Session is not bound to the same Task and Project.');
 return {task,session};
}

function readMarkdownCommitOwners(store,repositoryId,worktreeId) {
    const owner = worktreeId && projectGitHandlers.getWorktreeProjectId(store,worktreeId);
    const repository=store.getGitRepository(repositoryId);
    if(!repository?.workspaceId) return [];
    return store.selectAll(`SELECT p.id AS projectId,p.name AS title FROM projects p
      LEFT JOIN project_git_bindings b ON b.project_id=p.id
      WHERE (b.repository_id=? OR (b.project_id IS NULL AND p.workspace_id=?)) AND p.status='active' ORDER BY p.id`,[repositoryId,repository.workspaceId]).filter(row=>!owner || row.projectId===owner);
  }

function assertMarkdownCommitWritable(store,context) {
    // Committing to the current branch does not deliver it to its parent.
    for(const logical of store.listLogicalSessionsByWorkspaceId?.(context.workspace.worktreeId)??[]) {
      if(sessionHasActiveRun(store.getSession(logical.legacySessionId)) || store.hasUnsettledSessionRuntimeWork?.(logical.legacySessionId))
        fail("REPOSITORY_BUSY","A Session is executing in this Worktree. Wait for it to settle before committing.");
    }
    const jobs=store.selectAll(`SELECT id,status,phase,details_json FROM worktree_integration_jobs WHERE repository_id=?
      AND status IN ('queued','running','paused','cancellation_requested','replanning')
      AND NOT (status='paused' AND phase='rollback_review')`,[context.repository.id]);
    const busy=jobs.find(row=>{
      let details;try {details=JSON.parse(row.details_json);} catch {return true;}
      const plan = details?.plan;
      const ids = plan?.operationType === "sync" ? integrationWriteWorktreeIds(plan)
        : plan?.reservedWorktreeIds ?? plan?.items?.map(item => item.worktreeId);
      return !Array.isArray(ids) || (plan?.operationType === "sync" && ids.length === 0)
        || ids.some(id => !id) || ids.includes(context.workspace.worktreeId);
    });
    if(busy) fail("REPOSITORY_BUSY",`此工作树由集成任务 ${busy.id} 占用（${busy.phase}）。请在执行记录中查看该任务。`);
  }

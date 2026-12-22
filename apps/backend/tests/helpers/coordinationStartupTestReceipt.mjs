import {createHash} from 'node:crypto';
import {canonicalStartupJson} from '../../src/store/projectSessionStartupDomain.mjs';

// Historical ready-startup fixture. This seeds the complete durable operation,
// binding/activation proof and signed receipt; application code still reads it
// through the real central Worker. It does not replace the production proof port.
export function seedCoordinationStartupReceipt(store,{workerSessionId,sessionId,sourceSessionId,idempotencyKey}) {
  const task=store.getWorkerSession(workerSessionId),session=store.getSession(sessionId),logical=store.getLogicalSessionByLegacySessionId(sessionId);
  const old=store.selectOne('SELECT receipt_json FROM project_session_startup_receipts WHERE startup_operation_id=?',[`startup:test:${workerSessionId}`]);
  if(old)return {status:'ready',session,task,receipt:JSON.parse(old.receipt_json)};
  const now=new Date().toISOString(),oid='a'.repeat(40),tree='b'.repeat(40),hash='c'.repeat(64),path=session.external?.cwd??'/tmp';
  const repositoryId='repository:coordination-fixture',worktreeId=`worktree:fixture:${workerSessionId}`;
  if(!store.getGitRepository(repositoryId)){
    const workspaceId='workspace:coordination-fixture';
    store.db.run("INSERT INTO workspaces(workspace_id,kind,ownership,root_path,canonical_root_path,status,created_at,updated_at) VALUES(?,'linkedLocal','userManaged',?,?,'ready',?,?)",[workspaceId,path,path,now,now]);
    store.db.run('INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)',[repositoryId,workspaceId,'/tmp/coordination-fixture.git',now,now]);
  }
  store.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,git_dir,is_main,availability,head_oid,branch_ref,branch_name,detached,inventory_version,observed_at,raw_json)
    VALUES(?,?,?,?,?,0,'available',?,'refs/heads/fixture','fixture',0,'inventory:fixture',?,'{}')`,[worktreeId,repositoryId,path,path,`${path}/.git/test-${workerSessionId}`,oid,now]);
  const startupOperationId=`startup:test:${workerSessionId}`,providerBindingId=`startup-binding:test:${workerSessionId}`;
  store.db.run(`INSERT INTO project_session_startup_operations(startup_operation_id,project_id,worker_session_id,assignee_agent_id,provider_id,repository_id,source_session_id,idempotency_key,request_fingerprint,state,logical_session_id,legacy_session_id,worktree_id,provider_binding_id,binding_generation,correlation_id,allocated_at,worktree_prepared_at,session_bound_at,provider_bound_at,ready_at,updated_at,dispatch_initial_turn,initial_turn_state)
    VALUES(?,?,?,?,?,?,?,?,?,'ready',?,?,?,?,1,?,?,?,?,?,?,?,0,'pending')`,[startupOperationId,task.project_id,task.id,session.agentId,logical.activeBinding.providerId,repositoryId,sourceSessionId,idempotencyKey,hash,logical.logicalSessionId,session.id,worktreeId,providerBindingId,startupOperationId,now,now,now,now,now,now]);
  store.db.run(`INSERT INTO project_session_startup_bindings(provider_binding_id,startup_operation_id,project_id,worker_session_id,logical_session_id,repository_id,worktree_id,canonical_worktree_path,head_kind,branch,source_commit_oid,source_tree_oid,repository_inventory_version,workspace_resource_version,binding_generation,status,provider_id,provider_resource_id,provider_cwd_proof,tool_contract_hash,instruction_sources_hash,activation_proof_json,provider_context_hash,created_at,ready_at)
    VALUES(?,?,?,?,?,?,?,?,'branch','fixture',?,?,'inventory:fixture',1,1,'ready',?,?,?,?,?,?,?,?,?)`,[providerBindingId,startupOperationId,task.project_id,task.id,logical.logicalSessionId,repositoryId,worktreeId,path,oid,tree,logical.activeBinding.providerId,logical.activeBinding.providerSessionId??sessionId,path,hash,hash,JSON.stringify({providerResourceId:logical.activeBinding.providerSessionId??sessionId,canonicalWorkingDirectory:path,toolContractHash:hash,instructionSourcesHash:hash}),hash,now,now]);
  const unsigned={schemaVersion:2,status:'ready',startupOperationId,projectId:task.project_id,workerSessionId:task.id,logicalSessionId:logical.logicalSessionId,repositoryId,worktreeId,canonicalWorktreePath:path,headIdentity:{kind:'branch',branch:'fixture'},providerBindingId,bindingGeneration:1,sourceCommitOid:oid,sourceTreeOid:tree,baseRef:null,repositoryInventoryVersion:'inventory:fixture',workspaceResourceVersion:1,resourceVersion:1,providerContextHash:hash,toolContractHash:hash,instructionSourcesHash:hash,phaseTimestamps:{allocatedAt:now,worktreePreparedAt:now,sessionBoundAt:now,providerBoundAt:now,readyAt:now},compensation:{attempted:false,result:'not_required',completedSteps:[],failedStep:null},error:null};
  const receipt={...unsigned,receiptHash:createHash('sha256').update(canonicalStartupJson(unsigned)).digest('hex')};
  store.db.run('INSERT INTO project_session_startup_receipts(startup_operation_id,provider_binding_id,binding_generation,receipt_schema_version,receipt_hash,receipt_json,created_at,resource_version) VALUES(?,?,1,2,?,?,?,1)',[startupOperationId,providerBindingId,receipt.receiptHash,JSON.stringify(receipt),now]);
  return {status:'ready',session,task,receipt};
}

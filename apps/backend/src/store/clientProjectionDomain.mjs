import {loadStartupSessionInventory} from "../application/startupSessionInventory.mjs";
import {ClientResourceDatabase} from "./clientResourceDatabase.mjs";
import {isMainThread} from 'node:worker_threads';
import {createClientControlPlaneDatabase} from './clientControlPlaneDatabase.mjs';
import {ClientInventoryDatabase} from './clientInventoryDatabase.mjs';
import {ClientStateDatabase} from './clientStateDatabase.mjs';
import {VerificationBudgetDatabaseService} from './verificationBudgetDatabaseService.mjs';
import {conversationWorktreeBlocker} from '../application/workChatReadOnlyTurnService.mjs';
import {resolveMemorySourceSession} from '../application/memorySourceSession.mjs';
import {activeStoredSessionProjections,visibleStoredSessionProjections} from '../application/providerSessionProjection.mjs';

const parse=(value,fallback=null)=>{try{return value==null?fallback:JSON.parse(value);}catch{return fallback;}};
const idsOf=values=>[...new Set(values.filter(id=>typeof id==='string'&&id))];
const chunks=values=>Array.from({length:Math.ceil(values.length/200)},(_,i)=>values.slice(i*200,i*200+200));
const placeholders=ids=>ids.map(()=>'?').join(',');
const fail=(code,message)=>{throw Object.assign(new Error(message),{code,statusCode:400});};

// Runs inside the central Worker's existing read transaction. Rows, readiness
// facts and the revision therefore describe the same SQLite snapshot.
export function createClientProjectionDomain(store) {
 if(isMainThread)throw new Error('Client projections require the central database Worker.');
 function context(input={},sessions=null){
  const all=sessions??visibleStoredSessionProjections(store,store.listSessions({archived:false}));
  const bySession=new Map(all.map(session=>[session.id,session])),byLegacy=new Map(),byLogical=new Map(),mailbox=new Map(),tools=new Map();
  const legacyIds=idsOf(all.map(session=>session.id));
  for(const ids of chunks(legacyIds)){
   const routes=store.selectAll(`SELECT l.*,b.binding_id,b.provider_thread_id,b.state AS binding_state
     FROM logical_sessions l LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
     WHERE l.deleted_at IS NULL AND l.legacy_session_id IN (${placeholders(ids)})`,ids);
   for(const row of routes){const logical={logicalSessionId:row.logical_session_id,legacySessionId:row.legacy_session_id,
    activeThreadId:row.active_thread_id,activeWorkspaceId:row.active_workspace_id,repositoryId:row.repository_id,
    routingVersion:Number(row.routing_version),transitionState:row.transition_state,archived:Boolean(row.archived),
    activeBinding:row.provider_thread_id?{bindingId:row.binding_id,providerThreadId:row.provider_thread_id,state:row.binding_state}:null};
    byLegacy.set(logical.legacySessionId,logical);byLogical.set(logical.logicalSessionId,logical);}
  }
  const logicalIds=[...byLogical.keys()];
  for(const ids of chunks(logicalIds)){
   for(const row of store.selectAll(`SELECT mm.recipient_session_id,
     SUM(CASE WHEN mm.disposition='pending' AND (mm.intent IN ('action_required','response_required','notification') OR mm.manual_requested=1)
       AND COALESCE(d.status,'pending') IN ('pending','queued') AND (op.status IS NULL OR op.status='queued') THEN 1 ELSE 0 END) AS pending,
     SUM(CASE WHEN mm.read_at IS NULL THEN 1 ELSE 0 END) AS unread
     FROM session_mailbox_messages mm LEFT JOIN session_collaboration_deliveries d ON d.delivery_id=mm.channel_delivery_id
     LEFT JOIN agent_operations op ON op.task_id=mm.operation_id WHERE mm.recipient_session_id IN (${placeholders(ids)}) GROUP BY mm.recipient_session_id`,ids))
     mailbox.set(row.recipient_session_id,{pendingCount:Number(row.pending??0),unreadCount:Number(row.unread??0)});
   for(const row of store.selectAll(`SELECT m.logical_session_id,m.provider_binding_id,m.status,m.applied_version,m.desired_version,
     m.last_error_code,m.last_error_summary,m.exposure_plan_json,m.provider_receipt_json FROM session_tool_catalog_materializations m
     JOIN logical_sessions l ON l.logical_session_id=m.logical_session_id JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
     WHERE m.provider_binding_id=b.binding_id AND m.logical_session_id IN (${placeholders(ids)})`,ids)){
     const exposure=parse(row.exposure_plan_json,{}),receipt=parse(row.provider_receipt_json);
     tools.set(row.logical_session_id,{status:row.status,appliedVersion:row.applied_version,desiredVersion:row.desired_version,
      lastErrorCode:row.last_error_code,lastErrorSummary:row.last_error_summary,
      exposurePlan:{surface:exposure.surface,refreshMode:exposure.refreshMode},providerReceipt:receipt?{status:receipt.status}:null});
   }
  }
  // This index is scoped to this read transaction, never cached across Workers.
  const budget=new VerificationBudgetDatabaseService({store});
  const cache=new Map();
  const view=new Proxy(store,{get(target,key){
   if(key==='getSession')return id=>bySession.get(id)??target.getSession(id);
   if(key==='getLogicalSession')return id=>byLogical.get(id)??target.getLogicalSession(id);
   if(key==='getLogicalSessionByLegacySessionId')return id=>byLegacy.get(id)??target.getLogicalSessionByLegacySessionId(id);
   if(key==='listSessions')return options=>options?.archived===false?all:target.listSessions(options);
   const method=target[key];
   if(typeof method!=='function')return method;
   if(['getLatestWorktreeIntegrationJob','listWorktreeIntegrationJobsForWorktree'].includes(key))return(...args)=>{const id=JSON.stringify([key,args]);if(!cache.has(id))cache.set(id,method.apply(target,args));return cache.get(id);};
   return method.bind(target);
  }});
  const registry=policyRegistry(input.providers??[]);
  const facts=session=>{
   const logical=byLegacy.get(session.id)??null;
   const queued=session.deliveryStatus==='queued'?store.listQueuedAgentTasksForSession(session.id,1)[0]:null;
   return {logicalSession:logical,mailbox:logical?(mailbox.get(logical.logicalSessionId)??{pendingCount:0,unreadCount:0}):null,
    verificationPause:budget.pausedForSession(logical?.logicalSessionId??session.id)??budget.pausedForSession(session.id)??null,
    executionWait:session.deliveryStatus==='queued'?conversationWorktreeBlocker(view,registry,{sessionId:session.id,logicalSession:logical},queued):null,
    toolMaterialization:logical?tools.get(logical.logicalSessionId)??null:null};
  };
  const projection=createClientControlPlaneDatabase({store:view,environmentName:input.environment,
   decorateSessionForClient:session=>({...session,__clientReadiness:facts(session)})});
  return {all,facts,projection,view};
 }
 return {
  readClientResourceWorks(params) { return new ClientResourceDatabase(store, false).works(new URLSearchParams(params)); },
  readClientResourceList(params, writesAllowed) { return new ClientResourceDatabase(store, writesAllowed).list(new URLSearchParams(params)); },
  readClientResourceDetail(id, version, writesAllowed) { return new ClientResourceDatabase(store, writesAllowed).detail(id, version); },
  readClientInventoryPage(kind,parameters){const budget=new VerificationBudgetDatabaseService({store});return new ClientInventoryDatabase(store,{readVerificationPause:id=>budget.pausedForSession(id)}).list(kind,new URLSearchParams(parameters));},
  readClientMemorySourceSession(id) { return resolveMemorySourceSession(store, id); },
  prepareStartupSessionInventory() {
    store.runDataMigrationOnce("startup-duplicate-session-titles-v1", () => loadStartupSessionInventory(store, id => id));
    const rows = store.selectAll(`SELECT DISTINCT w.worktree_id FROM logical_sessions l
      JOIN git_worktrees w ON w.worktree_id=l.active_workspace_id
      LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
      WHERE l.archived=0 AND l.deleted_at IS NULL AND w.availability='available'
      AND COALESCE(NULLIF(w.canonical_path,''),w.path) IS NOT b.bound_cwd`, []);
    return rows.map(row => store.getGitWorktree(row.worktree_id));
  },
  readTimelineChangeScope(id, includeRevision) {
    const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId(id);
    const session = store.getSession(logical?.legacySessionId ?? id);
    return {requestedSessionId: id, sessionId: session?.id ?? null, logicalSessionId: logical?.logicalSessionId ?? null,
      taskId: session?.taskId ?? null, commonRevision: includeRevision
        ? store.selectOne("SELECT common_revision FROM quick_message_build_v1 WHERE id=1")?.common_revision ?? null : null};
  },
  readClientTimelineRevisions() {
    const resident = activeStoredSessionProjections(store).map(session => session.id);
    return [...store.listSessionTimelineRevisions(resident)].map(([sessionId, timelineRevision]) => ({sessionId, timelineRevision}));
  },
  readClientTimelineEvents(sessionId, {hasAfter, after, beforeSequence, limit}) {
    const events = beforeSequence != null || !hasAfter
      ? store.listSessionEventPage(sessionId, {beforeSequence, limit})
      : store.listSessionEvents(sessionId, after, limit);
    return {events, lastEventSequence: store.lastSessionEventSequence(sessionId)};
  },
  getProviderModelUsage(provider, model) { return store.getProviderModelUsage(provider, model); },
  readClientInventorySnapshot(){const budget=new VerificationBudgetDatabaseService({store});return new ClientInventoryDatabase(store,{readVerificationPause:id=>budget.pausedForSession(id)}).realtimeSnapshot();},
  readClientDatabaseQueryMetrics:options=>store.queryMetrics(options),
  readClientStateRevision:()=>store.stateRevision(),
  readClientStateDiagnostics:()=>({revision:store.stateRevision(),oldestRevision:store.oldestStateChangeRevision(),consistencyIssues:store.stateConsistencyIssues()}),
  readClientControlPlaneSnapshot(input={}){const {projection}=context(input);return {revision:store.stateRevision(),state:projection.controlPlaneSnapshot()};},
  readClientControlPlaneChanges(after,input={}){const {projection}=context(input);return new ClientStateDatabase({store,snapshot:projection.controlPlaneSnapshot,readEntity:projection.readControlPlaneEntity}).changesAfter(after);},
  readClientControlPlaneEntity(type,id,input={}){return context(input).projection.readControlPlaneEntity(type,id);},
  readClientTaskProjection(id,input={}){const task=store.getTask(id);return task?context(input,[]).projection.presentTaskForClient(task):null;},
  readClientReadinessSnapshots(ids,input={}){
   if(!Array.isArray(ids)||ids.length>200)fail('CLIENT_PROJECTION_BATCH_INVALID','Readiness batch exceeds 200 Sessions.');
   const sessions=idsOf(ids).map(id=>store.getSession(id)).filter(Boolean),read=context(input,sessions);
   return sessions.map(session=>({sessionId:session.id,...read.facts(session)}));
  },
  readClientSessionList(options={},input={}){const sessions=visibleStoredSessionProjections(store,store.listSessions({archived:options.archived===true})),read=context(input,sessions);return sessions.map(session=>({...session,__clientReadiness:read.facts(session)}));},
  readClientSessionPage(options={},input={}){
   const page=store.listSessionPage(options),read=context(input,page.items),ids=page.items.map(session=>session.id);
   const times=store.listLatestSessionMessageTimes(ids),cursors=store.listSessionMessageCursors(ids),revisions=store.listSessionTimelineRevisions(ids);
   return {...page,items:page.items.map(session=>read.projection.presentControlPlaneSession(session,{latestMessageTime:times.get(session.id),messageCursor:cursors.get(session.id),timelineRevision:revisions.get(session.id)}))};
  },
  readClientGatewaySessionDescription(id){const session=store.getSession(id);if(!session)return {agentName:null,taskTitle:null,taskStatus:null};const task=session.taskId?store.getTask(session.taskId):store.getTaskBySessionId(id),agentId=session.agentId??task?.main_agent_id??null,agent=agentId?store.getAgent(agentId):null;return {agentName:agent?.name??agentId,taskTitle:task?.title??null,taskStatus:task?.status??null};},
  readClientGatewayWorkspaceCandidates(){return visibleStoredSessionProjections(store,[...store.listSessions({archived:false}),...store.listSessions({archived:true})]).map(session=>({cwd:session.external?.cwd??null,updatedAt:session.updatedAt,createdAt:session.createdAt}));},
  readClientSessionWorkspaceInventory(logicalId){const logical=store.getLogicalSession(logicalId);if(!logical)return null;return {logicalSession:logical,workspaces:logical.repositoryId?store.listGitWorktrees(logical.repositoryId):[],history:store.listProviderThreadBindings(logicalId).map(binding=>{const tree=binding.worktreeId?store.getGitWorktree(binding.worktreeId):null;return {bindingId:binding.bindingId,providerId:binding.providerId,providerThreadId:binding.providerThreadId,state:binding.state,readOnly:binding.state!=='active',boundCwd:binding.boundCwd,worktreeId:binding.worktreeId,repositoryId:tree?.repositoryId??null,branchName:tree?.branchName??null,headOid:tree?.headOid??null,availability:tree?.availability??null,createdAt:binding.createdAt,updatedAt:binding.updatedAt};})};},
  readClientBindingSnapshot(sessionId,logicalId,bindingId){const binding=store.getAgentSessionBinding(bindingId);if(!binding||binding.logicalSessionId!==logicalId)throw Object.assign(new Error('Session Binding not found.'),{code:'SESSION_BINDING_NOT_FOUND',statusCode:404});return {summary:store.getSession(sessionId),storedDetail:{items:store.getItemsForBinding(sessionId,bindingId)}};},
  readClientArtifactRevision:()=>store.selectOne("SELECT revision FROM state_change_log WHERE entity_type='artifact' ORDER BY revision DESC LIMIT 1")?.revision??null,
  readClientStoredSessionDetail:(id,options)=>store.getDetail(id,options),
  touchClientProviderReadiness(identities){if(!Array.isArray(identities)||identities.length>100)fail('CLIENT_PROVIDER_IDENTITIES_INVALID','Invalid Provider aliases.');const accepted=new Set(identities.map(value=>String(value).trim().toLowerCase()));let count=0;for(const session of store.listSessions({archived:false})){if(!accepted.has(String(session.external?.provider??session.provider??'').trim().toLowerCase()))continue;store.touchSessionProjectionDependency(session.id);count++;}return {count};}
 };
}
function policyRegistry(providers){
 if(!Array.isArray(providers)||providers.length>100)fail('CLIENT_PROVIDER_POLICY_INVALID','Invalid Provider policy.');
 const policies=new Map();for(const provider of providers)for(const id of [provider.id,...(provider.aliases??[])])policies.set(String(id).trim().toLowerCase(),provider.readOnlyDiscussion===true);
 return {supports:id=>policies.get(String(id).trim().toLowerCase())===true,get:id=>({descriptor:{metadata:{backgroundExecutionPolicies:policies.get(String(id).trim().toLowerCase())?['no-tools']:[]}}})};
}

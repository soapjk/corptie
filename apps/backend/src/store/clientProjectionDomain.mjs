import { readReplyHeads } from "./sessionReplyPreview.mjs";
import { readTurnTokenReport } from "./turnTokenReport.mjs";
import { readSessionSync, turnOperation } from "./sessionSyncRead.mjs";
import {ClientResourceDatabase} from "./clientResourceDatabase.mjs";
import {isMainThread} from 'node:worker_threads';
import {createClientControlPlaneDatabase} from './clientControlPlaneDatabase.mjs';
import {ClientInventoryDatabase} from './clientInventoryDatabase.mjs';
import {ClientStateDatabase} from './clientStateDatabase.mjs';
import {VerificationBudgetDatabaseService} from './verificationBudgetDatabaseService.mjs';
import {worktreeDispatchBlocker} from "../application/worktreeExecutionBarrier.mjs";
import {isUserConversation} from "../application/conversationMessage.mjs";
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
 // The inventory also projects read receipts and verification pauses. Its
 // public revision alone cannot prove every projected field is unchanged.
 let inventoryCache = null;
 function context(input={},sessions=null){
  const all=sessions??visibleStoredSessionProjections(store,store.listSessions({archived:false,includeCoordinationShadows:true}));
  const bySession=new Map(all.map(session=>[session.id,session])),byLegacy=new Map(),byLogical=new Map(),mailbox=new Map(),tools=new Map();
  const legacyIds=idsOf(all.map(session=>session.id));
  for(const ids of chunks(legacyIds)){
   const routes=store.selectAll(`SELECT l.*,b.binding_id,b.provider_thread_id,b.state AS binding_state,
     json_extract(b.provider_metadata_json,'$.toolDelivery') AS tool_delivery
     FROM logical_sessions l LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
     WHERE l.deleted_at IS NULL AND l.legacy_session_id IN (${placeholders(ids)})`,ids);
   for(const row of routes){const logical={logicalSessionId:row.logical_session_id,legacySessionId:row.legacy_session_id,
    activeThreadId:row.active_thread_id,activeWorkspaceId:row.active_workspace_id,repositoryId:row.repository_id,
    routingVersion:Number(row.routing_version),transitionState:row.transition_state,archived:Boolean(row.archived),deleting:Boolean(row.deletion_status),
    toolDelivery:row.tool_delivery,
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
     LEFT JOIN agent_operations op ON op.operation_id=mm.operation_id WHERE mm.recipient_session_id IN (${placeholders(ids)}) GROUP BY mm.recipient_session_id`,ids))
     mailbox.set(row.recipient_session_id,{pendingCount:Number(row.pending??0),unreadCount:Number(row.unread??0)});
   const nativeIds=ids.filter(id=>byLogical.get(id).activeBinding && byLogical.get(id).toolDelivery!=="restricted_gateway");
   if (!nativeIds.length) continue;
   for(const row of store.selectAll(`SELECT m.logical_session_id,m.provider_binding_id,m.status,m.applied_version,m.desired_version,
     m.last_error_code,m.last_error_summary,m.exposure_plan_json,m.provider_receipt_json FROM session_tool_catalog_materializations m
     JOIN logical_sessions l ON l.logical_session_id=m.logical_session_id JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
     WHERE m.provider_binding_id=b.binding_id AND m.logical_session_id IN (${placeholders(nativeIds)})`,nativeIds)){
     const exposure=parse(row.exposure_plan_json,{}),receipt=parse(row.provider_receipt_json);
     tools.set(row.logical_session_id,{status:row.status,appliedVersion:row.applied_version,desiredVersion:row.desired_version,
      lastErrorCode:row.last_error_code,lastErrorSummary:row.last_error_summary,
      exposurePlan:{surface:exposure.surface,refreshMode:exposure.refreshMode},providerReceipt:receipt?{status:receipt.status}:null});
   }
  }
  // This index is scoped to this read transaction, never cached across Workers.
  const budget=new VerificationBudgetDatabaseService({store});
  const view=new Proxy(store,{get(target,key){
   if(key==='getSession')return id=>bySession.get(id)??target.getSession(id);
   if(key==='getLogicalSession')return id=>byLogical.get(id)??target.getLogicalSession(id);
   if(key==='getLogicalSessionByLegacySessionId')return id=>byLegacy.get(id)??target.getLogicalSessionByLegacySessionId(id);
   if(key==='listSessions')return options=>options?.archived===false?all:target.listSessions(options);
   const method=target[key];
   if(typeof method!=='function')return method;
   return method.bind(target);
  }});
  const facts=session=>{
   const logical=byLegacy.get(session.id)??null;
   const queued=session.deliveryStatus==='queued'?store.listQueuedAgentTasksForSession(session.id,1)[0]:null;
   return {logicalSession:logical,mailbox:logical?(mailbox.get(logical.logicalSessionId)??{pendingCount:0,unreadCount:0}):null,
    verificationPause:budget.pausedForSession(logical?.logicalSessionId??session.id)??budget.pausedForSession(session.id)??null,
    executionWait:queued && !isUserConversation(queued) ? worktreeDispatchBlocker(view,{sessionId:session.id,logicalSession:logical}) : null,
    toolMaterialization:logical?tools.get(logical.logicalSessionId)??null:null};
  };
  const projection=createClientControlPlaneDatabase({store:view,environmentName:input.environment,
   decorateSessionForClient:session=>({...session,__clientReadiness:facts(session)})});
  return {all,facts,projection,view};
 }
 function entityProjection(input) {
  return createClientControlPlaneDatabase({
   store, environmentName:input.environment,
   decorateSessionForClient: session => ({
    ...session, __clientReadiness:context(input,[session]).facts(session)
   })
  });
 }
 return {
  readSessionSyncHeads(sessionIds, projectIds) {
    const sessions = sessionIds.length ? store.selectAll(`SELECT s.id,
      CAST(COALESCE((SELECT MAX(revision) FROM session_sync_changes c WHERE c.session_id=s.id),0) AS TEXT) AS revision
      FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
      WHERE s.deleted_at IS NULL AND s.archived=0 AND l.deleted_at IS NULL AND l.deletion_status IS NULL
        AND s.id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(sessionIds)]) : [];
    const projects = projectIds.length ? store.selectAll(`SELECT value AS id, CAST(COALESCE(
      (SELECT MAX(revision) FROM session_sync_summary_changes c WHERE c.project_id=p.value),0) AS TEXT) AS revision
      FROM json_each(?) p`, [JSON.stringify(projectIds)]) : [];
    return {sessions, projects};
  },
  readSessionSyncSummaries(projectId, after) {
    const revision = store.selectOne(`SELECT CAST(COALESCE(MAX(revision),0) AS TEXT) AS revision
      FROM session_sync_summary_changes WHERE project_id=?`, [projectId]).revision;
    if (revision === after) return {revision};
    const log = after != null && BigInt(after) < BigInt(revision) && BigInt(revision)-BigInt(after) <= 128n
      ? store.selectAll(`SELECT session_id,CAST(revision AS TEXT) AS cursor FROM session_sync_summary_changes
          WHERE project_id=? AND revision>CAST(? AS INTEGER) ORDER BY revision`, [projectId, after]) : [];
    if (log.some(row => !row.session_id)) log.length = 0;
    const changedIds = [...new Set(log.map(row => row.session_id))];
    const rows = store.selectAll(`SELECT s.id AS sessionId, s.title, s.project_id AS projectId,
      COALESCE(t.execution_status, s.status) AS executionStatus,
      CASE WHEN t.execution_status IN ('running','blocked') THEN t.turn_id END AS activeTurnId,
      CAST(COALESCE(
      (SELECT MAX(revision) FROM session_sync_changes c WHERE c.session_id=s.id), 0) AS TEXT) AS revision
      FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
      LEFT JOIN session_turns t ON t.rowid=(
        SELECT turn.rowid FROM session_turns turn WHERE turn.session_id=s.id ORDER BY turn.updated_at DESC LIMIT 1
      ) WHERE s.project_id=? AND s.deleted_at IS NULL AND s.archived=0 AND l.deleted_at IS NULL AND l.deletion_status IS NULL
        ${changedIds.length ? `AND s.id IN (${placeholders(changedIds)})` : ""} ORDER BY s.id`, [projectId, ...changedIds]);
    const ids = rows.map(row => row.sessionId);
    const byId = new Map(rows.map(row => [row.sessionId, row]));
    for (const group of chunks(ids)) {
      const cursors = store.listSessionMessageCursors(group);
      for (const id of group) {
        const row = byId.get(id);
        const cursor = cursors.get(id);
        Object.assign(row, {lastAgentMessageSequence: cursor?.lastAgentMessageSequence ?? 0, lastReadMessageSequence: cursor?.lastReadMessageSequence ?? 0});
      }
    }
    if (log.length) return {revision, baseRevision: after, changes: log.map(entry => {
      const id = entry.session_id, summary = byId.get(id);
      return {revision: entry.cursor, ops: [summary ? {op: "summary.upsert", sessionId: id, summary} : {op: "summary.delete", sessionId: id}]};
    })};
    return {revision, snapshot: {summaries: rows}};
  },
  readSessionSyncTerminal(sessionId, turnId) {
    const turn = store.selectOne(`SELECT * FROM session_turns WHERE session_id=? AND turn_id=?
      AND execution_status IN ('completed','failed','cancelled') ORDER BY updated_at DESC LIMIT 1`, [sessionId, turnId]);
    return turn ? turnOperation(turn) : null;
  },
  readTurnTokenReport: days => readTurnTokenReport(store, days),
  readSessionSync: (sessionId, after, resolveAlias) => {
    if (!resolveAlias) return readSessionSync(store, sessionId, after);
    const canonicalId = store.selectOne("SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=? AND deleted_at IS NULL", [sessionId])?.legacy_session_id ?? sessionId;
    return { ...readSessionSync(store, canonicalId, after), canonicalId };
  },
  readClientResourceProjects(params) { return new ClientResourceDatabase(store, false).projects(new URLSearchParams(params)); },
  readClientResourceList(params, writesAllowed) { return new ClientResourceDatabase(store, writesAllowed).list(new URLSearchParams(params)); },
  readClientResourceDetail(id, version, writesAllowed, referenceId, beforeVersion) { return new ClientResourceDatabase(store, writesAllowed).detail(id, version, referenceId, beforeVersion); },
  readClientInventoryPage(kind,parameters){const budget=new VerificationBudgetDatabaseService({store});return new ClientInventoryDatabase(store,{readVerificationPause:id=>budget.pausedForSession(id)}).list(kind,new URLSearchParams(parameters));},
  readClientMemorySourceSession(id) { return resolveMemorySourceSession(store, id); },
  prepareStartupSessionInventory() {
    const rows = store.selectAll(`SELECT DISTINCT w.worktree_id FROM logical_sessions l
      JOIN git_worktrees w ON w.worktree_id=l.active_workspace_id
      LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
      WHERE l.archived=0 AND l.deleted_at IS NULL AND l.deletion_status IS NULL AND w.availability='available'
      AND COALESCE(NULLIF(w.canonical_path,''),w.path) IS NOT b.bound_cwd`, []);
    return rows.map(row => store.getGitWorktree(row.worktree_id));
  },
  readTimelineChangeScope(id, includeRevision) {
    const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId(id);
    const session = store.getSession(logical?.legacySessionId ?? id);
    return {requestedSessionId: id, sessionId: session?.id ?? null, logicalSessionId: logical?.logicalSessionId ?? null,
      workerSessionId: session?.workerSessionId ?? null, commonRevision: includeRevision
        ? store.selectOne("SELECT common_revision FROM quick_message_build_v1 WHERE id=1")?.common_revision ?? null : null};
  },
  readClientTimelineRevisions() {
    const resident = activeStoredSessionProjections(store).map(session => session.id);
    return [...store.listSessionTimelineRevisions(resident)].map(([sessionId, timelineRevision]) => ({sessionId, timelineRevision}));
  },
  readClientTimelineEvents(sessionId, {hasAfter, after, beforeSequence, limit}) {
    if (store.getSession(sessionId)?.deleting) fail("SESSION_NOT_AVAILABLE", "Session unavailable");
    const events = beforeSequence != null || !hasAfter
      ? store.listSessionEventPage(sessionId, {beforeSequence, limit})
      : store.listSessionEvents(sessionId, after, limit);
    return {events, lastEventSequence: store.lastSessionEventSequence(sessionId)};
  },
  getProviderModelUsage(provider, model) { return store.getProviderModelUsage(provider, model); },
  readClientInventoryChanges(after) {
    const budget = new VerificationBudgetDatabaseService({store});
    return new ClientInventoryDatabase(store, {readVerificationPause: id => budget.pausedForSession(id)}).changes(after);
  },
  readClientInventorySnapshot() {
    // Compare counters only within this worker's connection. data_version
    // observes external commits, total_changes observes this connection's writes.
    const {data_version} = store.selectOne("PRAGMA data_version");
    const {changes} = store.selectOne("SELECT total_changes() AS changes");
    if (inventoryCache?.data_version === data_version && inventoryCache.changes === changes) {
      for (const table of inventoryCache.tables ?? []) store.db.readTables?.add(table);
      return inventoryCache.snapshot;
    }
    const budget = new VerificationBudgetDatabaseService({store});
    const snapshot = new ClientInventoryDatabase(store, {
      readVerificationPause: id => budget.pausedForSession(id)
    }).realtimeSnapshot();
    inventoryCache = {data_version, changes, snapshot, tables:store.db.dependencies("read")};
    return snapshot;
  },
  readClientDatabaseQueryMetrics:options=>store.queryMetrics(options),
  readClientStateRevision:()=>store.stateRevision(),
  readClientStateDiagnostics:()=>({revision:store.stateRevision(),oldestRevision:store.oldestStateChangeRevision(),consistencyIssues:store.stateConsistencyIssues()}),
  readClientControlPlaneSnapshot(input={}){const {projection}=context(input);return {revision:store.stateRevision(),state:projection.controlPlaneSnapshot()};},
  readClientControlPlaneChanges(after,input={}){const projection=entityProjection(input);return new ClientStateDatabase({store,snapshot:()=>context(input).projection.controlPlaneSnapshot(),readEntity:projection.readControlPlaneEntity}).changesAfter(after);},
  readClientControlPlaneEntity(type,id,input={}){return entityProjection(input).readControlPlaneEntity(type,id);},
  readClientWorkerSessionProjection(id,input={}){const task=store.getWorkerSession(id);return task && task.deletion_status!=="deleting"?context(input,[]).projection.presentWorkerSessionForClient(task):null;},
  readClientReadinessSnapshots(ids,input={}){
   if(!Array.isArray(ids)||ids.length>200)fail('CLIENT_PROJECTION_BATCH_INVALID','Readiness batch exceeds 200 Sessions.');
   const sessions=idsOf(ids).map(id=>store.getSession(id)).filter(Boolean),read=context(input,sessions);
   return sessions.map(session=>({sessionId:session.id,...read.facts(session)}));
  },
  readClientSessionList(options={},input={}){const sessions=visibleStoredSessionProjections(store,store.listSessions({archived:options.archived===true,includeCoordinationShadows:true})),read=context(input,sessions);return sessions.map(session=>({...session,__clientReadiness:read.facts(session)}));},
  readClientSessionPage(options={},input={}){
   const page=store.listSessionPage({...options,includeCoordinationShadows:true}),read=context(input,page.items),ids=page.items.map(session=>session.id);
   const replies=readReplyHeads(store,ids);
   const times=store.listLatestSessionMessageTimes(ids),cursors=store.listSessionMessageCursors(ids),revisions=store.listSessionTimelineRevisions(ids);
   const schedules=store.sessionScheduleIndicators({environment:input.environment,sessionIds:ids});
   return {...page,items:page.items.map(session=>read.projection.presentControlPlaneSession(session,{schedules,replyHead:replies.get(session.id),latestMessageTime:times.get(session.id),messageCursor:cursors.get(session.id),timelineRevision:revisions.get(session.id)}))};
  },
  readClientGatewaySessionDescription(id){const session=store.getSession(id);if(!session)return {agentName:null,taskTitle:null};const task=session.workerSessionId?store.getWorkerSession(session.workerSessionId):store.getWorkerSessionBySessionId(id),agentId=session.agentId??task?.role_id??null,agent=agentId?store.getAgent(agentId):null;return {agentName:agent?.name??agentId,taskTitle:task?.title??null};},
  readClientGatewayWorkspaceCandidates(){return visibleStoredSessionProjections(store,[...store.listSessions({archived:false}),...store.listSessions({archived:true})]).map(session=>({cwd:session.external?.cwd??null,updatedAt:session.updatedAt,createdAt:session.createdAt}));},
  readClientSessionWorkspaceInventory(logicalId) {
    const logical = store.getLogicalSession(logicalId);
    if (!logical || logical.deleting) return null;
    return { logicalSession: logical, bindings: store.listProviderThreadBindings(logicalId) };
  },
  readClientBindingSnapshot(sessionId,logicalId,bindingId,history=null){
    const binding=store.getAgentSessionBinding(bindingId), summary=store.getSession(sessionId);
    if(!binding || binding.logicalSessionId!==logicalId || !summary || summary.deleting)
      throw Object.assign(new Error('Session Binding not found.'),{code:'SESSION_BINDING_NOT_FOUND',statusCode:404});
    if (history) {
      const logical=store.getLogicalSession(logicalId);
      if (!logical || logical.deleting || logical.legacySessionId!==sessionId || summary.archived ||
          binding.state==="active" || logical.activeBinding?.bindingId===bindingId)
        throw Object.assign(new Error("SESSION_BINDING_NOT_FOUND"),{code:"SESSION_BINDING_NOT_FOUND",statusCode:404});
      const items=store.getItemsForBinding(sessionId,bindingId,41,{before:history.before,providerId:binding.providerId});
      return {bindingId,items};
    }
    return {summary,storedDetail:{items:store.getItemsForBinding(sessionId,bindingId)}};
  },
  readClientArtifactRevision:()=>store.selectOne("SELECT revision FROM state_change_log WHERE entity_type='artifact' ORDER BY revision DESC LIMIT 1")?.revision??null,
  readClientStoredSessionDetail:(id,options)=>store.getDetail(id,options),
  touchClientProviderReadiness(identities) {
    if (!Array.isArray(identities) || !identities.length || identities.length > 100) {
      fail('CLIENT_PROVIDER_IDENTITIES_INVALID', 'Invalid Provider aliases.');
    }
    const names = [...new Set(identities.map(id => String(id).trim().toLowerCase()))];
    store.db.run("UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1");
    store.db.run(`INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT revision,'providerReadiness',?,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM state_sync_clock WHERE singleton=1`, [JSON.stringify(names)]);
    store.db.run("DELETE FROM state_change_log WHERE revision < (SELECT revision-10000 FROM state_sync_clock WHERE singleton=1)");
  }
 };
}

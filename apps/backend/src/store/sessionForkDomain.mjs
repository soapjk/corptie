import { refreshMessageContribution } from "./quickMessageIndex.mjs";
import {isMainThread} from 'node:worker_threads';
import {deriveSessionTurnsFromItems} from '../domain/sessionTurnDerivation.mjs';
const fail=(code,message)=>{throw Object.assign(new Error(message??code),{code,statusCode:409});};
const terminal=new Set(['completed','complete','interrupted','cancelled','canceled','failed']);
function sourceSnapshot(store,reference,itemId){
 if(isMainThread)throw new Error('Fork data requires database Worker.');
 const session=store.getSession(reference.sessionId),route=store.getLogicalSessionByLegacySessionId(reference.sessionId);
 if(!session||route?.activeBinding?.bindingId!==reference.bindingId||route.routingVersion!==reference.routingVersion||route.archived||route.transitionState)fail('FORK_SOURCE_CHANGED');
 const item=store.selectOne('SELECT rowid AS ordinal,* FROM session_items WHERE session_id=? AND id=?',[session.id,itemId]);
 if(!item||item.type!=='agentMessage'||!terminal.has(item.turn_status))fail('FORK_POINT_UNAVAILABLE');
 if(!item.binding_id||item.binding_id!==reference.bindingId)fail('FORK_POINT_BINDING_CHANGED');
 const end=store.selectOne('SELECT MIN(rowid) AS start_ordinal,MAX(rowid) AS ordinal FROM session_items WHERE session_id=? AND turn_id=? AND binding_id=?',[session.id,item.turn_id,reference.bindingId]);
 const last=store.selectOne("SELECT id FROM session_items WHERE session_id=? AND turn_id=? AND binding_id=? AND type='agentMessage' ORDER BY rowid DESC LIMIT 1",[session.id,item.turn_id,reference.bindingId]);
 if(last?.id!==item.id)fail('FORK_POINT_NOT_TURN_END');
 return {session,item,end};
}
// Copies arrive as items only, so the copied `inProgress` snapshots would stay
// the sole claim about Turn state forever. The fork point is a settled Turn, so
// every copied Turn provably ended — that is what lets the derivation name an
// outcome for Turns whose items record none.
function materializeForkTurns(store,targetId){
 const route=store.getLogicalSessionByLegacySessionId(targetId),bindingId=route?.activeBinding?.bindingId;
 if(!bindingId)return;
 const routingVersion=Number(route?.routingVersion)||0;
 const rows=store.selectAll('SELECT id,turn_id,turn_status,type,presentation_role,created_at FROM session_items WHERE session_id=? AND binding_id=? ORDER BY rowid',[targetId,bindingId]);
 for(const turn of deriveSessionTurnsFromItems(rows.map(row=>({id:row.id,turnId:row.turn_id,turnStatus:row.turn_status,type:row.type,presentationRole:row.presentation_role,createdAt:row.created_at})),{fallbackStatus:'completed'})){
  store.upsertSessionTurn({sessionId:targetId,bindingId,routingVersion,...turn,updatedAt:turn.endedAt??new Date().toISOString()});
 }
}
export const sessionForkDomainHandlers=Object.freeze({
 readSessionForkSource:sourceSnapshot,
 readSessionForkTurnNumber:(store,sessionId,bindingId,ordinal)=>Number(store.selectOne("SELECT COUNT(DISTINCT turn_id) AS count FROM session_items WHERE session_id=? AND binding_id=? AND rowid<=? AND type IN ('userMessage','agentMessage')",[sessionId,bindingId,ordinal])?.count??0),
 readSessionForkOperation:(store,id)=>store.selectOne('SELECT * FROM session_fork_operations WHERE request_id=?',[id]),
 readSessionForkForTask:(store,id)=>store.selectOne('SELECT * FROM session_fork_operations WHERE target_task_id=?',[id]),
 assertSessionForkDispatchReady(store,id){const row=store.selectOne('SELECT state FROM session_fork_operations WHERE target_session_id=?',[id]);if(row&&row.state!=='ready')fail('FORK_NOT_READY');return true;},
 claimSessionFork(store,{input,fingerprint,reference,taskId}){
  const old=sessionForkDomainHandlers.readSessionForkOperation(store,input.requestId);
  if(old){if(old.fingerprint!==fingerprint)fail('FORK_IDEMPOTENCY_CONFLICT');return {claimed:false,operation:old};}
  const {session}=sourceSnapshot(store,reference,input.itemId);
  store.db.run(`INSERT INTO session_fork_operations (request_id,fingerprint,source_session_id,source_binding_id,source_item_id,target_task_id,state,input_json,created_at) VALUES (?,?,?,?,?,?,'creating',?,?)`,[input.requestId,fingerprint,session.id,reference.bindingId,input.itemId,taskId,JSON.stringify(input),new Date().toISOString()]);
  return {claimed:true,operation:sessionForkDomainHandlers.readSessionForkOperation(store,input.requestId)};
 },
 recordSessionForkTarget(store,id,sessionId){
  const operation=sessionForkDomainHandlers.readSessionForkOperation(store,id),session=store.getSession(sessionId);
  if(!operation||operation.state!=='creating'||!session||operation.target_task_id&&operation.target_task_id!==session.taskId)fail('FORK_TARGET_CHANGED');
  if(operation.target_session_id&&operation.target_session_id!==sessionId)fail('FORK_TARGET_CHANGED');
  store.db.run("UPDATE session_fork_operations SET target_session_id=? WHERE request_id=? AND state='creating'",[sessionId,id]);return session;
 },
 beginSessionForkFinalization(store,id,sessionId){sessionForkDomainHandlers.recordSessionForkTarget(store,id,sessionId);store.db.run("UPDATE session_fork_operations SET state='finalizing' WHERE request_id=? AND state='creating'",[id]);return sessionForkDomainHandlers.readSessionForkOperation(store,id);},
 recordSessionForkFailure(store,id,error){const operation=sessionForkDomainHandlers.readSessionForkOperation(store,id);if(!operation||operation.state==='ready')return operation;
  store.db.run('UPDATE session_fork_operations SET state=?,error_code=?,error_message=? WHERE request_id=?',[operation.target_session_id?'finalizing':'failed',error.code,error.message,id]);
  const task=operation.target_task_id&&store.getTask(operation.target_task_id);if(task&&!task.current_session_id)store.setTaskCreationState(task.id,'failed',error.code);
  return sessionForkDomainHandlers.readSessionForkOperation(store,id);
 },
 readSessionForkTimelinePage(store,source,after=0){sourceSnapshot(store,source.reference,source.item.id);return store.selectAll(`SELECT rowid AS ordinal,* FROM session_items WHERE session_id=? AND binding_id=? AND rowid>? AND rowid<=? AND turn_id IN (SELECT turn_id FROM session_items WHERE session_id=? AND binding_id=? GROUP BY turn_id HAVING MIN(rowid)<=?) ORDER BY rowid LIMIT 128`,[source.session.id,source.reference.bindingId,after,source.endOrdinal,source.session.id,source.reference.bindingId,source.startOrdinal]);},
 appendSessionForkTimeline(store,source,targetId,bindingId,copies){
  sourceSnapshot(store,source.reference,source.item.id);
  const target=store.getLogicalSessionByLegacySessionId(targetId);if(target?.activeBinding?.bindingId!==bindingId)fail('FORK_BINDING_MISSING');
  const op=store.selectOne('SELECT * FROM session_fork_operations WHERE target_session_id=?',[targetId]);
  if(!op||op.source_session_id!==source.session.id||op.source_item_id!==source.item.id||op.source_binding_id!==source.reference.bindingId)fail('FORK_TARGET_CHANGED');
  if(op.state==='ready')return {appended:0};
  if(op.state!=='finalizing')fail('FORK_TARGET_CHANGED');
  if(!Array.isArray(copies)||copies.length>128)fail('FORK_PAGE_TOO_LARGE');
  for(const{row,raw}of copies){store.db.run(`INSERT OR IGNORE INTO session_items (session_id,logical_session_id,id,turn_id,turn_status,type,title,text,raw_metadata_json,binding_id,presentation_role,presentation_text,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[targetId,target.logicalSessionId,`fork:${targetId}:${row.id}`,row.turn_id,row.turn_status,row.type,row.title,row.text,JSON.stringify(raw),bindingId,row.presentation_role,row.presentation_text,row.type==='userMessage'?'consumed':'completed',row.created_at]);
    if (row.type === 'userMessage') refreshMessageContribution(store.db,targetId,`fork:${targetId}:${row.id}`);
  }
  store.notifyTimelineDirty(targetId);return {appended:copies.length};
 },
 commitSessionFork(store,id,source,targetId,taskId){
  const op=sessionForkDomainHandlers.readSessionForkOperation(store,id);if(op?.state==='ready')return JSON.parse(op.result_json);
  if(!op||op.state!=='finalizing'||op.target_session_id!==targetId)fail('FORK_TARGET_CHANGED');
  sourceSnapshot(store,source.reference,source.item.id);
  const session=store.getSession(targetId);if(!session)fail('FORK_TARGET_MISSING');
  materializeForkTurns(store,targetId);
  if(!store.selectOne('SELECT event_id FROM session_events WHERE event_id=?',[`fork:${targetId}`]))store.appendSessionEvent({eventId:`fork:${targetId}`,sessionId:targetId,type:'session/forked',producer:'system',surface:false,payload:{sourceSessionId:source.session.id,sourceItemId:source.item.id,sourceTurnId:source.item.turn_id}});
  const result={schemaVersion:1,session,taskId,sourceSessionId:source.session.id,sourceItemId:source.item.id};
  store.db.run("UPDATE session_fork_operations SET state='ready',result_json=? WHERE request_id=? AND state='finalizing'",[JSON.stringify(result),id]);store.notifyTimelineDirty(targetId);return result;
 }
});

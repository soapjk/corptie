import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { isDescendant } from "../domain/sessionAuthorization.mjs";
import { unstartedChildFailure } from "./unstartedChildCreation.mjs";
import { childCreationSource } from "./childCreationSource.mjs";
import { isMainThread } from "node:worker_threads";
import { manualChildHold } from "../application/manualChildStop.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { COORDINATION_READ_QUERY_SCHEMA, COORDINATION_READ_TOOLS } from "../domain/coordinationReadContract.mjs";
const tools=COORDINATION_READ_TOOLS;
const fail=code=>{throw Object.assign(new Error(code),{code,statusCode:403});};
function position(value){
  if(!value)return null;
  let p;try{p=JSON.parse(value);}catch{fail("COORDINATION_READ_CURSOR_INVALID");}
  if(!p || typeof p.id!=="string" || p.id.length>512 || typeof p.createdAt!=="string" || p.createdAt.length>64)fail("COORDINATION_READ_CURSOR_INVALID");
  return {id:p.id,createdAt:p.createdAt};
}
const page=(items,limit)=>({items:items.slice(0,limit),truncated:items.length>limit,
  nextCursor:items.length>limit ? JSON.stringify({id:items[limit-1].id,createdAt:items[limit-1].createdAt}):null});
const bounded=(value,n=2000)=>String(value??"").slice(0,n);

// Application-owned read port of the authenticated parent Session. It has no
// shell, Provider calls, lifecycle mutations, read acknowledgements or polling.
export class CoordinationReadDatabaseService {
  constructor({store,mailbox,contextRead=null,artifacts=null,checklists=null,verificationBudget=null}){if(isMainThread)throw new Error("Coordination reads require the central database Worker.");Object.assign(this,{store,mailbox,contextRead,artifacts,checklists,verificationBudget});}
  execute(reference,rootWorkerSessionId,input,{rootPlanId}={}){
    const {source,route,root}=this.scope(reference,rootWorkerSessionId);
    if(!tools.includes(input.tool))fail("COORDINATION_READ_TOOL_UNSUPPORTED");
    if(['read_checklist','read_continuations','read_decisions'].includes(input.tool)){
      const task=this.task(root,input.workerSessionId);
      // Undefined keeps general browsing. Null explicitly means this shadow
      // inspection owns no parent plan. A read must never select the latest one.
      const scoped = rootPlanId !== undefined;
      if(input.tool==='read_decisions'){
        const owner=root.id;
        const rows=this.store.selectAll(`SELECT body_json FROM coordination_decisions WHERE main_session_id=? AND status='pending'
          ${scoped ? "AND plan_id IS ?" : ""} ORDER BY created_at LIMIT ?`,[owner,...(scoped?[rootPlanId]:[]),input.limit??6]);
        return {tool:input.tool,referenceOnly:true,items:rows.map(row=>({...JSON.parse(row.body_json),alreadyPresented:true,waitResource:{kind:'decision',id:JSON.parse(row.body_json).id}}))};
      }
      const parentRead = scoped && task.id === root.id;
      if (parentRead && (!rootPlanId || input.targetId && input.targetId !== rootPlanId))
        return {tool:input.tool,referenceOnly:true,plan:null,runtime:null,waits:[],reason:"No matching parent checklist for this inspection."};
      const planId = parentRead ? rootPlanId : input.targetId;
      const plan = this.checklists?.read(task.id,planId?{planId}:{});
      return {tool:input.tool,referenceOnly:true,plan:plan?this.checklists.display(plan):null,
        runtime:plan?this.checklists.repository.runtime(plan.planId):null,waits:plan?this.checklists.repository.waits(plan.planId):[]};
    }
    if(input.tool==='read_resource'||input.tool==='search_resources') {
      return {coordinationReadPort:input.tool==='read_resource'&&input.targetType==='artifact'&&input.section==='body'?'artifact':'context',
        source:{sessionId:source.id,logicalSessionId:route.logicalSessionId,providerBindingId:reference.bindingId},
        root:{id:root.id,projectId:root.project_id,revision:root.revision,ownershipRevision:root.ownership_revision},
        authority:{bindingId:route.activeBinding.bindingId,routingVersion:route.routingVersion,rootRevision:root.revision,rootOwnershipRevision:root.ownership_revision}};
    }
    const task=this.task(root,input.workerSessionId,["read_task","list_children","list_sessions","read_execution"].includes(input.tool));
    const limit=Math.max(1,Math.min(12,input.limit??6));
    const before=input.tool === "read_mailbox" ? null : position(input.cursor);
    let result;
    if(input.tool==="list_children"){
      const query=bounded(input.query,200).replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_");
      result=page(this.store.selectAll(`SELECT ${childCreationSource} AS createdBySessionId,t.logical_session_id AS id,title,lifecycle_state AS state,execution_status AS executionStatus,
        creation_state AS creationState,legacy_session_id AS sessionId,archived,created_at AS createdAt
        FROM logical_sessions t WHERE t.parent_logical_session_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL AND project_id=? AND COALESCE(deletion_status,'')<>'deleted'
        AND NOT (${unstartedChildFailure})
        ${query?"AND title LIKE ? ESCAPE '\\'":""}
        ${before?"AND (created_at < ? OR (created_at=? AND t.logical_session_id<?))":""}
        ORDER BY created_at DESC,t.logical_session_id DESC LIMIT ?`,[task.id,task.project_id,...(query?[`%${query}%`]:[]),
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else if(input.tool==="read_task"){
      result={task:{createdBySessionId:this.store.selectOne(`SELECT ${childCreationSource} AS source FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[task.id])?.source ?? null,id:task.id,parentWorkerSessionId:task.parent_logical_session_id??null,title:task.title,

        state:task.lifecycle_state,executionStatus:task.execution_status,creationState:task.creation_state,delivery:this.delivery(task),
        archived:Boolean(task.archived),deletionStatus:task.deletion_status,sessionId:task.legacy_session_id},
        truncated:false};
    }else if(input.tool==="read_execution"){
      const session=this.session(task,input.sessionId,input.workerSessionId);
      result=this.executionSnapshot(session.workerSessionId===task.id ? task : this.store.getWorkerSession(session.workerSessionId),session);
    }else if(input.tool==="list_sessions"){
      result=page(this.store.selectAll(`SELECT s.id,t.title,s.status,t.archived,s.created_at AS createdAt
        FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id
        WHERE t.logical_session_id=? AND t.project_id=? AND ${ordinaryWorker()}
          AND t.deleted_at IS NULL AND s.deleted_at IS NULL
        ${before?"AND (s.created_at < ? OR (s.created_at=? AND s.id<?))":""}
        ORDER BY s.created_at DESC,s.id DESC LIMIT ?`,[task.id,task.project_id,
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else if(input.tool==="read_dispatches"){
      result=page(this.store.selectAll(`SELECT source_session_id AS sourceSessionId,dispatch_id AS id,target_worker_session_id AS targetWorkerSessionId,status,error_code AS errorCode,
        progress_batch_id AS batchId,json_extract(request_json,'$.action') AS action,json_extract(request_json,'$.creation.title') AS title,
        substr(error_message,1,500) AS errorMessage,created_at AS createdAt,updated_at AS updatedAt
        FROM session_coordination_dispatches WHERE ${task.id===root.id?"parent_worker_session_id=?":"target_worker_session_id=?"}
        ${before?"AND (created_at < ? OR (created_at=? AND dispatch_id<?))":""}
        ORDER BY created_at DESC,dispatch_id DESC LIMIT ?`,[task.id,
        ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]),limit);
    }else{
      const session=this.session(task,input.sessionId,input.workerSessionId);
      if(input.tool==="read_messages"){
        if(input.query?.trim()){
          const query=input.query.trim(),like=`%${query.replaceAll("\\","\\\\").replaceAll("%","\\%").replaceAll("_","\\_")}%`;
          // Return a snippet at the actual match, including hits beyond a long
          // message's initial excerpt. Selection is bounded in SQL.
          const items=this.store.selectAll(`SELECT id,turn_id AS turnId,type,created_at AS createdAt,
            max(0,instr(lower(text),lower(?))-301) AS offset,length(text) AS totalCharacters,
            substr(text,max(1,instr(lower(text),lower(?))-300),800) AS text
            FROM session_items WHERE session_id=? AND type IN ('userMessage','agentMessage')
            AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') AND text LIKE ? ESCAPE '\\'
            ${before?"AND (created_at < ? OR (created_at=? AND id<?))":""}
            ORDER BY created_at DESC,id DESC LIMIT ?`,[query,query,session.id,like,
            ...(before?[before.createdAt,before.createdAt,before.id]:[]),limit+1]);
          result=page(items.map(item=>({...item,textTruncated:item.offset>0 || item.totalCharacters>Array.from(item.text).length})),limit);
        }else{
          const resultPage=this.store.readContextConversationPage(session.id,{before,limit});
          result={items:resultPage.items.map(item=>({...item,text:bounded(item.text,800),offset:0,
            textTruncated:item.textTruncated || item.text.length>800})),
            nextCursor:resultPage.nextCursor?JSON.stringify(resultPage.nextCursor):null,truncated:resultPage.hasMore};
        }
        result.sessionId=session.id;
      }else if(input.tool==="read_message"){
        if(!input.messageId)fail("COORDINATION_READ_MESSAGE_REQUIRED");
        // Leave room for IDs and metadata even when every codepoint is four UTF-8 bytes.
        const item=this.store.readContextMessageChunk(session.id,input.messageId,input.offset??0,1600);
        if(!item)fail("COORDINATION_READ_MESSAGE_NOT_FOUND");
        const nextOffset=(input.offset??0)+Array.from(item.text).length;
        result={sessionId:session.id,item,offset:input.offset??0,nextOffset:nextOffset<item.totalCharacters?nextOffset:null,
          truncated:nextOffset<item.totalCharacters};
      }else{
        if(!this.mailbox)fail("COORDINATION_MAILBOX_READ_UNAVAILABLE");
        // Mailbox cursors use sequence numbers instead of conversation positions.
        if(input.messageId){
          const value=this.mailbox.get(session.id,input.messageId),body=Array.from(value.body??value.preview??""),offset=input.offset??0;
          result={...value,body:body.slice(offset,offset+1600).join(""),offset,nextOffset:offset+1600<body.length?offset+1600:null,
            truncated:offset>0 || offset+1600<body.length};
        }else result=this.mailbox.rows(session.id,{filter:"all",limit,beforeCursor:input.cursor??undefined});
      }
    }
    const output={tool:input.tool,observedAt:new Date().toISOString(),referenceOnly:true,...result};
    return output;
  }
  validateExternalRead(reference,rootWorkerSessionId,expected) {
    const {route,root}=this.scope(reference,rootWorkerSessionId);
    if(route.activeBinding.bindingId!==expected.bindingId||route.routingVersion!==expected.routingVersion||root.revision!==expected.rootRevision||root.ownership_revision!==expected.rootOwnershipRevision)fail('COORDINATION_READ_SCOPE_CHANGED');
    return true;
  }
  scope(reference,rootWorkerSessionId) {
    const source=this.store.getSession(reference.sessionId),route=this.store.getLogicalSessionByLegacySessionId(reference.sessionId);
    const root=source?.workerSessionId && this.store.getWorkerSession(source.workerSessionId);
    if(!root || root.id!==rootWorkerSessionId || source.sessionKind!=="worker" || source.projectId!==root.project_id
      || (reference.logicalSessionId != null && reference.logicalSessionId !== route?.logicalSessionId)
      || root.archived || root.deletion_status || source.archived || source.deletedAt || route?.archived
      || route?.activeBinding?.state!=="active" || route.activeBinding.bindingId!==reference.bindingId)fail("COORDINATION_READ_SCOPE_INVALID");
    if (root.id !== route.logicalSessionId
      ? coordinationDelegation(this.store, route.logicalSessionId)?.workerSessionId !== root.id
      : root.legacy_session_id !== source.id) fail("COORDINATION_READ_SCOPE_INVALID");
    return {source,route,root};
  }
  executionSnapshot(task,session) {
    const latest=this.store.selectOne("SELECT operation_id FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",[session.id]);
    const operation=this.store.getRunningAgentTaskForSession(session.id) ?? (latest && this.store.getAgentTask(latest.operation_id));
    const dispatch=operation && this.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE operation_id=?",[operation.operationId]);
    const adopted=operation && this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE operation_id=? AND disposition='adopted' AND adopted_turn_id IS NOT NULL",[operation.operationId]);
    const logical=this.store.getLogicalSessionByLegacySessionId(session.id);
    const turnId=adopted?.adopted_turn_id ?? operation?.targetTurnId ?? session.external?.activeTurnId ?? null;
    const bindingId=adopted?.adopted_binding_id ?? logical?.activeBinding?.bindingId;
    const turn=turnId && this.store.getSessionTurn(session.id,bindingId,turnId);
    const status=turn?.executionStatus ?? turn?.execution_status ?? (adopted ? "blocked" : operation?.status) ?? session.status;
    const final=turnId && this.store.selectOne(`SELECT id,substr(text,1,1200) AS text FROM session_items WHERE session_id=? AND turn_id=?
      AND type='agentMessage' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') ORDER BY created_at DESC,id DESC LIMIT 1`,[session.id,turnId]);
    const activity=turnId && this.store.selectOne(`SELECT id,type,title,substr(text,1,800) AS text,status,created_at FROM session_items
      WHERE session_id=? AND turn_id=? AND type IN ('commandExecution','toolExecution','mcpToolCall','customToolCall','webSearch')
      ORDER BY created_at DESC,id DESC LIMIT 1`,[session.id,turnId]);
    const acceptedAt=dispatch?.created_at ?? operation?.createdAt ?? null;
    const startedAt=turn?.startedAt ?? turn?.started_at ?? (adopted ? null : operation?.startedAt) ?? null;
    const endedAt=turn?.endedAt ?? turn?.ended_at ?? (adopted ? null : operation?.completedAt) ?? null;
    const observedAt=new Date().toISOString();
    const duration=(start,end)=>{const a=Date.parse(start),b=Date.parse(end);return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?b-a:null;};
    const dispatchBlock=adopted && !turn ? {kind:"blocked",code:"DISPATCH_RECEIPT_NOT_FOUND",message:"接手该消息的执行缺少有效回执，保留原消息。"}
      : operation?.source?.dispatchBlock ?? null;
    return {workerSessionId:task.id,sessionId:session.id,operationId:operation?.operationId??null,dispatchId:dispatch?.dispatch_id??null,
      turnId,status,targetOutcome:"not_assessed",acceptanceState:task.lifecycle_state,
      phase:['completed','failed','cancelled'].includes(status) ? status : dispatchBlock?.kind==='paused' ? 'paused' : dispatchBlock ? "waiting_dispatch" : ["queued","accepted"].includes(status) ? "queued" : status === "running" ? "executing" : status,
      timestamps:{acceptedAt,startedAt,endedAt,lastActivityAt:session.external?.lastOutputAt ?? activity?.created_at ?? operation?.updatedAt ?? null,observedAt},
      durations:{queueMs:duration(acceptedAt,startedAt),executionMs:duration(startedAt,endedAt ?? observedAt),totalMs:duration(acceptedAt,endedAt ?? observedAt)},
      currentOperation:activity ? {messageId:activity.id,type:activity.type,title:activity.title,excerpt:activity.text,status:activity.status} : null,
      evidenceGaps:[...(!startedAt?["execution_start_not_recorded"]:[]),...(!activity?["current_command_not_recorded"]:[]),"fine_grained_phase_timing_unavailable"],
      cancellation:operation?.executionEvidence?.cancellation??null,
      manualChildHold:manualChildHold(this.store,task.id),
      latestResult:final?{messageId:final.id,excerpt:final.text}:null,
      queueDepth:this.store.listQueuedAgentTasksForSession(session.id,100).length,dispatchBlock,
      verification:this.verificationBudget?.stateForOperation(operation?.operationId)??null,
      instruction:"状态为running不能证明测试命令已启动。时间只来自记录，未知阶段不得推断。执行结束不代表目标完成；结果全文按messageId读取。"};
  }
  diagnostics(reference,rootWorkerSessionId) {
    const targets=this.store.selectAll(`SELECT target_worker_session_id FROM session_coordination_dispatches WHERE parent_worker_session_id=? AND target_worker_session_id IS NOT NULL
      ORDER BY CASE WHEN status IN ('running','queued','preparing','waiting_dispatch','blocked') THEN 0 ELSE 1 END,created_at DESC LIMIT 20`,[rootWorkerSessionId]);
    const ids=[...new Set(targets.map(row=>row.target_worker_session_id))];
    const snapshots=[];
    for(const id of ids){try{snapshots.push(this.execute(reference,rootWorkerSessionId,{tool:"read_execution",workerSessionId:id}));}
      catch(error){snapshots.push({workerSessionId:id,errorCode:error.code??"EXECUTION_DIAGNOSTICS_UNAVAILABLE"});}}
    return {items:snapshots,selection:"active_and_recent_dispatch_targets",hasMore:targets.length===20};
  }
  revisionFor(reference,rootWorkerSessionId,input) {
    const {root}=this.scope(reference,rootWorkerSessionId),task=this.task(root,input.workerSessionId);
    if(["read_execution","read_messages","read_message","read_mailbox"].includes(input.tool)) {
      const session=this.session(task,input.sessionId,input.workerSessionId);
      const latest=this.store.selectOne("SELECT operation_id,status,updated_at FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",[session.id]);
      const mailbox=input.tool==="read_mailbox" ? this.store.selectOne("SELECT MAX(sequence) AS sequence,MAX(updated_at) AS updatedAt FROM session_mailbox_messages WHERE recipient_session_id=?",[this.store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId??session.id]):null;
      const verification=input.tool==="read_execution" ? this.verificationBudget?.stateForOperation(
        this.store.getRunningAgentTaskForSession(session.id)?.operationId ?? latest?.operation_id) : null;
      return JSON.stringify([session.status,session.updatedAt,latest,this.store.sessionTimelineRevision(session.id),mailbox,verification,
        input.tool==="read_execution"?manualChildHold(this.store,task.id):null]);
    }
    if(input.tool==="read_task")return JSON.stringify([task.id,task.revision,task.ownership_revision,task.lifecycle_state,task.execution_status,task.creation_state,task.legacy_session_id,task.archived,task.deletion_status,this.delivery(task)]);
    return String(this.store.stateRevision());
  }
  delivery(task) {
    if (!task.parent_logical_session_id) return null;
    return this.store.selectOne(`SELECT op.operation_id AS operationId,op.phase,op.state,op.error_code AS errorCode,
      w.resource AS waitReason,json_extract(op.progress_json,'$.gitJobId') AS gitJobId
      FROM child_session_delivery_operations op LEFT JOIN coordination_waits w ON w.owner=op.operation_id AND w.condition='session_idle'
      WHERE op.child_worker_session_id=? AND op.parent_worker_session_id=? AND op.state<>'superseded'
      ORDER BY op.created_at DESC,op.rowid DESC LIMIT 1`,[task.id,task.parent_logical_session_id]) ?? null;
  }
  task(root,id,projectRead=false) {
    if (id==null || id===root.id) return root;
    const task=this.store.getWorkerSession(id);
    if (!task) fail("COORDINATION_READ_TASK_NOT_FOUND");
    if (projectRead ? task.project_id !== root.project_id : !isDescendant(this.store,root,task)) fail("COORDINATION_READ_OUTSIDE_SCOPE");
    return task;
  }
  session(task,id,explicitWorkerSessionId) {
    const route=id && this.store.getLogicalSession(id);
    const publicId = route ? route.legacySessionId : id ?? task.legacy_session_id;
    const session = publicId && this.store.getSession(publicId);
    if (!session) fail("COORDINATION_READ_SESSION_NOT_FOUND");
    if (!session.workerSessionId || explicitWorkerSessionId && session.workerSessionId!==explicitWorkerSessionId) fail("COORDINATION_READ_OUTSIDE_SCOPE");
    const owner = session.workerSessionId===task.id ? task : this.task(task,session.workerSessionId);
    if (owner.legacy_session_id !== session.id || route && owner.id !== route.logicalSessionId) fail("COORDINATION_READ_OUTSIDE_SCOPE");
    return session;
  }
}

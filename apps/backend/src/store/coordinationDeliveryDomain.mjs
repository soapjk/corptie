import { awaitingDispatchReceipt } from '../utils/dispatchDecision.mjs';
import { formatTrustedChannelMessage, formatTrustedChannelBatch, formatTrustedCollaborationEvent } from '../collaboration/trustedCollaborationEvent.mjs';
import { coordinationEffectHandlers, enqueueCoordinationEffect } from './coordinationEffects.mjs';
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
const routeKeys=['sessionId','providerSessionId','bindingId','routingVersion','mode','channelId'];
const sameChannelRoute=(left,right)=>routeKeys.slice(0,4).every(key=>(left?.[key]??null)===(right?.[key]??null));
const sameRoute=(left,right)=>routeKeys.every(key=>(left?.[key]??null)===(right?.[key]??null));

// All route validation, queue admission and delivery claims use the central
// writer's current snapshot. Host callbacks and Provider calls are absent.
export function createCoordinationDeliveryDomain(store,{core,channels,channelMailbox,effect,emitEvent}) {
  function readRoute(deliveryId) {
    const envelope=core.getDeliveryEnvelope(deliveryId);
    if(!envelope)fail('COLLABORATION_ENVELOPE_MISSING');
    const direct=core.resolveDirectReplyRoute(deliveryId);
    const target=direct?.sessionId??envelope.task.recipientSessionId;
    const logical=target&&(store.getLogicalSession(target)??store.getLogicalSessionByLegacySessionId(target));
    if(!logical?.legacySessionId||!logical.activeBinding||logical.activeBinding.state!=='active')fail('STALE_RECIPIENT_ROUTE');
    const bound=core.getAgentForSession(logical.legacySessionId);
    if(!bound||!direct&&bound.agentId!==envelope.task.recipientAgentId)fail('RECIPIENT_SESSION_AGENT_MISMATCH');
    if(direct&&direct.providerSessionId!==logical.legacySessionId)fail('COLLABORATION_ROUTE_CHANGED');
    return {task:envelope.task,sessionId:logical.logicalSessionId,providerSessionId:logical.legacySessionId,
      bindingId:logical.activeBinding.bindingId,routingVersion:Number(logical.routingVersion??0),created:false,
      mode:direct?.mode??'task_route',channelId:direct?.channel?.channelId??null,channel:direct?.channel??null};
  }
  function assertRoute(deliveryId,expected) {
    const current=readRoute(deliveryId);
    if(!sameRoute(current,expected))fail('COLLABORATION_ROUTE_CHANGED');
    return current;
  }
  function inspect(sessionId) {
    const session=store.getSession(sessionId);
    if(!session)return 'missing';
    if(store.listUnsettledSessionTurns(sessionId).length)return 'running';
    return ['failed','cancelled'].includes(session.status)?'stopped':'idle';
  }
  function wake(sessionId,operationId){effect('queue.wake',{sessionId,operationId});}
  function queuedEvent(task){emitEvent('AgentWorkQueued',{sessionId:task.sessionId,task,queuePosition:null,source:task.source},{sessionId:task.sessionId,source:task.source});}
  function enqueueCollaboration(deliveryId,expected) {
    const route=assertRoute(deliveryId,expected),envelope=core.getDeliveryEnvelope(deliveryId),delivery=envelope.delivery;
    if(!['pending','queued','failed'].includes(delivery.status))return null;
    const existing=store.getAgentTaskForDelivery(deliveryId);
    if(existing){
      if(!['queued','failed','cancelled'].includes(existing.status))return existing;
      // A native turn receipt or an attempted dispatch is never replayable.
      if(existing.targetTurnId||existing.source?.mailboxDispatchAttempted||existing.source?.runtimeDispatchAttempted||awaitingDispatchReceipt(existing)||store.getMessageDelivery(deliveryId)?.providerTurnId)return existing;
      const updated=store.updateAgentTask(existing.taskId,{sessionId:route.providerSessionId,status:'queued',startedAt:null,completedAt:null,targetTurnId:null,lastError:null,
        source:{...existing.source,recipientSessionId:route.sessionId}});
      if(existing.sessionId!==route.providerSessionId)effect('queue.move',{args:[existing.sessionId,route.providerSessionId,existing.taskId]});
      wake(updated.sessionId,updated.taskId);return updated;
    }
    const agent=core.getAgent(delivery.recipientAgentId);if(!agent)return null;
    const task=store.enqueueAgentTask({taskId:`delivery:${deliveryId}`,agentId:agent.agentId,sessionId:route.providerSessionId,kind:'collaboration',priority:50,
      text:formatTrustedCollaborationEvent(envelope),localVisibility:'status_only',deliveryId,createdAt:delivery.createdAt,
      source:{type:'collaboration',deliveryId,messageId:envelope.message.messageId,taskId:envelope.task.taskId,
        senderAgentId:envelope.message.senderAgentId,senderAgentName:envelope.message.senderAgentName,recipientAgentName:agent.name,
        initiatorSessionId:envelope.task.initiatorSessionId,recipientSessionId:route.sessionId,sourceTaskId:envelope.task.sourceTaskId,
        targetTaskId:envelope.task.taskId,routeStatus:envelope.task.routeStatus,routingVersion:envelope.task.routingVersion,
        taskTitle:envelope.task.title,messageKind:envelope.message.messageType,presentationText:envelope.message.body}});
    core.updateDelivery(deliveryId,{status:'queued',nextAttemptAt:null,lastError:null});
    core.recordDeliveryEvent(deliveryId,'delivery_queued',{sessionId:task.sessionId,reason:'agent_work_queue'});
    queuedEvent(task);wake(task.sessionId,task.taskId);return task;
  }
  function syncChannels({limit=100,maxAttempts=3}={}) {
    channelMailbox.reconcileUncertainBatches();
    const deliveries=channelMailbox.listWakeDeliveries(Math.max(1,Math.min(100,limit)),maxAttempts),queued=[];
    for(const delivery of deliveries){
      const id=delivery.deliveryId,envelope=channels.getDeliveryEnvelope(id);if(!envelope)continue;
      let route;
      try{route=channels.resolveDeliveryRoute(id);}catch(error){
        if(['SHADOW_SESSION_PREPARING','SHADOW_MODE_DISABLED'].includes(error.code))continue;
        channels.updateDelivery(id,{status:'failed',incrementAttempt:true,nextAttemptAt:null,lastError:error.message});continue;
      }
      const batch=channelMailbox.getBatchForDelivery(id),existing=batch?store.getAgentTask(batch.operation_id):store.getAgentTaskForDelivery(id);
      if(!existing&&channelMailbox.findQueuedHead(envelope,route.providerSessionId))continue;
      if(existing){
        if(existing.source?.batchedInto||existing.source?.mailboxDisposition||batch&&batch.status!=='prepared')continue;
        if(!['queued','failed','cancelled'].includes(existing.status))continue;
        const receipt=existing.deliveryId&&store.getMessageDelivery(existing.deliveryId);
        if(existing.targetTurnId||receipt?.providerTurnId||existing.source?.mailboxDispatchAttempted||existing.source?.runtimeDispatchAttempted||awaitingDispatchReceipt(existing)||existing.startedAt&&batch?.status!=='prepared')continue;
        const updated=store.updateAgentTask(existing.taskId,{sessionId:route.providerSessionId,status:'queued',startedAt:null,completedAt:null,targetTurnId:null,lastError:null});
        if(existing.sessionId!==route.providerSessionId)effect('queue.move',{args:[existing.sessionId,route.providerSessionId,existing.taskId]});
        wake(updated.sessionId,updated.taskId);queued.push({sessionId:updated.sessionId,operationId:updated.taskId});continue;
      }
      const agent=core.getAgentForSession(route.providerSessionId);if(!agent)continue;
      const manual=store.selectOne('SELECT manual_requested FROM session_mailbox_messages WHERE channel_delivery_id=?',[id]);
      const task=store.enqueueAgentTask({taskId:`delivery:${id}`,agentId:agent.agentId,sessionId:route.providerSessionId,kind:'collaboration',priority:manual?.manual_requested?90:50,
        text:formatTrustedChannelMessage(envelope),source:{type:'session_channel',channelId:envelope.channel.channelId,deliveryId:id,messageId:envelope.message.messageId,
          senderSessionId:envelope.message.senderSessionId,recipientSessionId:envelope.message.recipientSessionId,messageKind:envelope.message.messageKind,
          presentationText:envelope.message.body,resourceContext:envelope.message.resourceContext},localVisibility:'status_only',channelDeliveryId:id,
        createdAt:channelMailbox.queueCreatedAt(envelope)??delivery.createdAt});
      channels.updateDelivery(id,{status:'queued',nextAttemptAt:null,lastError:null});queuedEvent(task);wake(task.sessionId,task.taskId);
      queued.push({sessionId:task.sessionId,operationId:task.taskId});
    }
    return {queued,hasMore:deliveries.length===Math.max(1,Math.min(100,limit))};
  }
  function claimExternal(kind,deliveryId,input) {
    let row=enqueueCoordinationEffect(store,kind,{deliveryId,...input},{deliveryId});
    if(row.phase==='rejected')row=coordinationEffectHandlers.retryRejectedCoordinationEffect(store,row.effectId);
    if(row.phase!=='pending')fail('COLLABORATION_DELIVERY_OUTCOME_UNKNOWN');
    const claim=coordinationEffectHandlers.claimCoordinationEffect(store,row.effectId);
    if(!claim)fail('COLLABORATION_DELIVERY_ALREADY_CLAIMED');
    return {effectId:claim.effectId,claimId:claim.claimId};
  }
  function admitProviderDelivery(route, deliveryId, messageId, source) {
    const binding = store.getLogicalSession(route.sessionId)?.activeBinding;
    if (!binding || binding.bindingId !== route.bindingId || binding.routingVersion !== route.routingVersion) fail('STALE_RECIPIENT_ROUTE');
    const { delivery } = store.messageDeliveryRepository.insertUserMessageDelivery({
      deliveryId, messageId, sessionId: route.providerSessionId, binding, source, createdAt: new Date().toISOString()
    });
    if (delivery.deliveryId !== deliveryId || delivery.bindingId !== binding.bindingId) fail('MESSAGE_DELIVERY_CONFLICT');
  }
  function prepareCollaboration(deliveryId,expected) {
    const route=assertRoute(deliveryId,expected),envelope=core.getDeliveryEnvelope(deliveryId);
    if(envelope.delivery.status==='delivered')return {done:true,delivery:envelope.delivery};
    const state=inspect(route.providerSessionId);
    if(state==='running')return {done:true,delivery:core.updateDelivery(deliveryId,{status:'queued',nextAttemptAt:null,lastError:null})};
    if(state==='missing')fail('RECIPIENT_SESSION_UNAVAILABLE');
    if(!core.claimDelivery(deliveryId))return {done:true,delivery:core.getDelivery(deliveryId)};
    admitProviderDelivery(route, deliveryId, envelope.message.messageId, {type:'collaboration', deliveryId});
    const claim=claimExternal('collaboration.delivery',deliveryId,{route});
    return {...claim,state,route,envelope,text:formatTrustedCollaborationEvent(envelope)};
  }
  function prepareChannel(deliveryId,expected=null) {
    const route=channels.resolveDeliveryRoute(deliveryId),envelope=channels.getDeliveryEnvelope(deliveryId);
    if(expected&&!sameRoute(route,expected))fail('COLLABORATION_ROUTE_CHANGED');
    if(!envelope)return {done:true,delivery:null};
    if(envelope.delivery.status==='delivered')return {done:true,delivery:envelope.delivery};
    const state=inspect(route.providerSessionId);
    if(state==='running')return {done:true,delivery:channels.updateDelivery(deliveryId,{status:'queued',nextAttemptAt:null,lastError:null})};
    if(state==='missing')fail('RECIPIENT_SESSION_UNAVAILABLE');
    const work=store.getRunningAgentTaskForSession(route.providerSessionId);
    if(!work)fail('CHANNEL_CLAIMED_OPERATION_REQUIRED');
    const batch=channelMailbox.prepareBatch(deliveryId,work.taskId);
    if(batch.status==='accepted')return {done:true,delivery:channels.getDelivery(deliveryId)};
    if(batch.status!=='prepared')fail('COLLABORATION_DELIVERY_OUTCOME_UNKNOWN');
    const items=channelMailbox.getItems(batch.batch_id);
    for(const item of items){const current=channels.resolveDeliveryRoute(item.delivery.deliveryId);if(!sameChannelRoute(current,route))fail('COLLABORATION_ROUTE_CHANGED');}
    const text=channelMailbox.prepareMixedReports(batch,formatTrustedChannelBatch(items,batch.batch_id));
    admitProviderDelivery(route, deliveryId, envelope.message.messageId, {type:'session_channel', deliveryId, batchId:batch.batch_id});
    const claim=claimExternal('channel.delivery',deliveryId,{route,batchId:batch.batch_id});
    channelMailbox.mark(batch.batch_id,'dispatching');
    return {...claim,state,route,envelope,batchId:batch.batch_id,text,
      metadata:{deliveryId,batchId:batch.batch_id,messageId:envelope.message.messageId,channelId:items[0].channel.channelId,messageIds:items.map(item=>item.message.messageId)}};
  }
  function settle({deliveryId,effectId,claimId,turnId=null,error=null,notStarted=false,rejectedBeforeSend=false,now=new Date().toISOString()}) {
    const claim=coordinationEffectHandlers.readCoordinationEffect(store,effectId);
    if(!claim||claim.input.deliveryId!==deliveryId||claim.claimId!==claimId)fail('COORDINATION_EFFECT_CLAIM_CHANGED');
    if(claim.phase==='completed')return claim.kind==='channel.delivery'?channels.getDelivery(deliveryId):core.getDelivery(deliveryId);
    if(claim.phase!=='executing')fail('COLLABORATION_DELIVERY_OUTCOME_UNKNOWN');
    const outcome=turnId?'completed':notStarted||rejectedBeforeSend?'rejected':'unknown';
    if(claim.kind==='channel.delivery'){
      channelMailbox.mark(claim.input.batchId,turnId?'accepted':notStarted?'prepared':rejectedBeforeSend?'failed':'unknown',{turnId,error:error?.message??null});
    }else{
      const delivery=core.updateDelivery(deliveryId,{status:turnId?'delivered':notStarted?'queued':'failed',targetTurnId:turnId,
        ...(turnId?{deliveredAt:now,targetSessionId:claim.input.route.sessionId}:{}),nextAttemptAt:null,
        lastError:turnId||notStarted?null:rejectedBeforeSend?error?.code:'COLLABORATION_DELIVERY_OUTCOME_UNKNOWN'});
      core.recordDeliveryEvent(deliveryId,turnId?'delivery_succeeded':notStarted?'delivery_queued':'delivery_outcome_unknown',{targetTurnId:turnId,error:error?.message??null});
      emitEvent(turnId?'CollaborationDeliverySucceeded':'CollaborationDeliveryFailed',{delivery,sessionId:claim.input.route.providerSessionId});
    }
    coordinationEffectHandlers.settleCoordinationEffect(store,effectId,{claimId,outcome,errorCode:error?.code??null});
    return claim.kind==='channel.delivery'?channels.getDelivery(deliveryId):core.getDelivery(deliveryId);
  }
  return {readCollaborationDeliveryRoute:readRoute,assertCollaborationDeliveryRoute:assertRoute,
    inspectCollaborationDeliverySession:inspect,enqueueCollaborationDelivery:enqueueCollaboration,
    synchronizeChannelDeliveryQueue:syncChannels,prepareCollaborationDeliveryDispatch:prepareCollaboration,
    prepareSessionChannelDeliveryDispatch:prepareChannel,settleCoordinationDeliveryDispatch:settle};
}

import { awaitingDispatchReceipt } from '../utils/dispatchDecision.mjs';
import { messageDomainHandlers } from './messageDomainCommands.mjs';
import { formatTrustedChannelMessage, formatTrustedChannelBatch } from '../collaboration/trustedCollaborationEvent.mjs';
import { coordinationEffectHandlers, coordinationEffectId, enqueueCoordinationEffect } from './coordinationEffects.mjs';
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
const routeKeys=['sessionId','providerSessionId','bindingId','routingVersion','mode','channelId'];
const sameChannelRoute=(left,right)=>routeKeys.slice(0,4).every(key=>(left?.[key]??null)===(right?.[key]??null));
const sameRoute=(left,right)=>routeKeys.every(key=>(left?.[key]??null)===(right?.[key]??null));

// prepareChannel commits the batch, message delivery and effect before send.
// Only close an untouched envelope, including one already retired by an older
// restart. Exhaust automatic wakes just as startup recovery does.
export function failUnsubmittedChannel(db, operationId, source, message, timestamp, previousInterruption = null) {
  const { deliveryId, messageId } = source;
  if (!deliveryId || !messageId || operationId !== `delivery:${deliveryId}` || source.batchId || source.batchedInto) return false;
  db.run(`UPDATE session_collaboration_deliveries SET status='failed',attempt_count=2147483647,
      next_attempt_at=NULL,last_error=?,updated_at=?
    WHERE delivery_id=? AND message_id=? AND target_turn_id IS NULL AND delivered_at IS NULL
      AND ((status IN ('pending','queued') AND attempt_count=0)
        OR (status='failed' AND attempt_count=2147483647 AND last_error=?))
      AND NOT EXISTS (SELECT 1 FROM session_collaboration_batches WHERE operation_id=?)
      AND NOT EXISTS (SELECT 1 FROM session_collaboration_batch_items WHERE delivery_id=?)
      AND NOT EXISTS (SELECT 1 FROM message_deliveries WHERE delivery_id=? OR message_id=?)
      AND NOT EXISTS (SELECT 1 FROM outbox_routes WHERE outbox_id=?)
      AND NOT EXISTS (SELECT 1 FROM session_mailbox_messages WHERE channel_delivery_id=?
        AND (adopted_turn_id IS NOT NULL OR disposition!='pending'))`,
    [message, timestamp, deliveryId, messageId, previousInterruption, operationId, deliveryId, deliveryId, messageId,
      coordinationEffectId("channel.delivery", { deliveryId }), deliveryId]);
  return db.getRowsModified() === 1;
}

// All route validation, queue admission and delivery claims use the central
// writer's current snapshot. Host callbacks and Provider calls are absent.
export function createCoordinationDeliveryDomain(store,{core,channels,channelMailbox,effect,emitEvent}) {
  function inspect(sessionId) {
    const session=store.getSession(sessionId);
    if(!session)return 'missing';
    if(store.hasUnsettledSessionTurn(sessionId))return 'running';
    return ['failed','cancelled'].includes(session.status)?'stopped':'idle';
  }
  function wake(sessionId,operationId){effect('queue.wake',{sessionId,operationId});}
  function queuedEvent(task){emitEvent('AgentWorkQueued',{sessionId:task.sessionId,task,queuePosition:null,source:task.source},{sessionId:task.sessionId,source:task.source});}
  function syncChannels({limit=100,maxAttempts=3,after=0}={}) {
    if (!after) channelMailbox.reconcileUncertainBatches();
    const deliveries=channelMailbox.listWakeDeliveries(Math.max(1,Math.min(100,limit)),maxAttempts,after),queued=[];
    for(const delivery of deliveries){
      const id=delivery.deliveryId,envelope=channels.getDeliveryEnvelope(id);if(!envelope)continue;
      let route;
      try{route=channels.resolveDeliveryRoute(id);}catch(error){
        if(['SESSION_UNAVAILABLE','SHADOW_SESSION_PREPARING','SHADOW_MODE_DISABLED'].includes(error.code))continue;
        channels.updateDelivery(id,{status:'failed',incrementAttempt:true,nextAttemptAt:null,lastError:error.message});continue;
      }
      const batch=channelMailbox.getBatchForDelivery(id),existing=batch?store.getAgentTask(batch.operation_id):store.getAgentTaskForDelivery(id);
      if(!existing&&channelMailbox.findQueuedHead(envelope,route.providerSessionId))continue;
      if(existing){
        if(existing.source?.batchedInto||existing.source?.mailboxDisposition||batch&&batch.status!=='prepared')continue;
        if(!['queued','failed','cancelled'].includes(existing.status))continue;
        const receipt=existing.deliveryId&&store.getMessageDelivery(existing.deliveryId);
        if(existing.targetTurnId||receipt?.providerTurnId||existing.source?.mailboxDispatchAttempted||existing.source?.runtimeDispatchAttempted||awaitingDispatchReceipt(existing)||existing.startedAt&&batch?.status!=='prepared')continue;
        const updated=store.updateAgentTask(existing.operationId,{sessionId:route.providerSessionId,status:'queued',startedAt:null,completedAt:null,targetTurnId:null,lastError:null});
        if(existing.sessionId!==route.providerSessionId)effect('queue.move',{args:[existing.sessionId,route.providerSessionId,existing.operationId]});
        wake(updated.sessionId,updated.operationId);queued.push({sessionId:updated.sessionId,operationId:updated.operationId});continue;
      }
      const agent=core.getAgentForSession(route.providerSessionId);if(!agent)continue;
      const manual=store.selectOne('SELECT manual_requested FROM session_mailbox_messages WHERE channel_delivery_id=?',[id]);
      const task=store.enqueueAgentTask({operationId:`delivery:${id}`,agentId:agent.agentId,sessionId:route.providerSessionId,kind:'collaboration',priority:manual?.manual_requested?90:50,
        text:formatTrustedChannelMessage(envelope),source:{type:'session_channel',channelId:envelope.channel.channelId,deliveryId:id,messageId:envelope.message.messageId,
          senderSessionId:envelope.message.senderSessionId,recipientSessionId:envelope.message.recipientSessionId,messageKind:envelope.message.messageKind,
          presentationText:envelope.message.body,resourceContext:envelope.message.resourceContext},localVisibility:'status_only',channelDeliveryId:id,
        createdAt:channelMailbox.queueCreatedAt(envelope)??delivery.createdAt});
      channels.updateDelivery(id,{status:'queued',nextAttemptAt:null,lastError:null});queuedEvent(task);wake(task.sessionId,task.operationId);
      queued.push({sessionId:task.sessionId,operationId:task.operationId});
    }
    const hasMore = deliveries.length === Math.max(1,Math.min(100,limit));
    return {queued, hasMore, nextCursor: hasMore ? deliveries.at(-1).wakeSequence : 0};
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
  function prepareChannel(deliveryId,expected=null,ready=false) {
    const route=channels.resolveDeliveryRoute(deliveryId),envelope=channels.getDeliveryEnvelope(deliveryId);
    if(expected&&!sameRoute(route,expected))fail('COLLABORATION_ROUTE_CHANGED');
    if(!envelope)return {done:true,delivery:null};
    if(envelope.delivery.status==='delivered')return {done:true,delivery:envelope.delivery};
    const state=inspect(route.providerSessionId);
    if(state==='running')return {done:true,delivery:channels.updateDelivery(deliveryId,{status:'queued',nextAttemptAt:null,lastError:null})};
    if(state==='missing')fail('RECIPIENT_SESSION_UNAVAILABLE');
    // For an already verified native session, check the live route and busy
    // state in the authorized batch transaction, before claiming its effect.
    if(ready){
      const check=messageDomainHandlers.beginMessageDispatch(store,{sessionId:route.providerSessionId,deliveryId:null,reference:route});
      if(!check.allowed){
        if(check.code==='SESSION_BUSY')return {done:true,delivery:channels.updateDelivery(deliveryId,{status:'queued',nextAttemptAt:null,lastError:null})};
        fail(check.code);
      }
    }
    const work=store.getRunningAgentTaskForSession(route.providerSessionId);
    if(!work)fail('CHANNEL_CLAIMED_OPERATION_REQUIRED');
    const batch=channelMailbox.prepareBatch(deliveryId,work.operationId);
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
    if(!claim||claim.kind!=='channel.delivery'||claim.input.deliveryId!==deliveryId||claim.claimId!==claimId)fail('COORDINATION_EFFECT_CLAIM_CHANGED');
    if(claim.phase==='completed')return channels.getDelivery(deliveryId);
    if(claim.phase!=='executing')fail('COLLABORATION_DELIVERY_OUTCOME_UNKNOWN');
    const outcome=turnId?'completed':notStarted||rejectedBeforeSend?'rejected':'unknown';
    channelMailbox.mark(claim.input.batchId,turnId?'accepted':notStarted?'prepared':rejectedBeforeSend?'failed':'unknown',{turnId,error:error?.message??null});
    coordinationEffectHandlers.settleCoordinationEffect(store,effectId,{claimId,outcome,errorCode:error?.code??null});
    return channels.getDelivery(deliveryId);
  }
  return {
    inspectCollaborationDeliverySession:inspect,
    synchronizeChannelDeliveryQueue:syncChannels,
    prepareSessionChannelDeliveryDispatch:prepareChannel,settleCoordinationDeliveryDispatch:settle};
}

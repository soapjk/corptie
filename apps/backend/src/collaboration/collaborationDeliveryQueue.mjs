// The host can establish a missing Provider route. Enqueue decisions and their
// runtime wake intents are committed together by the database owner.
export function createCollaborationDeliveryQueue({store,collaborationCore,collaborationDispatcher,collaborationDeliveryRouteResolver}) {
  async function syncSessionChannelDeliveriesIntoAgentWorkQueue(){
    return store.command('synchronizeChannelDeliveryQueue',[{limit:100,maxAttempts:collaborationDispatcher.maxAttempts}]);
  }
  async function syncCollaborationDeliveriesIntoAgentWorkQueue(){
    const pending=await collaborationCore.listPendingDeliveries(100,collaborationDispatcher.maxAttempts);
    const queued=await collaborationCore.listQueuedDeliveries(100);
    for(const delivery of [...pending,...queued]){
      const envelope=await collaborationCore.getDeliveryEnvelope(delivery.deliveryId);
      try{
        if(!envelope)throw Object.assign(new Error('Collaboration delivery has no recoverable envelope.'),{code:'COLLABORATION_ENVELOPE_MISSING'});
        const route=await resolveCollaborationDeliveryRoute(envelope,'agent_work_enqueue_preflight');
        await store.command('enqueueCollaborationDelivery',[delivery.deliveryId,route]);
      }catch(error){
        if(error.code==='STORE_WRITE_OUTCOME_UNKNOWN')throw error;
        await collaborationDispatcher.failRoute(delivery.deliveryId,error,{envelope,eventType:'enqueue_route_failed'});
      }
    }
  }
  function resolveCollaborationDeliveryRoute(envelope,reason){return collaborationDeliveryRouteResolver.resolve(envelope,{reason});}
  return {syncSessionChannelDeliveriesIntoAgentWorkQueue,syncCollaborationDeliveriesIntoAgentWorkQueue,resolveCollaborationDeliveryRoute};
}

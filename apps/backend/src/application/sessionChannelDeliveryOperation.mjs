export function createSessionChannelDeliveryOperation({store,sessionChannelService,resumeSession,sendMessage,now}) {
  const inspectCollaborationSession=id=>store.query('inspectCollaborationDeliverySession',[id]);
  const resumeCollaborationSession=id=>resumeSession(id,{source:'collaboration'});
  async function startCollaborationTurn(sessionId,text,metadata={}) {
    const response=await sendMessage(sessionId,text,{type:'session_channel',
      messageId:metadata.messageId,channelId:metadata.channelId,channelDeliveryId:metadata.deliveryId,
      batchId:metadata.batchId,messageIds:metadata.messageIds},{fromAgentWorkQueue:true});
    if(response.queued){
      if(response.message?.id)await store.command('removeUnstartedCoordinationMessage',[sessionId,response.message.id]);
      throw Object.assign(new Error('Target Session became busy before collaboration delivery started.'),{code:'SESSION_BUSY',effectNotStarted:true});
    }
    return {turnId:response.result?.turnId??response.result?.turn?.id??null};
  }
  async function dispatchSessionChannelDelivery(deliveryId,resolvedRoute=null){
    let route;
    try {
      route = resolvedRoute ?? await sessionChannelService.resolveDeliveryRoute(deliveryId);
      if (await inspectCollaborationSession(route.providerSessionId) === "stopped") {
        await resumeCollaborationSession(route.providerSessionId);
      }
    } catch (cause) {
      // Even an ambiguous resume result precedes the Channel's delivery claim.
      // Never apply this classification to admission or to a lost send receipt.
      throw Object.assign(new Error(`接收会话准备失败，协作消息未发送。${cause?.message ?? ""}`, { cause }),
        { code: "CHANNEL_PREPARATION_FAILED", stage: "channel_preparation", dispatchState: "not_sent" });
    }
    const admitted=await store.command('prepareSessionChannelDeliveryDispatch',[deliveryId,route]);
    if(admitted.done)return admitted.delivery;
    let result;
    try{result=await startCollaborationTurn(route.providerSessionId,admitted.text,admitted.metadata);}
    catch(error){
      if(error.committed === true)throw error;
      return store.command('settleCoordinationDeliveryDispatch',[{deliveryId,effectId:admitted.effectId,claimId:admitted.claimId,
        error:{code:error.code??'CHANNEL_DELIVERY_FAILED',message:error.message},notStarted:error.code==='SESSION_BUSY'||error.effectNotStarted===true,
        rejectedBeforeSend:error.dispatchState==='not_sent' || error.dispatchState==='not_dispatched'}]);
    }
    return store.command('settleCoordinationDeliveryDispatch',[{deliveryId,effectId:admitted.effectId,claimId:admitted.claimId,turnId:result.turnId,now:now()}]);
  }
  return {dispatchSessionChannelDelivery,inspectCollaborationSession};
}

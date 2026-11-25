import { CollaborationDeliveryRouteResolver } from './collaborationDeliveryRouteResolver.mjs';
export class CollaborationDeliveryDispatcher {
  constructor(options){
    Object.assign(this,{core:options.core,runtime:options.runtime,clock:options.clock??(()=>new Date().toISOString()),
      maxAttempts:options.maxAttempts??3,retryBaseMs:options.retryBaseMs??2000,onEvent:options.onEvent??(()=>{})});
    this.routeResolver=options.routeResolver??new CollaborationDeliveryRouteResolver({core:this.core,ensureRecipientSession:options.ensureRecipientSession});
  }
  async dispatch(deliveryId,{resolvedRoute=null}={}){
    const envelope=await this.core.getDeliveryEnvelope(deliveryId);
    if(!envelope||envelope.delivery.status==='delivered')return envelope?.delivery??null;
    let route;
    try{route=resolvedRoute?await this.routeResolver.assertCurrent(envelope,resolvedRoute):await this.routeResolver.resolve(envelope,{reason:'delivery_preflight'});}
    catch(error){return this.failRoute(deliveryId,error,{envelope});}
    if(await this.runtime.inspect(route.providerSessionId)==='stopped')await this.runtime.resume(route.providerSessionId);
    const admitted=await this.core.store.command('prepareCollaborationDeliveryDispatch',[deliveryId,route]);
    if(admitted.done)return admitted.delivery;
    let result;
    try{
      result=await this.runtime.startTurn(route.providerSessionId,admitted.text,{deliveryId,messageId:admitted.envelope.message.messageId,taskId:admitted.envelope.task.taskId});
    }catch(error){
      if(error.committed === true)throw error;
      return this.core.store.command('settleCoordinationDeliveryDispatch',[{deliveryId,...receipt(admitted),
        error:{code:error.code??'DELIVERY_FAILED',message:error.message},notStarted:error.code==='SESSION_BUSY'||error.effectNotStarted===true,
        rejectedBeforeSend:error.dispatchState==='not_sent' || error.dispatchState==='not_dispatched'}]);
    }
    return this.core.store.command('settleCoordinationDeliveryDispatch',[{deliveryId,...receipt(admitted),turnId:result?.turnId??result?.turn?.id??null,now:this.clock()}]);
  }
  failRoute(deliveryId,error,{eventType='delivery_route_failed'}={}){
    return this.core.store.command('failCoordinationDeliveryRoute',[{deliveryId,error:{code:error?.code??'RECIPIENT_ROUTE_FAILED',message:error?.message??String(error)},
      eventType,maxAttempts:this.maxAttempts,retryBaseMs:this.retryBaseMs,now:this.clock()}]);
  }
}
function receipt(value){return {effectId:value.effectId,claimId:value.claimId};}

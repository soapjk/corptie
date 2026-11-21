export class CollaborationDeliveryRouteResolver {
  constructor({core,ensureRecipientSession=null}) {
    if(typeof core?.store?.query!=='function')throw new TypeError('Collaboration routing requires the asynchronous central Store.');
    Object.assign(this,{core,ensureRecipientSession});
  }
  async resolve(envelope,{reason='delivery_preflight'}={}) {
    if(!envelope?.delivery?.deliveryId||!envelope?.task?.taskId)throw Object.assign(new Error('Collaboration delivery envelope is incomplete.'),{code:'COLLABORATION_ENVELOPE_INVALID'});
    if(this.ensureRecipientSession){
      const direct=await this.core.resolveDirectReplyRoute(envelope.delivery.deliveryId);
      if(!direct)await this.ensureRecipientSession(envelope.task,{reason});
    }
    return this.core.store.query('readCollaborationDeliveryRoute',[envelope.delivery.deliveryId]);
  }
  assertCurrent(envelope,route){return this.core.store.query('assertCollaborationDeliveryRoute',[envelope.delivery.deliveryId,route]);}
}

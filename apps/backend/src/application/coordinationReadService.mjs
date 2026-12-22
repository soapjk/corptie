import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";
export { COORDINATION_READ_QUERY_SCHEMA, COORDINATION_READ_TOOLS } from "../domain/coordinationReadContract.mjs";
export class CoordinationReadService extends AsyncCoordinationPort {
  constructor(options){super(options);this.artifacts=options.artifacts;this.contextRead=options.contextRead;}
  async execute(reference,rootWorkerSessionId,input,{turnExecutionId,signal,rootPlanId}={}) {
    const prepared=await this.store.query('coordinationReadExecute',[reference,rootWorkerSessionId,input,{rootPlanId}]);
    if(!prepared.coordinationReadPort)return prepared;
    let result;
    if(prepared.coordinationReadPort==='artifact'){
      if(!this.artifacts)throw Object.assign(new Error('Artifact reading is unavailable.'),{code:'COORDINATION_ARTIFACT_READ_UNAVAILABLE'});
      result=await this.artifacts.readDocument({...prepared.source,turnExecutionId},input.targetId,{cursor:input.cursor,signal});
      result={tool:input.tool,observedAt:new Date().toISOString(),referenceOnly:true,...result};
    }else{
      if(!this.contextRead)throw Object.assign(new Error('Resource reading is unavailable.'),{code:'COORDINATION_RESOURCE_READ_UNAVAILABLE'});
      result=await this.contextRead.execute({metadata:{sessionId:prepared.source.sessionId,logicalSessionId:prepared.source.logicalSessionId,providerBindingId:prepared.source.providerBindingId},
        tool:input.tool==='read_resource'?'corptie_context_read':'corptie_context_search',
        arguments:input.tool==='read_resource'?{target_type:input.targetType??'session',target_id:input.targetId??prepared.root.id,
          ...(input.section?{section:input.section}:{}),...(input.messageId?{item_id:input.messageId}:{}),...(input.query?{query:input.query}:{}),...(input.cursor?{cursor:input.cursor}:{}),limit:Math.min(input.limit??6,10)}
          :{target_project_id:input.targetId??prepared.root.projectId,...(input.query?{query:input.query}:{}),...(input.cursor?{cursor:input.cursor}:{}),limit:Math.min(input.limit??6,10)}});
    }
    signal?.throwIfAborted();
    await this.validateExternalRead(reference,rootWorkerSessionId,prepared.authority);
    return result;
  }
}
installCoordinationMethods(CoordinationReadService,'reads');

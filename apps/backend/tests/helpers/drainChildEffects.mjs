import {CoordinationEffectDispatcher} from "../../src/application/coordinationEffectDispatcher.mjs";

export async function drainChildEffects(service) {
  const failures=[];
  const dispatcher=new CoordinationEffectDispatcher({store:service.store,handlers:{
    'child.delivery':(input,claim)=>service.executeDeliveryEffect(input,claim),
    'shadow.deliver_child':async input=>(await service.executeShadowDeliveryEffect(input))
  },onError:error=>failures.push(error)});
  await dispatcher.drain();await dispatcher.close();
  if(failures.length)throw failures[0];
}

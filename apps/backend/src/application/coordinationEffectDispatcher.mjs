import { COORDINATION_EFFECT_KINDS } from "../store/coordinationEffectContract.mjs";

// Host-only effect execution. The database owns admission and receipts; a
// lost command response never grants permission to execute an effect again.
export class CoordinationEffectDispatcher {
  constructor({ store, handlers = {}, concurrency = 4, onError = () => {} }) {
    if (typeof store?.claimCoordinationEffect !== "function") throw new TypeError("An asynchronous coordination Store is required.");
    for (const kind of Object.keys(handlers)) {
      if (!Object.hasOwn(COORDINATION_EFFECT_KINDS, kind) || typeof handlers[kind] !== "function") {
        throw new TypeError(`Unknown coordination effect handler: ${kind}`);
      }
    }
    this.store = store;
    this.handlers = handlers;
    this.concurrency = Math.max(1, Math.min(8, concurrency));
    this.onError = onError;
    this.closed = false;
    this.flight = null;
    this.active={local:new Set(),external:new Set()};
  }

  drain({ limit = 50 } = {}) {
    if (this.closed) return Promise.resolve({ processed: 0, hasMore: false });
    if (this.flight) return this.flight;
    this.flight = this.#drain(Math.max(1, Math.min(100, limit))).finally(() => { this.flight = null; });
    return this.flight;
  }

  async #drain(limit) {
    let processed=0,hasMore=false;
    // Long-running model/Provider effects cannot consume queue-wake capacity.
    // Admission is bounded independently, and polling does not await them.
    for(const lane of ['local','external']) {
      const active=this.active[lane],capacity=this.concurrency-active.size;
      if(capacity<=0){hasMore=true;continue;}
      const kinds=Object.keys(this.handlers).filter(kind=>Boolean(COORDINATION_EFFECT_KINDS[kind].replay)===(lane==='local'));
      if(!kinds.length)continue;
      const effects=await this.store.readPendingCoordinationEffects({limit:Math.min(limit,capacity),kinds});
      hasMore ||= effects.length===Math.min(limit,capacity);
      for(const offered of effects){
        if(this.closed)break;
        let effect;
        try{effect=await this.store.claimCoordinationEffect(offered.effectId);}catch(error){this.report(error,offered);continue;}
        if(!effect)continue;
        const flight=this.execute(effect).finally(()=>active.delete(flight));
        active.add(flight);processed++;
      }
    }
    return {processed,hasMore};
  }
  async execute(effect) {
    let outcome='completed',errorCode=null;
    try{await this.handlers[effect.kind](effect.input,{effectId:effect.effectId,claimId:effect.claimId});}
    catch(error){outcome=error?.effectNotStarted===true?'rejected':'unknown';errorCode=error?.code??'COORDINATION_EFFECT_FAILED';this.report(error,effect);}
    try{await this.store.settleCoordinationEffect(effect.effectId,{claimId:effect.claimId,outcome,errorCode});}
    catch(error){this.report(error,effect);}
  }

  report(error, effect) {
    try { Promise.resolve(this.onError(error, effect)).catch(() => {}); } catch { /* Observability cannot change the receipt. */ }
  }

  async close() {
    this.closed = true;
    await this.flight;
    await Promise.all([...this.active.local,...this.active.external]);
  }
}

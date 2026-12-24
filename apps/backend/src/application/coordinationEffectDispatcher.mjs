import { randomUUID } from "node:crypto";
import { COORDINATION_EFFECT_KINDS } from "../store/coordinationEffectContract.mjs";
import { createAdaptivePollTimer } from "./adaptivePollTimer.mjs";

// Host-only effect execution. The database owns admission and receipts; a
// lost command response never grants permission to execute an effect again.
export class CoordinationEffectDispatcher {
  // Finish recovering abandoned claims before admitting new work. Processing
  // the backlog (including external effects) must not hold up readiness.
  start() {
    if (this.closed || this.poller) return Promise.resolve(this);
    return this.starting ??= this.#start().finally(() => { this.starting = null; });
  }

  async #start() {
    let after = "";
    do {
      const page = await this.store.recoverCoordinationEffects({ after, limit: 100 });
      if (this.closed) return this;
      after = page.nextCursor;
    } while (after);
    const drain = () => this.drain();
    const onError = error => this.report(error);
    this.poller = createAdaptivePollTimer({ drain, onError });
    this.poller.start();
    void drain().catch(onError);
    return this;
  }

  constructor({ store, handlers = {}, concurrency = 4, onError = () => {}, onCapacity = () => {} }) {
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
    this.hostId = randomUUID();
    this.cleanupClaims = new Map();
    this.nextMaintenance = Date.now()+20_000;
    this.onCapacity = onCapacity;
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
    if (Date.now() >= this.nextMaintenance && this.handlers["child.delivery"]) {
      this.nextMaintenance=Date.now()+20_000;
      await this.store.maintainCleanupClaims(this.hostId,[...this.cleanupClaims.values()]);
    }
    // Long-running model/Provider effects cannot consume queue-wake capacity.
    // Admission is bounded independently, and polling does not await them.
    for(const lane of ['local','external']) {
      if (this.closed) break;
      const active=this.active[lane],capacity=this.concurrency-active.size;
      if(capacity<=0){hasMore=true;continue;}
      const kinds=Object.keys(this.handlers).filter(kind=>Boolean(COORDINATION_EFFECT_KINDS[kind].replay)===(lane==='local'));
      if(!kinds.length)continue;
      const effects=await this.store.readPendingCoordinationEffects({limit:Math.min(limit,capacity),kinds});
      hasMore ||= effects.length===Math.min(limit,capacity);
      for(const offered of effects){
        if(this.closed)break;
        let effect;
        try{effect=await this.store.claimCoordinationEffect(offered.effectId,this.hostId);}catch(error){this.report(error,offered);continue;}
        if(!effect)continue;
        if(effect.kind==="child.delivery") this.cleanupClaims.set(effect.effectId,{effectId:effect.effectId,claimId:effect.claimId});
        const flight=this.execute(effect).finally(()=>{
          active.delete(flight);
          if (this.cleanupClaims.get(effect.effectId)?.claimId === effect.claimId) this.cleanupClaims.delete(effect.effectId);
          if (!this.closed) this.onCapacity();
        });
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
    this.poller?.stop();
    await this.flight;
    await Promise.all([...this.active.local,...this.active.external]);
  }
}

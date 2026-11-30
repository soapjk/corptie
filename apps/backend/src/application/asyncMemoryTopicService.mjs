import { randomUUID } from "node:crypto";
import { cosineSimilarity, localBagOfWordsEmbedder } from "./hubService.mjs";
import { MEMORY_TOPICS, MEMORY_CONTEXTS } from "./memoryTaxonomy.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

// Bounded host scheduling/model execution. Reservations and profile CAS belong
// to the writer, so a late model response cannot overwrite a newer request.
export class AsyncMemoryTopicService {
  constructor({ store, classify = null, clock = () => Date.now(), concurrency = 2, pendingLimit = 64 } = {}) {
    Object.assign(this, { store: requireKnowledgeStore(store), classify, clock,
      concurrency: Math.max(1, Math.min(4, concurrency)), pendingLimit: Math.max(1, Math.min(256, pendingLimit)) });
    this.reservations = new Map();
    this.pending = new Map(); this.inFlight = new Map(); this.generations = new Map(); this.closed = false;
    this.paused=false;this.pauseFlight=null;this.requestFlights=new Set();
    this.profiles = new Map();
    this.changedSessions = new Map();
    this.refreshTimer = setInterval(() => this.refreshChangedSessions(), 60_000);
    this.refreshTimer.unref();
  }

  cachedProfile(sessionId) { return this.profiles.get(sessionId); }

  rememberProfile(sessionId, profile) {
    this.profiles.delete(sessionId);
    this.profiles.set(sessionId, {
      topics: profile?.topics ?? [], contexts: profile?.contexts ?? [], keywords: profile?.keywords ?? []
    });
    if (this.profiles.size > 512) this.profiles.delete(this.profiles.keys().next().value);
    return this.profiles.get(sessionId);
  }

  noteMessage(session, message) {
    if (this.closed || !session?.id || !message) return;
    const recent = this.changedSessions.get(session.id) ?? [];
    recent.push(String(message).slice(0, 2048));
    this.changedSessions.delete(session.id);
    this.changedSessions.set(session.id, recent.slice(-4));
    if (this.changedSessions.size > this.pendingLimit) this.changedSessions.delete(this.changedSessions.keys().next().value);
  }

  refreshChangedSessions() {
    if (this.closed || this.paused) return;
    for (const [id, messages] of this.changedSessions) {
      if (this.inFlight.has(id) || this.reservations.has(id)) continue;
      this.changedSessions.delete(id);
      void this.requestUpdate({ id }, messages.join("\n")).then(() => this.flushPending(id)).catch(error => {
        if (!this.closed && error?.code !== "SESSION_NOT_FOUND" && !this.changedSessions.has(id) && this.changedSessions.size < this.pendingLimit) {
          this.changedSessions.set(id, messages);
        }
      });
    }
    for (const [id, job] of this.pending) {
      if (!job.ready && !this.inFlight.has(id)) void this.flushPending(id);
    }
  }
  async profileForMessage(session, message) {
    const snapshot = await this.store.readMemoryTopicSnapshot(session.id);
    const text = String(message ?? "").trim().slice(0, 8192);
    const profile = decision(text, snapshot.profile, this.clock()).profile;
    if (profile.contexts.length || !text) return profile;
    const starts = /^(?:请|现在|可以|直接|帮我|开始|继续|着手|先|\s)*(?:开发|写代码|修改代码|调试|修复\s*bug)|^(?:please\s+)?(?:start coding|implement\b|debug\b|fix the bug\b)/iu.test(text);
    const resumes = /^(?:开始|继续|接着做|开工|continue|resume)[。.!！\s]*$/iu.test(text);
    return starts || resumes && snapshot.project?.profile === "software" ? { ...profile, contexts: ["development"] } : profile;
  }
  async requestUpdate(session, message, requestId = null) {
    if (this.closed || !session?.id) return;
    if (requestId) {
      const reservation = this.reservations.get(session.id);
      if (reservation?.requestId === requestId) return reservation.promise;
      if (this.pending.get(session.id)?.requestId === requestId) return;
    }
    const promise = this.reserveUpdate(session, message, requestId);
    this.reservations.set(session.id, { requestId, promise });
    try {
      await promise;
    } finally {
      if (this.reservations.get(session.id)?.promise === promise) this.reservations.delete(session.id);
    }
  }
  async reserveUpdate(session, message, requestId) {
    const text = Buffer.from(String(message ?? "").trim().slice(0, 8192)).toString();
    const previous = this.pending.get(session.id);
    previous?.controller.abort(); previous?.resolve(null); this.pending.delete(session.id);
    this.inFlight.get(session.id)?.controller.abort();
    if (!text) { this.generations.delete(session.id); return; }
    if (this.generations.size >= this.pendingLimit && !this.generations.has(session.id)) return;
    const generation = randomUUID(); this.generations.set(session.id, generation);
    try {
      const snapshot = await this.store.readMemoryTopicSnapshot(session.id);
      if (!this.current(session.id, generation)) return;
      const reserved = await knowledgeCommand(this.store, "reserveMemoryTopicRequest", [{ sessionId: session.id,
        scopeProof: snapshot.scopeProof, requestId: generation }]);
      if (!reserved || !this.current(session.id, generation)) return;
      let resolve;
      const completion = new Promise(done => { resolve = done; });
      this.pending.set(session.id, { session: snapshot.session, text, requestId, generation,
        scopeProof: snapshot.scopeProof, turns: Number(snapshot.profile?.turnsSinceClassification ?? 0) + 1,
        resolve, completion, ready: false, controller: new AbortController() });
    } finally {
      if (this.current(session.id, generation) && !this.pending.has(session.id)) this.generations.delete(session.id);
    }
  }
  flushPending(sessionId) {
    const job = this.pending.get(sessionId);
    if (!job || this.closed) return Promise.resolve(null);
    job.ready = true;
    if(this.paused)return Promise.resolve(null);
    this.schedule(); return job.completion;
  }
  async update(session, message) {
    await this.requestUpdate(session, message);
    return await this.flushPending(session?.id) ?? this.profileForMessage(session, message);
  }
  current(id, generation) { return !this.closed && this.generations.get(id) === generation; }
  schedule() {
    if (this.closed||this.paused) return;
    for (const job of this.pending.values()) {
      if (this.inFlight.size >= this.concurrency) break;
      if (!job.ready || this.inFlight.has(job.session.id)) continue;
      // Reserve the host slot before the first await, preventing overlapping scans.
      this.inFlight.set(job.session.id, job);
      job.operation = this.run(job).catch(() => null).then(outcome => {
        job.deferred = outcome === "deferred";
      }).finally(() => {
        if (this.inFlight.get(job.session.id) === job) this.inFlight.delete(job.session.id);
        if (job.deferred && this.current(job.session.id, job.generation)) {
          job.ready = false;
        } else {
          if (this.pending.get(job.session.id) === job) this.pending.delete(job.session.id);
          if (this.generations.get(job.session.id) === job.generation) this.generations.delete(job.session.id);
          job.resolve(null);
        }
        this.schedule();
      });
    }
  }
  async run(job) {
    const snapshot = await this.store.readMemoryTopicSnapshot(job.session.id);
    if (!this.current(job.session.id, job.generation) || snapshot.scopeProof !== job.scopeProof) return;
    if (!snapshot.idle) return "deferred";
    const previous = snapshot.profile, plan = decision(job.text, previous, this.clock());
    const classify = !plan.same && plan.count < 6 && typeof this.classify === "function"
      && (!previous || job.turns >= 12 || plan.changed);
    // Keep serving the last completed classification while the optional model
    // runs, including across restart or a failed enrichment attempt.
    const profile = { topics: previous?.topics ?? [], contexts: previous?.contexts ?? [],
      keywords: previous?.keywords ?? [], lastMessage: job.text.slice(0, 500),
      lastClassifiedMessage: previous?.lastClassifiedMessage ?? null, turnsSinceClassification: job.turns,
      classificationDay: plan.day, classificationCount: plan.count + Number(classify), updatedAt: this.clock() };
    const prepared = await knowledgeCommand(this.store, "commitMemoryTopicProfile", [{ sessionId: job.session.id,
      requestId: job.generation, scopeProof: job.scopeProof, expectedProfileHash: snapshot.profileHash, profile }]);
    if (!prepared) return;
    if (!classify) { this.rememberProfile(job.session.id, profile); job.resolve(profile); return; }
    let classification;
    try { classification = await this.classify({ message: job.text, previous,
      taskTitle: snapshot.taskTitle, projectName: snapshot.project?.name ?? "" }, { signal: job.controller.signal }); }
    catch { /* Optional enrichment cannot fail message admission. */ }
    if (!this.current(job.session.id, job.generation) || job.controller.signal.aborted) return;
    const topics = validList(classification?.topics, MEMORY_TOPICS, 3);
    const contexts = validList(classification?.contexts, MEMORY_CONTEXTS, 4);
    if (topics && contexts) {
      Object.assign(profile, { topics, contexts, keywords: Array.isArray(classification.keywords)
        ? classification.keywords.filter(value => typeof value === "string" && value.length <= 64).slice(0, 8) : [],
      lastClassifiedMessage: job.text.slice(0, 500), turnsSinceClassification: 0, updatedAt: this.clock() });
      const committed = await knowledgeCommand(this.store, "commitMemoryTopicProfile", [{ sessionId: job.session.id,
        requestId: job.generation, scopeProof: job.scopeProof, expectedProfileHash: prepared.profileHash, profile }]);
      if (!committed) return;
      this.rememberProfile(job.session.id, profile);
    }
    job.resolve(profile);
  }
  pause() {
    this.paused=true;
    if(this.pauseFlight)return this.pauseFlight;
    const flight=(async()=>{await Promise.allSettled([...this.requestFlights]);await Promise.allSettled([...this.inFlight.values()].map(job=>job.operation));})();
    this.pauseFlight=flight;
    void flight.finally(()=>{if(this.pauseFlight===flight)this.pauseFlight=null;});
    return flight;
  }
  async resume(){await this.pauseFlight;if(!this.closed){this.paused=false;this.schedule();}}
  async close() {
    this.closed = true;
    clearInterval(this.refreshTimer);
    this.changedSessions.clear(); this.profiles.clear();
    for (const job of [...this.pending.values(), ...this.inFlight.values()]) { job.controller.abort(); job.resolve(null); }
    this.pending.clear(); this.generations.clear();
    await Promise.allSettled([...this.requestFlights]);
    await Promise.allSettled([...this.inFlight.values()].map(job => job.operation));
  }
}
for(const name of ['requestUpdate','profileForMessage']){
 const execute=AsyncMemoryTopicService.prototype[name];
 Object.defineProperty(AsyncMemoryTopicService.prototype,name,{value:function(...args){
  if(this.closed||this.paused)return name==='requestUpdate'?Promise.resolve():Promise.reject(Object.assign(new Error('Memory topics are temporarily unavailable.'),{code:this.closed?'MEMORY_TOPIC_CLOSED':'MEMORY_TOPIC_PAUSED'}));
  const operation=Promise.resolve().then(()=>execute.apply(this,args));this.requestFlights.add(operation);
  void operation.finally(()=>this.requestFlights.delete(operation)).catch(()=>{});return operation;
 }});
}

function decision(text, previous, now) {
  const same = !text || text === previous?.lastMessage;
  const short = text.length < 4 && previous?.lastClassifiedMessage;
  const changed = !same && !short && (!previous?.lastClassifiedMessage
    || cosineSimilarity(localBagOfWordsEmbedder(text), localBagOfWordsEmbedder(previous.lastClassifiedMessage)) < 0.25);
  const day = new Date(now).toISOString().slice(0, 10);
  return { same, changed, day, count: previous?.classificationDay === day ? Number(previous.classificationCount ?? 0) : 0,
    profile: { topics: changed ? [] : previous?.topics ?? [], contexts: changed ? [] : previous?.contexts ?? [], keywords: changed ? [] : previous?.keywords ?? [] } };
}
function validList(value, allowed, limit) {
  return Array.isArray(value) && value.length <= limit && value.every(item => allowed.includes(item)) ? [...new Set(value)] : null;
}

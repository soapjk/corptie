// One durable, coalescing queue for extraction across all Tasks and Sessions.
export class MemoryExtractionScheduler {
  constructor({ store, extractor, clock = () => Date.now(),
    retryBaseMs = 60_000, minimumWakeDelayMs = 25 } = {}) {
    if (!store || !extractor) throw new TypeError("MemoryExtractionScheduler requires store and extractor.");
    Object.assign(this, { store, extractor, clock, retryBaseMs, minimumWakeDelayMs });
    this.running = false;
    this.closed = false;
    this.paused=false;this.pauseFlight=null;this.admissionFlights=new Set();
    this.timer = null;
    this.wakeAt = null;
    this.activeDrain = null;
    this.backfillAfter = 0;
    this.legacyRetryAt = 0;
  }

  async request(sessionId, reason = "session_end", { delayMs = 0 } = {}) {
    if (this.closed || this.paused || !await this.store.getSession(sessionId) || this.closed) return;
    const boundedDelay = Math.max(0, Math.min(24 * 60 * 60 * 1000, Number(delayMs) || 0));
    await this.store.enqueueMemoryExtraction(sessionId, reason,
      new Date(this.clock() + boundedDelay).toISOString());
    this.#wake(boundedDelay);
  }

  wakeForCommittedMessage() {
    this.#wake();
  }

  async onModelChanged() {
    this.legacyRetryAt = 0;
    await this.store.resumeBlockedMemoryExtractionJobs();
    this.#wake();
  }

  async start() {
    await this.store.resumeBlockedMemoryExtractionJobs();
    // A soft-deleted Session can leave a queued job behind. Settle those rows
    // once on startup instead of re-selecting an unrecoverable job forever.
    await this.store.skipDeletedSessionExtractionJobs?.();
    this.#wake();
  }

  pause() {
    this.paused=true;clearTimeout(this.timer);this.timer=null;this.wakeAt=null;
    if(this.pauseFlight)return this.pauseFlight;
    const flight=(async()=>{await Promise.allSettled([...this.admissionFlights]);await this.activeDrain?.catch(()=>{});})();
    this.pauseFlight=flight;
    void flight.finally(()=>{if(this.pauseFlight===flight)this.pauseFlight=null;});
    return flight;
  }
  async resume() {
    await this.pauseFlight;if(this.closed)return;
    this.paused=false;
    await this.start();
  }
  async close() {this.closed=true;await this.pause();}

  async pendingCount() {
    return this.store.countPendingMemoryExtractionJobs();
  }

  #wake(delay = 0) {
    if (this.closed || this.paused || this.running) return;
    // `nextMemoryExtractionWakeAt` uses 1970-01-01 for a job with no retry_at,
    // which used to produce setTimeout(0) and spin the event loop. A minimum
    // interval keeps a ready job prompt without turning a stuck job into a
    // zero-delay loop that floods logs and starves request handling.
    const wait = Math.max(this.minimumWakeDelayMs, Number.isFinite(delay) ? delay : 0);
    const nextWakeAt = this.clock() + wait;
    if (this.timer && this.wakeAt <= nextWakeAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.wakeAt = nextWakeAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.wakeAt = null;
      const operation = this.#drain();
      this.activeDrain = operation;
      void operation.catch((error) => {
        console.error(`[memory-extraction] scheduler failed: ${error?.message ?? error}`);
      }).finally(() => {
        if (this.activeDrain === operation) this.activeDrain = null;
      });
    }, wait);
    this.timer.unref?.();
  }

  async #drain() {
    if (this.closed || this.paused || this.running) return;
    this.running = true;
    let legacyPageProcessed = false;
    let processedJobs = 0;
    try {
      // Give legacy classification a turn even when many Sessions have pending
      // extraction jobs. Both kinds of model work share this one scheduler.
      while (!this.closed && !this.paused && processedJobs < 2) {
        const now = new Date(this.clock()).toISOString();
        const job = await this.store.nextMemoryExtractionJob(now);
        if (!job||this.closed||this.paused) break;
        processedJobs += 1;
        try {
          const history = job.reason === "history" && job.history_after_sequence != null;
          const result = await this.extractor.extractPageFromSession(job.session_id, {}, history ? {
            history: true, afterSequence: job.history_after_sequence, throughSequence: job.history_through_sequence
          } : {});
          await this.store.finishMemoryExtractionJob(job.session_id, {
            hasMore: result.hasMore, processedThrough: history ? await this.store.getMemoryExtractionProgress(job.session_id) : result.nextSequence,
            expectedUpdatedAt: job.updated_at });

        } catch (error) {
          const terminalState = ["BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED", "BACKGROUND_AGENT_UNAVAILABLE", "BACKGROUND_EXECUTION_DISABLED"].includes(error.code)
            ? "blocked"
            : ["SESSION_NOT_FOUND", "MEMORY_SESSION_KIND_UNSUPPORTED", "INVALID_TASK_SESSION",
              "PROJECT_NOT_FOUND"].includes(error.code) ? "skipped" : null;
          const attempts = Number(job.attempts ?? 0) + 1;
          const delay = Math.min(3_600_000, this.retryBaseMs * 2 ** Math.min(attempts - 1, 6));
          await this.store.finishMemoryExtractionJob(job.session_id, {
            error: String(error.code ?? error.message ?? error).slice(0, 500),
            retryAt: terminalState ? null : new Date(this.clock() + delay).toISOString(),
            terminalState,
            expectedUpdatedAt: job.updated_at
          });
        }
      }
      if (!this.closed && !this.paused && this.backfillAfter != null && this.store.backfillMemorySourcePage) {
        this.backfillAfter = await this.store.backfillMemorySourcePage(this.backfillAfter);
      }
      const nextJob = await this.store.nextMemoryExtractionJob(new Date(this.clock() + 2000).toISOString());
      if (!this.closed && !this.paused && this.clock() >= this.legacyRetryAt && nextJob?.reason !== "message_committed"
        && typeof this.extractor.classifyLegacyMany === "function") {
        try {
          legacyPageProcessed = await this.extractor.classifyLegacyPage();
          this.legacyRetryAt = 0;
        } catch (error) {
          console.warn(`[memory-classification] legacy page postponed: ${error?.code ?? error?.message ?? error}`);
          this.legacyRetryAt = this.clock() + 60 * 60 * 1000;
        }
      }
    } finally {
      this.running = false;
      if (!this.closed && !this.paused) {
        const next = await this.store.nextMemoryExtractionWakeAt();
        if (next) this.#wake(Math.max(0, Date.parse(next) - this.clock()));
        if (this.legacyRetryAt > this.clock()) this.#wake(this.legacyRetryAt - this.clock());
        else if (legacyPageProcessed || (this.backfillAfter != null && this.store.backfillMemorySourcePage)) this.#wake(0);
      }
    }
  }
}

for(const name of ['request','start','onModelChanged']){
 const execute=MemoryExtractionScheduler.prototype[name];
 Object.defineProperty(MemoryExtractionScheduler.prototype,name,{value:function(...args){
  if(this.closed||this.paused)return Promise.resolve();
  const operation=Promise.resolve().then(()=>execute.apply(this,args));this.admissionFlights.add(operation);
  void operation.finally(()=>this.admissionFlights.delete(operation)).catch(()=>{});return operation;
 }});
}

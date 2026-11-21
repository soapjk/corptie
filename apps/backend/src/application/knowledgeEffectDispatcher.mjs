// These effects are idempotent invalidations. The database receipt is retained
// until the host callback completes, so a crash/lost ACK safely repeats them.
export class KnowledgeEffectDispatcher {
  constructor({ store, onMemorySourcesChanged, onContextReferencesChanged, onError = () => {} }) {
    this.store = store;
    this.handlers = {
      "memory-sources-changed": onMemorySourcesChanged,
      "context-reference-changed": onContextReferencesChanged
    };
    this.onError = onError;
    this.closed = false;
    this.flight = null;
  }
  drain({ limit = 100 } = {}) {
    if (this.closed || this.paused) return Promise.resolve({ processed: 0 });
    if (this.flight) return this.flight;
    this.flight = this.run(limit).finally(() => { this.flight = null; });
    return this.flight;
  }
  async run(limit) {
    const effects = await this.store.readPendingKnowledgeEffects(limit);
    let processed = 0;
    for (const effect of effects) {
      if (this.closed || this.paused) break;
      const handler = this.handlers[effect.kind];
      if (effect.owner !== "knowledge" || typeof handler !== "function") continue;
      try {
        await handler(effect.kind === "memory-sources-changed" ? effect.rows : effect.sessionId,
          { effectId: effect.effectId });
        await this.store.acknowledgeKnowledgeEffect(effect.effectId);
        processed++;
      } catch (error) {
        try { await this.onError(error, effect); } catch { /* The durable row remains pending. */ }
      }
    }
    return { processed, hasMore: effects.length >= Math.max(1, Math.min(100, Number(limit) || 100)) };
  }
  async pause() { this.paused = true; await this.flight; }
  resume() { if (!this.closed) this.paused = false; }
  async close() { this.closed = true; await this.flight; }
}

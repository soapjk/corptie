import { indexMentionTargets } from "./messageMentionContext.mjs";

const SHADOW_CONTEXT_TIMEOUT_MS = 30_000;

// Only the producer loads sources. A reader can subscribe to the first
// publication without starting I/O or extending a provider thread's lifetime.
export class PublishedSessionContexts {
  entries = new Map();
  waiters = new Map();
  dirty = new Set();
  started = false;
  running = false;
  requested = false;

  constructor({ inventory, build, revision, report, retired, published }) {
    Object.assign(this, { inventory, build, revision, report, retired, published });
  }

  sourceChanged(id) {
    this.dirty.add(id);
    this.changed();
  }

  start() { this.started = true; this.changed(); }

  changed(delay = 50) {
    if (!this.started) return;
    this.requested = true;
    if (this.running || this.timer) return;
    this.timer = setTimeout(() => this.refresh(), delay);
    this.timer.unref();
  }

  current(ref) {
    const entry = this.entries.get(ref.sessionId);
    return entry && entry.bindingId === ref.bindingId && entry.routingVersion === ref.routingVersion ? entry : null;
  }

  read(ref, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const entry = this.current(ref);
    if (entry) return Promise.resolve(entry);
    if (this.entries.get(ref.sessionId)?.routingVersion > ref.routingVersion) return Promise.reject(bindingChanged());
    const waiting = this.waiters.get(ref.sessionId) ?? new Set();
    const waiter = { ref, ...Promise.withResolvers() };
    waiting.add(waiter);
    this.waiters.set(ref.sessionId, waiting);
    const abort = () => waiter.reject(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    // A cold shadow owns a dispatch slot. Bound only the wait for local
    // preparation, before any Provider send or ambiguous acknowledgement.
    let timer;
    if (ref.metadata?.session?.sessionPurpose === "coordinationShadow") {
      timer = setTimeout(() => waiter.reject(Object.assign(
        new Error("影子会话准备上下文超时，请求尚未发送。"),
        { code: "SHADOW_CONTEXT_TIMEOUT", dispatchState: "not_sent" }
      )), SHADOW_CONTEXT_TIMEOUT_MS);
      timer.unref();
      this.changed(0);
    }
    return waiter.promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      waiting.delete(waiter);
      if (!waiting.size && this.waiters.get(ref.sessionId) === waiting) this.waiters.delete(ref.sessionId);
    });
  }

  async refresh() {
    this.timer = null;
    this.running = true;
    this.requested = false;
    let retry = false;
    try {
      const ids = new Set(await this.inventory());
      const order = this.waiters.size ? new Set([...this.waiters.keys(), ...ids]) : ids;
      for (const id of order) {
        if (!this.started) break;
        if (!ids.has(id)) continue;
        try {
          const previous = this.entries.get(id);
          const dirty = this.dirty.delete(id);
          if (!dirty && previous && !this.waiters.has(id) && this.revision(previous) === previous.version) continue;
          const entry = await this.build(id, previous);
          if (!this.started) break;
          entry.version = entry.ordinaryScopeEpoch ?? this.revision(entry);
          if (entry.version == null || entry.version !== this.revision(entry)) {
            retry = true;
            this.dirty.add(id);
            continue;
          }
          this.entries.set(id, entry);
          this.published?.(id);
          for (const waiter of this.waiters.get(id) ?? []) {
            if (this.current(waiter.ref)) waiter.resolve(entry);
            else waiter.reject(bindingChanged());
          }
          this.waiters.delete(id);
        } catch (error) {
          retry = true;
          this.dirty.add(id);
          this.report(error, id);
        }
      }
      for (const id of this.entries.keys()) if (!ids.has(id)) { this.entries.delete(id); this.retired?.(id); }
      for (const [id, waiting] of this.waiters) {
        if (ids.has(id) || this.requested) continue;
        for (const waiter of waiting) waiter.reject(bindingChanged());
        this.waiters.delete(id);
      }
    } catch (error) {
      this.report(error);
      retry = true;
    } finally {
      this.running = false;
      if (this.requested || retry) this.changed(this.requested ? 50 : 2000);
    }
  }

  close() {
    this.started = false;
    for (const id of this.entries.keys()) this.retired?.(id);
    clearTimeout(this.timer);
    for (const waiting of this.waiters.values()) for (const waiter of waiting) waiter.reject(bindingChanged());
    this.waiters.clear();
  }
}

function bindingChanged() {
  return Object.assign(new Error("Session binding is unavailable."), { code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent" });
}

export function createPublishedSessionContexts({ store, catalogService, sessionToolMetadata, toolHostService,
  resolveReference, prepareMessage, prepareHistory, published, retired, report }) {
  let mentionDirectory;
  const publishedContexts = new PublishedSessionContexts({
    inventory: () => store.backgroundContextRead(async () => {
      if (!mentionDirectory || mentionDirectory.ordinaryScopeEpoch !== store.ordinaryMessageEpoch(mentionDirectory)) {
        mentionDirectory = await store.prepareOrdinaryReference(async () => ({
          ordinaryScopeEpoch: 0, resolve: indexMentionTargets(await store.readContextMentionTargets())
        }));
      }
      return store.readContextSessionIds();
    }),
    published, retired,
    build: (id, previous) => store.backgroundContextRead(() => store.prepareOrdinaryReference(async () => {
      const reference = await resolveReference(id);
      const session = reference.metadata.session;
      const fixed = toolHostService.usesFixedGateway?.(reference.providerId);
      const catalog = fixed ? null : catalogService.snapshot();
      const priorTools = previous?.toolContext;
      async function prepareTools() {
        if (priorTools && priorTools.catalog === catalog && priorTools.bindingId === reference.bindingId
            && priorTools.ordinaryScopeEpoch === store.ordinaryMessageEpoch(priorTools)) {
          store.observeContextTables(priorTools.ordinaryTables);
          return priorTools;
        }
        const started = performance.now();
        const prepared = await store.prepareOrdinaryReference(async () => {
          const metadata = await sessionToolMetadata(session);
          const record = fixed ? null : await store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId);
          const options = await toolHostService.publishedAttachment(reference.providerId, { ...metadata, actorId: session.agentId }, record);
          return { ...reference, ordinaryScopeEpoch: 0, catalog, options };
        });
        const durationMs = Math.round(performance.now() - started);
        if (durationMs >= 500) console.info("[context-publication]", JSON.stringify({
          stage: "tool_options", sessionId: id, providerId: reference.providerId, bindingId: reference.bindingId, durationMs
        }));
        return prepared;
      }
      const range = reference.metadata.providerMetadata?.historyHandoff;
      const [assemble, toolContext, history] = await Promise.all([
        prepareMessage(reference),
        prepareTools(),
        range ? prepareHistory(reference, range) : null
      ]);
      return { ...reference, ordinaryScopeEpoch: 0, assemble, toolContext, history, toolOptions: toolContext.options };
    })),
    revision: ref => store.ordinaryMessageEpoch(ref),
    report
  });
  catalogService.listeners.add(() => {
    for (const [id, entry] of publishedContexts.entries) {
      if (!toolHostService.usesFixedGateway?.(entry?.providerId)) publishedContexts.sourceChanged(id);
    }
  });
  publishedContexts.resolveMentions = (id, mentions) => mentionDirectory.resolve(id, mentions);
  return publishedContexts;
}

import { indexMentionTargets } from "./messageMentionContext.mjs";

// Only the producer loads sources. A reader can subscribe to the first
// publication without starting I/O or extending a provider thread's lifetime.
export class PublishedSessionContexts {
  entries = new Map();
  waiters = new Map();
  dirty = new Set();
  started = false;
  running = false;
  requested = false;

  constructor({ inventory, build, revision, authority, report, retired, published }) {
    Object.assign(this, { inventory, build, revision, authority, report, retired, published });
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
    return entry && entry.bindingId === ref.bindingId && entry.routingVersion === ref.routingVersion
      && entry.authorityVersion != null && this.authority(entry) === entry.authorityVersion ? entry : null;
  }

  read(ref) {
    const entry = this.current(ref);
    if (entry) return Promise.resolve(entry);
    if (this.entries.get(ref.sessionId)?.routingVersion > ref.routingVersion) return Promise.reject(bindingChanged());
    return new Promise((resolve, reject) => {
      const waiting = this.waiters.get(ref.sessionId) ?? new Set();
      waiting.add({ ref, resolve, reject });
      this.waiters.set(ref.sessionId, waiting);
    });
  }

  async refresh() {
    this.timer = null;
    this.running = true;
    this.requested = false;
    let retry = false;
    try {
      const ids = new Set(await this.inventory());
      for (const id of ids) {
        if (!this.started) break;
        try {
          const previous = this.entries.get(id);
          const dirty = this.dirty.delete(id);
          if (!dirty && previous && this.revision(previous) === previous.version) continue;
          const entry = await this.build(id, previous);
          if (!this.started) break;
          entry.version = entry.ordinaryScopeEpoch ?? this.revision(entry);
          if (entry.version == null || entry.version !== this.revision(entry)) {
            retry = true;
            this.dirty.add(id);
            continue;
          }
          entry.authorityVersion = this.authority(entry);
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
      const catalog = catalogService.snapshot();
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
          const record = await store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId);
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
    authority: ref => store.ordinaryDispatchEpoch(ref),
    report
  });
  catalogService.listeners.add(() => {
    for (const id of publishedContexts.entries.keys()) publishedContexts.sourceChanged(id);
  });
  publishedContexts.resolveMentions = (id, mentions) => mentionDirectory.resolve(id, mentions);
  return publishedContexts;
}

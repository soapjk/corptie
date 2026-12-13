import { providerExecutionIdentity } from "../store/providerEventDomainContract.mjs";
import { persistProviderFact } from "./persistProviderFact.mjs";
import { ProviderToolActivity } from "./providerToolActivity.mjs";
import { PendingToolWrite } from "./orderedProviderIngress.mjs";

// Transport and post-commit effects only. Binding, startup proof, inbox cursor,
// projection and durable wake intent share the central writer transaction.
export class AsyncProviderEventIngestionService {
  constructor({ store, onCommitted = () => {}, observe = () => null, logger = console,
    activeReference, observeActivity = () => {} }) {
    if (typeof store?.ingestProviderEvent !== "function") {
      throw new TypeError("Provider ingestion requires the asynchronous domain Store.");
    }
    Object.assign(this, { store, onCommitted, observe, logger });
    if (activeReference && store.saveProviderToolResults) {
      this.tools = new ProviderToolActivity({ store, activeReference, observeActivity });
    }
  }

  async ingest(input) {
    if (this.tools) {
      const item = this.tools.accept(input.providerId, input.providerSessionId, () => input);
      if (item) return item instanceof PendingToolWrite ? item.committed : item;
      await this.tools.drain(input);
    }
    return this.afterCommit(await persistProviderFact(() => this.store.ingestProviderEvent(input)));
  }

  async ingestObservation(entry, event) {
    const identity = providerExecutionIdentity(entry);
    await this.tools?.drain(identity);
    return this.afterCommit(await persistProviderFact(() => this.store.ingestProviderObservation({ entry: identity, event })));
  }

  async afterCommit(result) {
    if (result.status !== "applied") return result;
    this.tools?.committed(result);
    try { if ((await this.onCommitted(result.outbox))?.deferred > 0) result.publicationDeferred = true; }
    catch (error) {
      // Persistence already succeeded. Leave the durable outbox for replay;
      // never turn a broadcast/ACK failure into a rejected Provider event.
      try { this.logger.warn(`[provider-outbox] deferred publication code=${error?.code ?? "unknown"}`); } catch {}
      result.publicationDeferred = true;
    }
    try {
      result.observability = await this.observe({ event: result.event, binding: result.binding,
        sessionEvent: result.sessionEvent, projection: result.projection, measurement: result.measurement });
    } catch (error) {
      result.observabilityError = { code: error?.code ?? "TURN_OBSERVABILITY_FAILED", message: error?.message ?? String(error) };
    }
    return result;
  }
}

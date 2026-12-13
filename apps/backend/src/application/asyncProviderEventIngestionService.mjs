import { providerExecutionIdentity } from "../store/providerEventDomainContract.mjs";
import { persistProviderFact } from "./persistProviderFact.mjs";

// Transport and post-commit effects only. Binding, startup proof, inbox cursor,
// projection and durable wake intent share the central writer transaction.
export class AsyncProviderEventIngestionService {
  constructor({ store, onCommitted = () => {}, observe = () => null, logger = console }) {
    if (typeof store?.ingestProviderEvent !== "function") {
      throw new TypeError("Provider ingestion requires the asynchronous domain Store.");
    }
    Object.assign(this, { store, onCommitted, observe, logger });
  }

  async ingest(input) {
    return this.afterCommit(await persistProviderFact(() => this.store.ingestProviderEvent(input)));
  }

  async ingestObservation(entry, event) {
    const identity = providerExecutionIdentity(entry);
    return this.afterCommit(await persistProviderFact(() => this.store.ingestProviderObservation({ entry: identity, event })));
  }

  async afterCommit(result) {
    if (result.status !== "applied") return result;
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

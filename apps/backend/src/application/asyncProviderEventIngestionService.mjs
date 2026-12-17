import { providerExecutionIdentity } from "../store/providerEventDomainContract.mjs";
import { isConversationEvent, persistProviderFact } from "./persistProviderFact.mjs";
import { writeConversationFact } from "./conversationPersistence.mjs";
import { ProviderToolActivity } from "./providerToolActivity.mjs";
import { PendingToolWrite } from "./orderedProviderIngress.mjs";

// Transport and post-commit effects only. Binding, startup proof, inbox cursor,
// projection and durable wake intent share the central writer transaction.
export class AsyncProviderEventIngestionService {
  constructor({ store, onCommitted = () => {}, observe = () => null, logger = console,
    activeReference, observeActivity = () => {}, liveAdmissionForEvent }) {
    if (typeof store?.ingestProviderEvent !== "function") {
      throw new TypeError("Provider ingestion requires the asynchronous domain Store.");
    }
    Object.assign(this, { store, onCommitted, observe, logger, liveAdmissionForEvent });
    if (activeReference && store.saveProviderToolResults) {
      this.tools = new ProviderToolActivity({ store, activeReference, observeActivity });
    }
  }

  async ingest(input, record) {
    if (record?.method === "ingestProviderEvent") {
      // A route read may finish after a rebind. Keep the original identity.
      const original = record.args[0];
      if (original.bindingId !== input.bindingId || original.routingVersion !== input.routingVersion)
        input = original;
      else record.args[0] = input;
    } else record = null;
    if (input.turnId && isConversationEvent(input.type)) {
      // An admission failure is reported by its owner. Still retain native
      // evidence when the local delivery cannot be recovered.
      await this.liveAdmissionForEvent?.(input)?.catch(() => {});
    }
    if (this.tools) {
      const item = this.tools.accept(input.providerId, input.providerSessionId, () => input);
      if (item) return item instanceof PendingToolWrite ? item.committed : item;
      await this.tools.drain(input);
    }
    return this.afterCommit(await (isConversationEvent(input.type)
      ? writeConversationFact(this.store, "ingestProviderEvent", [input], { record })
      : persistProviderFact(() => this.store.ingestProviderEvent(input))));
  }

  async ingestObservation(entry, event) {
    const identity = providerExecutionIdentity(entry);
    await this.tools?.drain(identity);
    const input = { entry: identity, event };
    return this.afterCommit(await (isConversationEvent(event.type)
      ? writeConversationFact(this.store, "ingestProviderObservation", [input])
      : persistProviderFact(() => this.store.ingestProviderObservation(input))));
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

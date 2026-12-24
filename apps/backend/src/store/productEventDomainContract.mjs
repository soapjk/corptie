// Explicit fragment of the central Store writer catalog.
export const productEventDomainOperations = Object.freeze(Object.fromEntries([
  ["recordProductEvent", "write"], ["markProductEventPublished", "write"], ["markProductEventsPublished", "write"],
  ["readPendingProductEventOutbox", "read"], ["readPendingProductEvent", "read"], ["readPendingProductEventPage", "read"]
].map(([method, kind]) => [method, Object.freeze({ method, kind, domain: "productEvent" })])));

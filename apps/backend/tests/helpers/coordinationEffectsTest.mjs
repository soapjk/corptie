import { CoordinationEffectDispatcher } from "../../src/application/coordinationEffectDispatcher.mjs";

export async function drainCoordinationTestEffects(store, handlers, { maxPasses = 20 } = {}) {
  const failures = [];
  const dispatcher = new CoordinationEffectDispatcher({ store, handlers,
    onError: error => failures.push(error) });
  try {
    for (let pass = 0; pass < maxPasses; pass++) {
      const result = await dispatcher.drain();
      await Promise.all([...dispatcher.active.local, ...dispatcher.active.external]);
      if (failures.length) throw failures[0];
      if (!result.processed) return;
    }
    throw new Error("Coordination fixture effects did not settle within the bounded drain.");
  } finally { await dispatcher.close(); }
}

export function committedProductEvents(seed) {
  return seed.selectAll("SELECT payload_json FROM event_outbox WHERE topic='product-events' ORDER BY rowid")
    .map(row => JSON.parse(row.payload_json)).map(event => [event.type, event.payload, event.options]);
}

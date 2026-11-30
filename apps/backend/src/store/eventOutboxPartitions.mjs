// Persisted bucket numbers are stable across schema versions.
export const outboxTables = Object.freeze(["product_event_outbox","coordination_effect_queue",
  "coordination_effect_receipts","provider_terminal_outbox","host_effect_outbox"]);

export function pendingOutboxBucket(topic) {
  switch (topic) {
    case "product-events": return 0;
    case "coordination-effects:v1": return 1;
    case "provider-terminal-effects:v1": return 3;
    default: return 4;
  }
}

export function readOutboxById(store, id) {
  const route = store.selectOne("SELECT bucket FROM outbox_routes WHERE outbox_id=?", [id]);
  if (!route) return null;
  const table = outboxTables[route.bucket];
  if (!table) throw new Error("Invalid outbox partition " + route.bucket);
  return store.selectOne(`SELECT * FROM ${table} WHERE outbox_id=?`, [id]);
}

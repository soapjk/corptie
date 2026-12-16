export function isSessionDelivery(actor) {
  return actor?.type === "shadow_session" || actor?.type === "parent_session" || actor?.type === "child_session";
}

export function isSelfDelivery(operation) {
  return operation.actor?.type === "child_session" && operation.progress.purpose === "deliver_only";
}

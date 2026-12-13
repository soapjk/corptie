export function isSessionDelivery(actor) {
  return actor?.type === "shadow_session" || actor?.type === "parent_session" || actor?.type === "child_session";
}

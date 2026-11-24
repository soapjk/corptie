// Delivery status is binary: `accepted` means a Provider turn id or mail
// receipt was obtained; `failed` means no receipt, with the reason recorded in
// last_error. There is no third "unknown" value. An ambiguous transport result
// is still a failed delivery -- `requeueProvenUnsentMessage` only retries rows
// explicitly proven unsent (queued/dispatching), so a failed row is never
// silently replayed. This is the B3 binary-state rule.
export function providerDeliveryFailureStatus(error) {
  if (error?.code === "SESSION_BUSY") return "queued";
  return "failed";
}

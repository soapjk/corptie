// A busy Session can queue work before submission. A failed send is terminal.
export function providerDeliveryFailureStatus(error) {
  if (error?.code === "SESSION_BUSY") return "queued";
  return "failed";
}

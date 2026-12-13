// Adapters with an asynchronous send receipt call this after submitting the
// prompt. Adapters that acknowledge submission inline return their receipt directly.
// Cold starts and capacity retries can precede the first native event by
// several seconds. Expiry only ends the synchronous wait for that event.
export const PROVIDER_DISPATCH_TIMEOUT_MS = 15_000;

export function waitForProviderAcknowledgement(receipt, timeoutMs = PROVIDER_DISPATCH_TIMEOUT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error(`Provider send acknowledgement timed out after ${timeoutMs} ms.`),
      { code: "PROVIDER_DISPATCH_TIMEOUT", stage: "provider_dispatch", outcome: "unknown" }
    )), timeoutMs);
  });
  return Promise.race([receipt, deadline]).finally(() => clearTimeout(timer));
}

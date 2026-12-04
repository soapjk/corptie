// Adapters with an asynchronous send receipt call this after submitting the
// prompt. Adapters that acknowledge submission inline return their receipt directly.
export const PROVIDER_DISPATCH_TIMEOUT_MS = 1_000;

export function waitForProviderAcknowledgement(receipt, timeoutMs = PROVIDER_DISPATCH_TIMEOUT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error(`Provider send acknowledgement timed out after ${timeoutMs} ms.`),
      { code: "PROVIDER_DISPATCH_TIMEOUT", stage: "provider_dispatch" }
    )), timeoutMs);
  });
  return Promise.race([receipt, deadline]).finally(() => clearTimeout(timer));
}

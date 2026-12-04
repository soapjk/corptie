// One monotonic deadline covers preparation and the Provider acknowledgement.
export const PROVIDER_DISPATCH_TIMEOUT_MS = 1_000;

export function createProviderDispatchTimeout({ timeoutMs = PROVIDER_DISPATCH_TIMEOUT_MS } = {}) {
  return async function withProviderDispatchDeadline(operation, startedAt = performance.now()) {
    const expiresAt = startedAt + timeoutMs;
    const controller = new AbortController();
    function expire() {
      if (!controller.signal.aborted) controller.abort(Object.assign(
        new Error(`Provider send acknowledgement timed out after ${timeoutMs} ms.`),
        { code: "PROVIDER_DISPATCH_TIMEOUT", stage: "provider_dispatch" }
      ));
      return controller.signal.reason;
    }
    function assertCurrent() {
      if (performance.now() >= expiresAt) throw expire();
      controller.signal.throwIfAborted();
    }
    assertCurrent();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(expire()), Math.max(0, expiresAt - performance.now()));
    });
    try {
      const result = await Promise.race([operation(assertCurrent, controller.signal), deadline]);
      assertCurrent();
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
}

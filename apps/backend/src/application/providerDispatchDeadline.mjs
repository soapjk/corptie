// A Provider dispatch must never leave the UI in an unbounded "processing"
// state. When no turn is accepted within the deadline, settle every durable
// state source so sidebar, timeline and composer converge on the same error.
export const PROVIDER_DISPATCH_TIMEOUT_MS = 120_000;

export function createProviderDispatchTimeout({ timeoutMs = PROVIDER_DISPATCH_TIMEOUT_MS } = {}) {
  const error = () => Object.assign(
    new Error(`Provider did not start a turn within ${Math.round(timeoutMs / 1000)} seconds.`),
    { code: "PROVIDER_DISPATCH_TIMEOUT", dispatchState: "not_dispatched", stage: "provider_dispatch" }
  );

  return async function withProviderDispatchDeadline(promise) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(error()), timeoutMs);
    });
    try {
      return await Promise.race([promise, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

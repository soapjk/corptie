// A timeline-only batch can accept adjacent tools before its write completes.
// Callers and close() still wait for the commit. The ingestion service drains
// the batch before the next durable event for that physical Session.
export class PendingToolWrite {
  constructor(committed) { this.committed = committed; }
}

// Provider callbacks often originate from EventEmitter and cannot rely on the
// emitter awaiting a returned Promise. Queue before the first asynchronous
// binding read, keep each physical Session ordered, and bound retained inputs.
export class OrderedProviderIngress {
  constructor({ maximumPending = 256, maximumBytes = 32 * 1024 * 1024 } = {}) {
    this.maximumPending = maximumPending;
    this.maximumBytes = maximumBytes;
    this.pending = 0;
    this.bytes = 0;
    this.tails = new Map();
    this.outstanding = new Set();
    this.closed = false;
  }

  run(key, input, operation, completion = false, retained = null) {
    if (this.closed) return Promise.reject(failure("PROVIDER_INGRESS_CLOSED"));
    let bytes, serialized;
    try { serialized = JSON.stringify(input); bytes = Buffer.byteLength(serialized); }
    catch { return Promise.reject(failure("PROVIDER_EVENT_INVALID")); }
    const slots = completion ? this.maximumPending + 16 : this.maximumPending;
    const capacity = completion ? this.maximumBytes + 4 * 1024 * 1024 : this.maximumBytes;
    if (this.pending >= slots || bytes > capacity - this.bytes) {
      // A captured conversation fact is already retained by the persistence
      // queue. Keep only a pointer in this chain if the raw frame cannot fit.
      if (!completion || !retained) return Promise.reject(failure("PROVIDER_INGRESS_QUEUE_FULL"));
      bytes = 0;
      serialized = "null";
      operation = retained;
    }
    this.pending++;
    this.bytes += bytes;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => operation(JSON.parse(serialized)));
    const tail = work.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    const result = tail.then(value => value instanceof PendingToolWrite ? value.committed : value).finally(() => {
      this.pending--;
      this.bytes -= bytes;
      this.outstanding.delete(result);
    });
    // The caller still observes rejection; this internal reference cannot
    // create an unhandled rejection in a fire-and-forget SDK callback.
    result.catch(() => {});
    this.outstanding.add(result);
    this.tails.set(key, tail);
    return result;
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.outstanding);
  }
}

function failure(code) {
  return Object.assign(new Error("Provider event ingestion is not accepting this event."), {
    code, statusCode: 503, outcome: "not_submitted"
  });
}

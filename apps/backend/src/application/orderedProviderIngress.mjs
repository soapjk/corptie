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
    this.closed = false;
  }

  run(key, input, operation, completion = false) {
    if (this.closed) return Promise.reject(failure("PROVIDER_INGRESS_CLOSED"));
    let bytes, serialized;
    try { serialized = JSON.stringify(input); bytes = Buffer.byteLength(serialized); }
    catch { return Promise.reject(failure("PROVIDER_EVENT_INVALID")); }
    const slots = completion ? this.maximumPending + 16 : this.maximumPending;
    const capacity = completion ? this.maximumBytes + 4 * 1024 * 1024 : this.maximumBytes;
    if (this.pending >= slots || bytes > capacity - this.bytes) {
      return Promise.reject(failure("PROVIDER_INGRESS_QUEUE_FULL"));
    }
    this.pending++;
    this.bytes += bytes;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => operation(JSON.parse(serialized)));
    const tail = work.finally(() => {
      this.pending--;
      this.bytes -= bytes;
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    // The caller still observes rejection; this internal reference cannot
    // create an unhandled rejection in a fire-and-forget SDK callback.
    tail.catch(() => {});
    this.tails.set(key, tail);
    return tail;
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.tails.values()]);
  }
}

function failure(code) {
  return Object.assign(new Error("Provider event ingestion is not accepting this event."), {
    code, statusCode: 503, outcome: "not_submitted"
  });
}

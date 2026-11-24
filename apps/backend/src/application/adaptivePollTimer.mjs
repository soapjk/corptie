// Self-rescheduling poll timer whose delay adapts to whether the drain did
// useful work. A fixed 250ms interval kept hammering a single-writer SQLite
// queue even when there was nothing to do, and made an already saturated
// writer worse during bursty background activity. When a drain is idle or
// fails, back off exponentially up to maxMs so the queue can breathe; as soon
// as work is present, return to the short interval.
const DEFAULT_MIN_MS = 250;
const DEFAULT_MAX_MS = 2000;

export function createAdaptivePollTimer({
  drain,
  onError = () => {},
  minMs = DEFAULT_MIN_MS,
  maxMs = DEFAULT_MAX_MS,
  schedule = setTimeout,
  cancel = clearTimeout,
  unref = true
}) {
  let timer = null;
  let stopped = false;
  let delay = minMs;

  const arm = () => {
    timer = schedule(tick, delay);
    if (unref) timer?.unref?.();
  };

  async function tick() {
    timer = null;
    if (stopped) return;
    let busy = false;
    try {
      const result = await drain();
      busy = Boolean(result?.hasMore) || (result?.processed ?? 0) > 0;
    } catch (error) {
      onError(error);
      busy = false;
    }
    if (stopped) return;
    // Busy drains keep the short interval; idle or failed drains back off.
    delay = busy ? minMs : Math.min(maxMs, delay * 2);
    arm();
  }

  return {
    start() {
      if (stopped || timer) return;
      arm();
    },
    stop() {
      stopped = true;
      if (timer) cancel(timer);
      timer = null;
    },
    get delay() { return delay; }
  };
}

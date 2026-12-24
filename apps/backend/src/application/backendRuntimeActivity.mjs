import { SessionTimelineChangePublisher } from "./sessionTimelineChangePublisher.mjs";

// Runtime-owned timers and pending maintenance survive only as long as their
// backend lifecycle. Service shutdown ordering is controlled by the caller.
export class BackendRuntimeActivity {
  constructor({ emitEvent, tickAgentWorkQueue, updateMockProgress, workerActivity = () => [] }) {
    this.workerActivity = workerActivity;
    this.emitEvent = emitEvent;
    this.tickAgentWorkQueue = tickAgentWorkQueue;
    this.updateMockProgress = updateMockProgress;
    this.queueTimer = null;
    this.queueFlight = null;
    this.mockTimer = null;
    this.timelinePublisher = null;
    this.maintenance = new Set();
  }

  startTimelinePublisher() {
    this.timelinePublisher = new SessionTimelineChangePublisher({
      emit: ({ sessionId, timelineRevision }) => this.emitEvent(
        "SessionTimelineChanged", { sessionId, timelineRevision },
        { sessionId, recordSessionEvent: false }
      )
    });
  }

  scheduleTimelineChange(change) { this.timelinePublisher?.schedule(change); }
  closeTimelinePublisher() { this.timelinePublisher?.close(); }

  startQueueTimer() {
    if (this.queueTimer) return;
    let nextReport = 0;
    let flightStart = performance.now();
    let expectedAt = performance.now() + 2000;
    const tick = (forceDiscovery) => {
      const now = performance.now();
      const eventLoopDelayMs = Math.max(0, now - expectedAt);
      expectedAt = now + 2000;
      if (eventLoopDelayMs > 250) console.warn(`[backend-event-loop-delay] ${JSON.stringify({
        timestamp: new Date().toISOString(), eventLoopDelayMs: Math.round(eventLoopDelayMs)
      })}`);
      if (now >= nextReport) {
        const queueWaitMs = this.queueFlight ? Math.round(now - flightStart) : 0;
        const workers = stalledWorkers(this.workerActivity());
        if (workers.length || queueWaitMs >= 10000) {
          console.warn("[backend-stall]", JSON.stringify({
            timestamp: new Date().toISOString(), eventLoopDelayMs: Math.round(eventLoopDelayMs), queueWaitMs, workers
          }));
          nextReport = now + 30000;
        }
      }
      if (this.queueFlight) return;
      flightStart = now;
      const flight = Promise.resolve().then(() => this.queueTimer && this.tickAgentWorkQueue({ forceDiscovery }));
      this.queueFlight = flight;
      flight.catch((error) => this.emitEvent("AgentWorkQueueError", { error: error.message }))
        .finally(() => { if (this.queueFlight === flight) this.queueFlight = null; });
    };
    this.queueTimer = setInterval(() => tick(false), 2000);
    this.queueTimer.unref?.();
    tick(true);
  }

  startMockTimer() {
    if (this.mockTimer) return;
    this.mockTimer = setInterval(this.updateMockProgress, 2500);
    this.mockTimer.unref?.();
  }

  stopTimers() {
    if (this.queueTimer) clearInterval(this.queueTimer);
    if (this.mockTimer) clearInterval(this.mockTimer);
    this.queueTimer = null;
    this.mockTimer = null;
    return this.queueFlight?.catch(() => {});
  }

  trackMaintenance(promise) {
    this.maintenance.add(promise);
    // Do not create an ignored rejecting finally() promise.
    promise.then(
      () => this.maintenance.delete(promise),
      () => this.maintenance.delete(promise)
    );
    return promise;
  }

  async waitForMaintenance() {
    const results = [];
    while (this.maintenance.size) results.push(...await Promise.allSettled([...this.maintenance]));
    return results;
  }
}

// Only static operation metadata. Never include arguments, SQL or identifiers.
export function stalledWorkers(activity) {
  return activity.filter(worker => worker.elapsedMs >= 5000).slice(0, 16)
    .map(({ method, threadId, phase, elapsedMs, queueDepth, writeTransaction }) =>
      ({ method, threadId, phase, elapsedMs, queueDepth, writeTransaction }));
}

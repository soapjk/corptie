import { formatFeishuFailureForLog } from "./feishuCliRuntime.mjs";

export class FeishuSyncScheduler {
  constructor({ syncBotOnce, scheduleTimeout = setTimeout, cancelTimeout = clearTimeout }) {
    Object.assign(this, { syncBotOnce, scheduleTimeout, cancelTimeout });
    this.syncRuns = new Map();
    this.queues = new Map();
    this.closed = false;
  }

  enqueue(botId, deliver) {
    if (this.closed) return;
    let queue = this.queues.get(botId);
    if (queue) { queue.jobs.push(deliver); return; }
    queue = { jobs: [deliver], timer: null };
    this.queues.set(botId, queue);
    const drain = async () => {
      while (!this.closed && queue.jobs.length) {
        try {
          await queue.jobs[0]();
          queue.jobs.shift();
          queue.delay = 0;
        } catch (error) {
          if (this.closed) return;
          console.error(`[feishu] bot=${botId} forward failed: ${formatFeishuFailureForLog(error)}`);
          queue.delay = Math.min(60000, (queue.delay || 1000) * 2);
          queue.timer = this.scheduleTimeout(drain, queue.delay);
          queue.timer.unref?.();
          return;
        }
      }
      this.queues.delete(botId);
    };
    void drain();
  }

  close() {
    this.closed = true;
    for (const queue of this.queues.values()) this.cancelTimeout(queue.timer);
    this.queues.clear();
  }

  async syncBot(botId) {
    const activeRun = this.syncRuns.get(botId);
    if (activeRun) {
      activeRun.rerun = true;
      return activeRun.promise;
    }

    const run = { rerun: false, promise: null };
    run.promise = Promise.resolve().then(async () => {
      try {
        do {
          run.rerun = false;
          await this.syncBotOnce(botId);
        } while (run.rerun);
      } finally {
        if (this.syncRuns.get(botId) === run) {
          this.syncRuns.delete(botId);
        }
      }
    });
    this.syncRuns.set(botId, run);
    return run.promise;
  }
}

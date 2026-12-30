import { canInterruptWork } from "../runtime/backendUpgradeRunner.mjs";

// A short lease between the final idle check and a service-manager stop.
// No lease survives a process restart. A disconnected supervisor cannot keep
// an otherwise healthy backend read-only indefinitely.
export class BackendRuntimeMaintenance {
  #owner = null;
  #timer;
  #active = 0;
  #idle;
  #stopping = false;
  #ready = false;

  get active() { return this.#owner !== null || this.#stopping; }

  assertCanExecute() {
    if (this.active) {
      throw Object.assign(new Error("后端正在升级，请稍后重试"), {
        code: "BACKEND_MAINTENANCE", statusCode: 503, status: 503
      });
    }
  }

  #leave() {
    if (--this.#active === 0) this.#idle?.();
  }

  // Queue timers may skip a tick. A submitted message must get a retryable
  // error instead of an acknowledgement for work we didn't accept.
  guard(operation, { skip = false } = {}) {
    return async (...args) => {
      if (this.active && skip) return;
      this.assertCanExecute();
      this.#active++;
      try { return await operation(...args); }
      finally { this.#leave(); }
    };
  }

  admit(request, response) {
    if (request.method === "GET" && ["/health", "/client/v1/host-grants/owner-endpoint"].includes(request.url)) return true;
    if (this.active) return false;
    if (request.method === "GET" || request.method === "HEAD") return true;
    this.#active++;
    let done = false;
    const complete = () => {
      if (done) return;
      done = true;
      this.#leave();
    };
    response.once("finish", complete);
    response.once("close", complete);
    return true;
  }

  async prepare(owner, inspect, { timeoutMs = 5000, leaseMs = 30000, workloadPolicy } = {}) {
    if (typeof owner !== "string" || !owner) throw new TypeError("An operation ID is required");
    if (this.active) return { state: "busy" };
    this.#owner = owner;
    let acquired = false;
    let timeout;
    try {
      if (this.#active) {
        await new Promise(resolve => {
          this.#idle = resolve;
          timeout = setTimeout(resolve, timeoutMs);
        });
      }
      if (this.#active || this.#stopping) return { state: "busy" };
      clearTimeout(timeout);
      const blockers = await Promise.race([inspect(false, workloadPolicy), new Promise(resolve => {
        timeout = setTimeout(() => resolve([{ kind: "inspection_timeout", count: 1 }]), timeoutMs);
      })]);
      if (this.#stopping || this.#active) return { state: "busy" };
      if (blockers.length && !(workloadPolicy === "interruptAll" && canInterruptWork(blockers))) {
        return { state: "busy", blockers };
      }
      this.#timer = setTimeout(() => this.release(owner), leaseMs);
      this.#timer.unref?.();
      this.#ready = true;
      acquired = true;
      return { state: "prepared", leaseMs };
    } finally {
      clearTimeout(timeout);
      this.#idle = null;
      if (!acquired) this.#owner = null;
    }
  }

  // Only an in-process operation can own the lease until completion. Unlike
  // an external supervisor it cannot disconnect while this process survives.
  async withLocalMaintenance(owner, inspect, work, keepClosed) {
    const admission = await this.prepare(owner, inspect);
    if (admission.state !== "prepared") {
      throw Object.assign(new Error("Persistent work is active."), {code:"DATA_ROOT_MIGRATION_BUSY"});
    }
    clearTimeout(this.#timer);
    try { return await work(); }
    finally {
      if (keepClosed()) this.stopping();
      else this.release(owner);
    }
  }

  release(owner) {
    if (this.#stopping || !this.#ready || !owner || owner !== this.#owner) return;
    clearTimeout(this.#timer);
    this.#ready = false;
    this.#owner = null;
  }

  stopping() {
    this.#stopping = true;
    clearTimeout(this.#timer);
  }
}

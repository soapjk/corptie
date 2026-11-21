export class WorkspaceRoutePreparationCache {
  constructor(options = {}) {
    this.ttlMs = positiveNumber(options.ttlMs, 15_000);
    this.now = options.now ?? Date.now;
    this.entries = new Map();
    this.inFlight = new Map();
  }

  async resolve(input = {}) {
    const logical = input.logicalSession;
    const key = workspaceRoutePreparationKey(logical, input.providerThreadId, input.worktree);
    // A newer route also supersedes old in-flight validation. Its completion
    // must not evict a newer result or return an already invalidated route.
    this.#pruneLogicalSession(logical.logicalSessionId, key);
    const cached = this.entries.get(key);
    const now = this.now();
    if (cached && cached.expiresAt > now) {
      return { route: cached.route, cacheHit: true };
    }
    if (cached) this.entries.delete(key);

    const pending = this.inFlight.get(key);
    if (pending) {
      return { route: await pending.promise, cacheHit: true, coalesced: true };
    }

    if (typeof input.resolve !== "function") {
      throw new TypeError("Workspace route preparation requires a resolver.");
    }
    const entry = {};
    entry.promise = Promise.resolve().then(input.resolve).then(route => {
      if (this.inFlight.get(key) !== entry) throw staleRoute();
      this.entries.set(key, { route, expiresAt: this.now() + this.ttlMs });
      return route;
    }).finally(() => {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    });
    this.inFlight.set(key, entry);
    return { route: await entry.promise, cacheHit: false };
  }

  invalidate(logicalSessionId = null) {
    if (!logicalSessionId) {
      this.entries.clear();
      this.inFlight.clear();
      return;
    }
    this.#pruneLogicalSession(logicalSessionId, null);
  }

  #pruneLogicalSession(logicalSessionId, retainedKey) {
    if (!logicalSessionId) return;
    const prefix = `${logicalSessionId}\u0000`;
    for (const collection of [this.entries, this.inFlight]) {
      for (const key of collection.keys()) {
        if (key !== retainedKey && key.startsWith(prefix)) collection.delete(key);
      }
    }
  }
}

// Database-free: callers await a coherent route/worktree snapshot first.
export function workspaceRoutePreparationKey(logical, providerThreadId, worktree) {
  if (!logical?.logicalSessionId || typeof logical.then === "function") {
    throw new TypeError("Workspace route preparation requires a resolved logical Session.");
  }
  if (worktree === undefined || typeof worktree?.then === "function") {
    throw new TypeError("Workspace route preparation requires a resolved worktree snapshot (or null).");
  }
  return `${logical.logicalSessionId}\u0000${JSON.stringify({
    providerThreadId: providerThreadId ?? null,
    activeThreadId: logical.activeThreadId ?? null,
    routingVersion: logical.routingVersion ?? null,
    repositoryId: logical.repositoryId ?? null,
    activeWorkspaceId: logical.activeWorkspaceId ?? null,
    bindingId: logical.activeBinding?.bindingId ?? null,
    providerId: logical.activeBinding?.providerId ?? null,
    bindingState: logical.activeBinding?.state ?? null,
    boundCwd: logical.activeBinding?.boundCwd ?? null,
    worktree: worktree ? {
      worktreeId: worktree.worktreeId ?? null,
      availability: worktree.availability ?? null,
      canonicalPath: worktree.canonicalPath ?? null,
      path: worktree.path ?? null,
      inventoryVersion: worktree.inventoryVersion ?? null
    } : null
  })}`;
}

function staleRoute() {
  return Object.assign(new Error("The workspace route changed while it was being prepared."), {
    code: "STALE_WORKSPACE_ROUTE", statusCode: 409
  });
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

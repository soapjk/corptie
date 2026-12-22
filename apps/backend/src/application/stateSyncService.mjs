export const STATE_COLLECTIONS = Object.freeze(['sessions','workerSessions','projects','agents','skills','repositories','integrationRuns']);

// Each Worker response already pairs state with its transaction's revision.
// Host singleflight prevents concurrent subscribers rebuilding the same state;
// cached revisions never move backwards when asynchronous reads finish late.
export class StateSyncService {
  constructor({ snapshot, changes, revision }) {
    if (![snapshot, changes, revision].every(port => typeof port === 'function')) {
      throw new Error('StateSyncService requires named asynchronous snapshot, changes and revision ports.');
    }
    Object.assign(this, { snapshotProvider: snapshot, changesProvider: changes, revisionProvider: revision });
    this.cachedSnapshot = null;
    this.snapshotBuilds = 0;
    this.pendingSnapshot = null;
    this.pendingChanges = new Map();
  }
  async snapshot() {
    if (this.pendingSnapshot) return this.pendingSnapshot;
    const pending = (async () => {
      const requested = Number(await this.revisionProvider());
      if (this.cachedSnapshot?.revision === requested) return this.cachedSnapshot;
      const response = await this.snapshotProvider();
      const revision = validRevision(response?.revision);
      const state = Object.fromEntries(STATE_COLLECTIONS.map(key => [key,
        Array.isArray(response.state?.[key]) ? structuredClone(response.state[key]) : []]));
      this.snapshotBuilds += 1;
      if (!this.cachedSnapshot || revision > this.cachedSnapshot.revision) this.cachedSnapshot = { revision, state };
      return this.cachedSnapshot;
    })();
    this.pendingSnapshot = pending;
    try { return await pending; } finally { if (this.pendingSnapshot === pending) this.pendingSnapshot = null; }
  }
  async changesAfter(after) {
    const requested = Number(after);
    if (!Number.isSafeInteger(requested) || requested < 0) {
      return { snapshotRequired: true, currentRevision: validRevision(await this.revisionProvider()) };
    }
    if (this.pendingChanges.has(requested)) return this.pendingChanges.get(requested);
    const pending = Promise.resolve().then(() => this.changesProvider(requested));
    this.pendingChanges.set(requested, pending);
    try { return await pending; } finally { if (this.pendingChanges.get(requested) === pending) this.pendingChanges.delete(requested); }
  }
  diagnostics() { return { cachedRevision: this.cachedSnapshot?.revision ?? null, snapshotBuilds: this.snapshotBuilds }; }
}
// A cursor acknowledges exactly the frame delivered, never a later live read.
export function deliveredStateRevision(changes, snapshot = null) {
  return validRevision(changes?.snapshotRequired ? snapshot?.revision : changes?.revision);
}
function validRevision(value) {
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw Object.assign(new Error('State delivery has no valid revision.'), { code: 'STATE_DELIVERY_REVISION_INVALID' });
  }
  return revision;
}

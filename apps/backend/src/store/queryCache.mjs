import { BroadcastChannel } from "node:worker_threads";
import { resolve } from "node:path";
import { queryFamily, affectedFamilies, timelineReadSession } from "./queryCachePolicy.mjs";
// Per-owner LRU for JSON query results. The byte limit covers serialized keys
// and values; the entry limit also bounds Map and object overhead.
export class QueryCache {
  #entries = new Map();
  #bytes = 0;

  constructor(maxEntries, maxBytes) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("Cache bounds must be positive integers.");
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value));
    this.#remove(key);
    if (bytes > this.maxBytes) return;
    while (this.#entries.size >= this.maxEntries || this.#bytes + bytes > this.maxBytes) {
      this.#remove(this.#entries.keys().next().value);
    }
    this.#entries.set(key, { value, bytes });
    this.#bytes += bytes;
  }

  #remove(key) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#bytes -= entry.bytes;
  }
}

const byConnection = new WeakMap();

// Only deterministic reads on read-only connections participate. SQLite's
// data_version belongs to the current connection and respects its read snapshot.
// All write connections bypass the cache, including reads of uncommitted rows.
export function cachedRecord(db, operation, args, load) {
  if (!db.readOnly || db.readTables) return load();
  const version = db.readVersion();
  let state = byConnection.get(db);
  if (state?.version !== version) {
    state = { version, cache: new QueryCache(128, 256 * 1024) };
    byConnection.set(db, state);
  }
  const key = JSON.stringify([operation, ...args]);
  const hit = state.cache.get(key);
  if (hit !== undefined) return JSON.parse(hit);
  const row = load();
  const encoded = JSON.stringify(row);
  if (encoded !== undefined && encoded.length <= 128 * 1024) state.cache.set(key, encoded);
  return row;
}

const databaseGenerations = new Map();

function advanceDatabaseGeneration(path, method, sessionId, tables) {
  if (!path) return;
  const key = resolve(path);
  const versions = databaseGenerations.get(key) ?? new Map();
  // Recycling Session counters expires only timeline views. Table counters are
  // keyed by the database schema and are independent of the Session count.
  if ((versions.get("sessionCount") ?? 0) >= 4096) {
    for (const tag of versions.keys()) if (tag.startsWith("timeline:")) versions.delete(tag);
    versions.set("sessionCount", 0);
    versions.set("timeline", (versions.get("timeline") ?? 0) + 1);
  }
  const families = affectedFamilies(method);
  const increment = tag => versions.set(tag, (versions.get(tag) ?? 0) + 1);
  increment("serial");
  if (tables) {
    for (const table of tables) {
      increment("table:" + table);
      if (!sessionId || !families?.includes("timeline")) increment("unscoped:" + table);
    }
  } else increment("unobserved");
  for (const family of families ? ["composite", ...families] : tables ? ["unclassified"] : ["*"]) {
    const tag = family === "timeline" && typeof sessionId === "string" ? `timeline:${sessionId}` : family;
    if (tag.startsWith("timeline:") && !versions.has(tag)) increment("sessionCount");
    increment(tag);
    if (family === "timeline") versions.set("allTimelines", (versions.get("allTimelines") ?? 0) + 1);
  }
  databaseGenerations.set(key, versions);
}

// Standalone maintenance Workers do not return a named command receipt to the
// host. Advertise their commits to other isolates in this process as well.
let commitChannel;
const remoteCommitListeners = new Map();
export function observeRemoteDatabaseCommits(path, listener) {
  const key = resolve(path);
  const listeners = remoteCommitListeners.get(key) ?? new Set();
  listeners.add(listener);
  remoteCommitListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) remoteCommitListeners.delete(key);
  };
}
function channel() {
  if (!commitChannel) {
    commitChannel = new BroadcastChannel("corptie.database-commits.v1");
    commitChannel.unref();
  }
  return commitChannel;
}

export function invalidateDatabaseQueries(path, method, sessionId, tables) {
  if (!path || path === ":memory:") return;
  const absolute = resolve(path);
  advanceDatabaseGeneration(absolute, method, sessionId, tables);
  channel().postMessage({ path: absolute, method, sessionId, tables });
}

// Lives on the caller side of the database worker queue. A generation change
// discards results computed before the commit notification.
export class AsyncQueryCache {
  #version(family, sessionId, tables) {
    const versions = databaseGenerations.get(this.path);
    const timeline = family === "timeline" ? versions?.get(sessionId ? `timeline:${sessionId}` : "allTimelines") : 0;
    const get = tag => versions?.get(tag) ?? 0;
    if (tables?.length) {
      if (family === "timeline") return [get("*"), get("timeline"), timeline, get("unobserved"),
        ...tables.map(table => get("unscoped:" + table))].join("/");
      return [get("*"), get("unobserved"), ...tables.map(table => get("table:" + table))].join("/");
    }
    return [get("*"), get("unclassified"), get(family), timeline ?? 0].join("/");
  }
  constructor(path = null) {
    this.path = path ? resolve(path) : null;
    if (this.path && !channel().onmessage) {
      channel().onmessage = ({data}) => {
        advanceDatabaseGeneration(data.path, data.method, data.sessionId, data.tables);
        for (const listener of remoteCommitListeners.get(data.path) ?? []) listener(data);
      };
      channel().unref();
    }
  }
  #values = new QueryCache(256, 4 * 1024 * 1024);
  #pending = new Map();

  invalidate() {
    this.#values = new QueryCache(256, 4 * 1024 * 1024);
    this.#pending = new Map();
  }

  versionFor(method, args) {
    const versions = databaseGenerations.get(this.path);
    return [versions?.get("*") ?? 0, versions?.get("serial") ?? 0].join("/");
  }

  async read(method, args, load, { fresh = false, isolated = false, scopeArgs = args, onTables } = {}) {
    if (fresh) return load(onTables);
    const family = queryFamily(method);
    const sessionId = timelineReadSession(method, scopeArgs);
    const generation = this.versionFor(method, scopeArgs);
    const key = JSON.stringify([method, args]);
    const flightKey = isolated ? Symbol() : JSON.stringify([generation, key]);
    const hit = this.#values.get(key);
    if (hit && hit.version === this.#version(family, sessionId, hit.tables)) {
      onTables?.(hit.tables);
      return JSON.parse(hit.encoded);
    }
    const pending = this.#pending;
    let flight = pending.get(flightKey);
    if (!flight) {
      let tables;
      flight = Promise.resolve().then(() => load(observed => { tables = observed; })).then(value => {
        if (this.#pending === pending && this.versionFor(method, scopeArgs) === generation && value !== undefined) {
          const encoded = JSON.stringify(value);
          if (encoded.length <= 1024 * 1024) this.#values.set(key, { encoded, tables, version: this.#version(family, sessionId, tables) });
        }
        return { value, tables };
      }).finally(() => pending.delete(flightKey));
      pending.set(flightKey, flight);
    }
    const { value, tables } = await flight;
    onTables?.(tables);
    return structuredClone(value);
  }
}

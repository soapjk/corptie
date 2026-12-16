import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { NativeDatabase } from "./nativeDatabase.mjs";

export async function prepareStoreDatabaseDirectory(path, options = {}) {
  // Read Workers never create storage or queue a redundant mkdir behind reads
  // on libuv's shared filesystem pool.
  if (options.readOnly !== true) await mkdir(dirname(path), { recursive: true });
}

export function configureStoreDatabase(database, options = {}, beforeWrite) {
  // Opening/configuring a connection can encounter a lock too. Install the
  // bounded busy handler before the first pragma that reads database pages.
  database.run("PRAGMA busy_timeout = 5000");
  if (options.readOnly === true) {
    database.run("PRAGMA query_only = ON");
    database.run(`PRAGMA cache_size = -${Math.max(1_024, Number(options.readCacheSizeKiB) || 65_536)}`);
    database.run(`PRAGMA mmap_size = ${Math.max(0, Number(options.readMmapSizeBytes) || 268_435_456)}`);
    database.run("PRAGMA temp_store = MEMORY");
  } else {
    // Reading user_version can race a parallel WAL recovery. Install the
    // busy handler before validation, and validate before persistent changes.
    beforeWrite?.(database);
    database.run("PRAGMA journal_mode = WAL");
    database.run("PRAGMA synchronous = FULL");
    // Cap the WAL's on-disk footprint. SQLite grows the WAL to the high-water
    // mark of uncheckpointed frames and, by default, never shrinks it again: a
    // single long transaction (a schema upgrade, a bulk repair) permanently
    // leaves a multi-gigabyte WAL behind, and every later checkpoint then has
    // to move that many frames before it can do useful work. 64MB absorbs
    // normal bursts without ever pinning gigabytes of uncheckpointed history.
    database.run("PRAGMA journal_size_limit = 67108864");
  }
  database.run("PRAGMA foreign_keys = ON");
}

export function openWritableStoreDatabase(path) {
  const database = new NativeDatabase(path);
  configureStoreDatabase(database);
  return database;
}

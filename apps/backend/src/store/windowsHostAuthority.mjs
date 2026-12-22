import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { deviceError, restoreWorkspaceGrants, validHostGrant } from "../application/clientDeviceAuthority.mjs";
import { NativeDatabase } from "./nativeDatabase.mjs";

// Each subsystem invocation is independent. Serialize just the synchronous
// grant mutation, never hold a transaction while waiting for SSH or disk I/O.
export class WindowsHostAuthority {
  static async open(directory, initialize = false) {
    const file = join(directory, "access.sqlite");
    if (!(await lstat(directory)).isDirectory()) throw deviceError("INVALID_AUTH_DIRECTORY", 403);
    const info = await lstat(file).catch(error => {
      if (initialize && error.code === "ENOENT") return null;
      throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1)) throw deviceError("INVALID_AUTH_STORE", 403);

    const db = new NativeDatabase(file);
    try {
      db.run("PRAGMA busy_timeout=3000");
      if (initialize) {
        db.run("CREATE TABLE IF NOT EXISTS host_access (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)");
        db.run("INSERT OR IGNORE INTO host_access(id,state) VALUES(1,?)", [JSON.stringify({
          version: 1, serverId: randomUUID(), enabled: false, roots: [], devices: [], hostReadGrants: [], generation: 0
        })]);
      }
      return new WindowsHostAuthority(db, directory);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  constructor(db, directory) {
    this.db = db;
    const initial = this.state;
    this.generation = initial.generation;
    this.directory = join(directory, "invites-" + this.generation);
  }

  get state() {
    const state = JSON.parse(this.db.get("SELECT state FROM host_access WHERE id=1").state);
    if (state?.version !== 1 || !Array.isArray(state.roots) || !Number.isSafeInteger(state.generation)) {
      throw deviceError("INVALID_AUTH_STORE", 500);
    }
    if (this.generation !== undefined && this.generation !== state.generation) {
      throw deviceError("HOST_ACCESS_DENIED", 403);
    }
    restoreWorkspaceGrants(state);
    return state;
  }

  async change(mutate) {
    this.db.run("BEGIN IMMEDIATE");
    try {
      const state = this.state;
      state.hostReadGrants = state.hostReadGrants.filter(grant => validHostGrant(grant));
      const result = mutate(state);
      if (result?.then) throw new TypeError("Host grant changes must be synchronous.");
      if (state.hostReadGrants.length > 500) throw deviceError("DEVICE_LIMIT", 409);
      this.db.run("UPDATE host_access SET state=? WHERE id=1", [JSON.stringify(state)]);
      this.db.run("COMMIT");
      return result;
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK");
      throw error;
    }
  }

  configure(roots) {
    return this.change(state => {
      // Widening the roots must never widen an outstanding device grant.
      if (JSON.stringify(state.roots) !== JSON.stringify(roots) || !roots.length) {
        state.hostReadGrants = [];
        state.generation++;
      }
      state.enabled = roots.length > 0;
      state.roots = roots;
      return { serverId: state.serverId, enabled: state.enabled, roots: roots.map(root => root.path) };
    });
  }

  close() { this.db.close(); }
}

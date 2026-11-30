import { outboxTables as tables } from "../eventOutboxPartitions.mjs";

// Keep the existing SQL contract for legacy callers. Schedulers read their
// physical active tables directly. The narrow directory owns identity, stable
// row cursors and session erasure for every partition.
const columns = ["outbox_id","topic","session_id","revision","event_type","payload_json",
  "status","attempt_count","last_error","created_at","published_at"];
const names = columns.join(",");
function bucket(prefix) {
  const p = prefix ? prefix + "." : "";
  return `CASE ${p}topic WHEN 'product-events' THEN 0 WHEN 'coordination-effects:v1' THEN
    CASE WHEN coalesce(${p}status,'pending')='pending' OR
      (${p}event_type='child.delivery' AND json_extract(${p}payload_json,'$.phase')='unknown') THEN 1 ELSE 2 END
    WHEN 'provider-terminal-effects:v1' THEN 3 ELSE 4 END`;
}

const newValues = columns.map(k => k === "status" ? "coalesce(NEW.status,'pending')" :
  k === "attempt_count" ? "coalesce(NEW.attempt_count,0)" : "NEW."+k);
const physicalInsert = (table,i) => `INSERT INTO ${table}(rowid,${names})
  SELECT seq,${newValues.join(",")} FROM outbox_routes WHERE outbox_id=NEW.outbox_id AND bucket=${i};`;

function installCoordinationArchive(db) {
  // Normal settlement already owns the active row. Move it atomically without
  // preparing an UPDATE against the compatibility view and every partition.
  db.run(`CREATE TRIGGER IF NOT EXISTS coordination_archive_settled AFTER UPDATE OF status ON coordination_effect_queue
    WHEN ${bucket("NEW")}=2 BEGIN
      UPDATE outbox_routes SET bucket=2 WHERE outbox_id=NEW.outbox_id;
      INSERT INTO coordination_effect_receipts(rowid,${names}) VALUES(NEW.rowid,${newValues.join(",")});
      DELETE FROM coordination_effect_queue WHERE outbox_id=NEW.outbox_id;
    END;`);
}

function initializePartitions(db) {
  db.run(`CREATE TABLE IF NOT EXISTS outbox_routes(seq INTEGER PRIMARY KEY AUTOINCREMENT,
    outbox_id TEXT NOT NULL UNIQUE,session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,bucket INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS outbox_routes_session ON outbox_routes(session_id);
    CREATE TABLE IF NOT EXISTS outbox_copy_cursor(last_row INTEGER NOT NULL);
    INSERT INTO outbox_copy_cursor SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM outbox_copy_cursor);`);
  for (const table of tables) {
    db.run(`CREATE TABLE IF NOT EXISTS ${table}(
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
      topic TEXT NOT NULL,session_id TEXT,revision INTEGER,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,published_at TEXT);
      CREATE INDEX IF NOT EXISTS ${table}_topic ON ${table}(topic,status,outbox_id);
      CREATE INDEX IF NOT EXISTS ${table}_ready ON ${table}(created_at,outbox_id) WHERE status='pending';`);
  }
  db.run(`CREATE TABLE IF NOT EXISTS child_delivery_interruptions(
      operation_id TEXT NOT NULL,effect_id TEXT NOT NULL REFERENCES coordination_effect_queue(outbox_id) ON DELETE CASCADE,
      last_error TEXT, PRIMARY KEY(operation_id,effect_id));
    CREATE INDEX IF NOT EXISTS child_interruption_effect ON child_delivery_interruptions(effect_id);
    CREATE TRIGGER IF NOT EXISTS child_interruption_insert AFTER INSERT ON coordination_effect_queue
    WHEN NEW.event_type='child.delivery' AND json_extract(NEW.payload_json,'$.phase')='unknown' BEGIN
      INSERT INTO child_delivery_interruptions VALUES(json_extract(NEW.payload_json,'$.input.operationId'),NEW.outbox_id,NEW.last_error);
    END;
    CREATE TRIGGER IF NOT EXISTS child_interruption_update AFTER UPDATE ON coordination_effect_queue
    WHEN NEW.event_type='child.delivery' BEGIN
      DELETE FROM child_delivery_interruptions WHERE effect_id=OLD.outbox_id;
      INSERT INTO child_delivery_interruptions SELECT json_extract(NEW.payload_json,'$.input.operationId'),NEW.outbox_id,NEW.last_error
        WHERE json_extract(NEW.payload_json,'$.phase')='unknown';
    END;`);
  // If the host is interrupted before cutover, an older writer can still
  // update the source. Invalidate copied rows and rewind only as far as needed.
  for (const [event, ref] of [["UPDATE","OLD"],["DELETE","OLD"],["INSERT","NEW"]]) {
    db.run(`CREATE TRIGGER IF NOT EXISTS outbox_copy_${event} AFTER ${event} ON event_outbox
      BEGIN
        DELETE FROM outbox_routes WHERE outbox_id=${ref}.outbox_id;
        UPDATE outbox_copy_cursor SET last_row=min(last_row,${ref}.rowid-1);
      END;`);
  }
}

function installFacade(db) {
  db.run(`CREATE VIEW event_outbox AS ${tables.map(table => `SELECT ${names},rowid AS rowid FROM ${table}`).join(" UNION ALL ")};
    CREATE TRIGGER outbox_route_insert INSTEAD OF INSERT ON event_outbox BEGIN
      INSERT INTO outbox_routes(outbox_id,session_id,bucket) VALUES(NEW.outbox_id,NEW.session_id,${bucket("NEW")});
      SELECT CASE WHEN changes()=0 THEN RAISE(IGNORE) END;
      ${tables.map(physicalInsert).join("\n")}
    END;
    CREATE TRIGGER outbox_route_delete INSTEAD OF DELETE ON event_outbox BEGIN
      DELETE FROM outbox_routes WHERE outbox_id=OLD.outbox_id;
    END;
    ${tables.map((table,i) => `CREATE TRIGGER outbox_update_${table} INSTEAD OF UPDATE ON event_outbox
      WHEN ${bucket("OLD")}=${i} BEGIN
        SELECT CASE WHEN NEW.outbox_id<>OLD.outbox_id THEN RAISE(ABORT,'immutable outbox id') END;
        UPDATE outbox_routes SET bucket=${bucket("NEW")},session_id=NEW.session_id WHERE outbox_id=OLD.outbox_id
          AND (bucket<>${bucket("NEW")} OR session_id IS NOT NEW.session_id);
        UPDATE ${table} SET ${columns.slice(1).map(k => k+"=NEW."+k).join(",")}
          WHERE outbox_id=OLD.outbox_id AND ${bucket("NEW")}=${i};
        DELETE FROM ${table} WHERE outbox_id=OLD.outbox_id AND ${bucket("NEW")}<>${i};
        ${tables.map((target,n)=>n===i ? "" : physicalInsert(target,n)).join("\n")}
      END;`).join("\n")}`);
}

export function partitionEventOutbox({db,runInTransaction,onPage}) {
  if (db.get("SELECT type FROM sqlite_master WHERE name='event_outbox'")?.type==="view") {
    installCoordinationArchive(db);
    return;
  }
  runInTransaction(() => initializePartitions(db));
  while (true) {
    const done = runInTransaction(() => {
      const {last_row:start} = db.get("SELECT last_row FROM outbox_copy_cursor");
      const end = db.get("SELECT max(rowid) AS n FROM (SELECT rowid FROM event_outbox WHERE rowid>? ORDER BY rowid LIMIT 512)",[start]).n;
      if (end == null) {
        // Keep waits while replacing their FK target. Deleting the old table
        // with the old FK still installed would silently discard subscriptions.
        const waits = db.get("SELECT 1 FROM sqlite_master WHERE name='coordination_waits'");
        if (waits) db.run("CREATE TEMP TABLE saved_coord_waits AS SELECT * FROM coordination_waits; DROP TABLE coordination_waits");
        db.run("DROP TABLE event_outbox; DROP TABLE outbox_copy_cursor");
        installFacade(db);
        installCoordinationArchive(db);
        db.run(`CREATE TABLE coordination_waits(effect_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
          owner TEXT NOT NULL,condition TEXT NOT NULL,subject TEXT NOT NULL,resource TEXT NOT NULL)`);
        if (waits) db.run("INSERT INTO coordination_waits SELECT * FROM saved_coord_waits; DROP TABLE saved_coord_waits");
        return true;
      }
      db.run(`INSERT INTO outbox_routes(seq,outbox_id,session_id,bucket)
        SELECT rowid,outbox_id,session_id,${bucket("")} FROM event_outbox WHERE rowid>? AND rowid<=? ON CONFLICT(outbox_id) DO NOTHING`,[start,end]);
      for (const [i,table] of tables.entries()) {
        db.run(`INSERT INTO ${table}(rowid,${names})
          SELECT e.rowid,${columns.map(k=>"e."+k).join(",")} FROM event_outbox e
          JOIN outbox_routes r ON r.seq=e.rowid WHERE e.rowid>? AND e.rowid<=? AND r.bucket=? ON CONFLICT(outbox_id) DO NOTHING`,[start,end,i]);
      }
      db.run("UPDATE outbox_copy_cursor SET last_row=?",[end]);
      return false;
    });
    if (done) return;
    onPage?.();
  }
}

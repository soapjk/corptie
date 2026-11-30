import assert from "node:assert/strict";
import test from "node:test";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { partitionEventOutbox } from "../src/store/migrations/partitionEventOutbox.mjs";

test("resumable outbox cutover preserves cursors, waits, interruption evidence and stable identities", () => {
  const db = new NativeDatabase(":memory:");
  const runInTransaction = work => {
    db.run("BEGIN IMMEDIATE");
    try { const value=work(); db.run("COMMIT"); return value; }
    catch(error) { db.run("ROLLBACK"); throw error; }
  };
  try {
    db.run(`PRAGMA foreign_keys=ON;
      CREATE TABLE sessions(id TEXT PRIMARY KEY);
      CREATE TABLE event_outbox(outbox_id TEXT PRIMARY KEY,topic TEXT,session_id TEXT,revision INTEGER,
        event_type TEXT,payload_json TEXT,status TEXT,attempt_count INTEGER,last_error TEXT,created_at TEXT,published_at TEXT);
      CREATE TABLE coordination_waits(effect_id TEXT PRIMARY KEY REFERENCES event_outbox(outbox_id) ON DELETE CASCADE,
        owner TEXT,condition TEXT,subject TEXT,resource TEXT);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<530)
      INSERT INTO event_outbox SELECT i,'coordination-effects:v1',NULL,NULL,'queue.wake','{}','published',1,NULL,'now','now' FROM n;
      UPDATE event_outbox SET event_type='child.delivery',status='failed',last_error='lost',
        payload_json='{"phase":"unknown","input":{"operationId":"op"}}' WHERE rowid=7;
      UPDATE event_outbox SET topic='product-events',status='pending' WHERE rowid=11;
      UPDATE event_outbox SET status='pending',payload_json='{"phase":"waiting"}' WHERE rowid=16;
      INSERT INTO coordination_waits VALUES('16','op','session_idle','s','');`);
    assert.throws(() => partitionEventOutbox({db,runInTransaction,onPage(){throw Error("interrupt");}}),/interrupt/);
    db.run("UPDATE event_outbox SET attempt_count=4 WHERE rowid IN (100,200)");
    partitionEventOutbox({db,runInTransaction});
    assert.equal(db.get("SELECT count(*) n FROM event_outbox").n,530);
    assert.equal(db.get("SELECT sum(attempt_count) n FROM event_outbox WHERE rowid IN (100,200)").n,8);
    assert.equal(db.get("SELECT rowid FROM product_event_outbox").rowid,11);
    assert.equal(db.get("SELECT owner FROM coordination_waits").owner,"op");
    assert.equal(db.get("SELECT last_error FROM child_delivery_interruptions WHERE operation_id='op'").last_error,"lost");
    db.run("UPDATE event_outbox SET status='published',payload_json=json_set(payload_json,'$.phase','completed') WHERE outbox_id='7'");
    assert.equal(db.get("SELECT count(*) n FROM child_delivery_interruptions").n,0);
    assert.equal(db.get("SELECT rowid FROM coordination_effect_receipts WHERE outbox_id='7'").rowid,7);
    db.run("UPDATE event_outbox SET status='pending',payload_json=json_set(payload_json,'$.phase','pending') WHERE outbox_id='7'");
    assert.equal(db.get("SELECT rowid FROM coordination_effect_queue WHERE outbox_id='7'").rowid,7);
    assert.throws(() => db.run("INSERT INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at) VALUES('7','new','t','{}','now')"),/UNIQUE/);
    assert.deepEqual(db.all("PRAGMA foreign_key_check"),[]);
  } finally { db.close(); }
});

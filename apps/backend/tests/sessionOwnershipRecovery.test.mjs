import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { replayRecoveryAdditions, createSessionRecoveryCheckpoint, restoreSessionRecoveryCheckpoint } from '../../../scripts/maintenance/sessionOwnershipRecovery.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE messages(id TEXT PRIMARY KEY,body TEXT); INSERT INTO messages VALUES('old','original')");
  return db;
}

test('additive rehearsal preserves new IDs and bytes and is repeatable', () => {
  const baseline = fixture(), current = fixture(), destination = fixture();
  try {
    current.exec("INSERT INTO messages VALUES('new','reply and attachment references')");
    const input = { baseline, current, destination, tables: ['messages'] };
    assert.equal(replayRecoveryAdditions(input).inserted, 1);
    assert.equal(replayRecoveryAdditions(input).inserted, 0);
    assert.equal(destination.prepare("SELECT body FROM messages WHERE id='new'").get().body, 'reply and attachment references');
  } finally { baseline.close(); current.close(); destination.close(); }
});

test('unsupported updates fail before changing restored data', () => {
  const baseline = fixture(), current = fixture(), destination = fixture();
  try {
    current.exec("UPDATE messages SET body='changed' WHERE id='old'");
    assert.throws(() => replayRecoveryAdditions({ baseline, current, destination, tables: ['messages'] }), /UPDATE_DELETE_ADAPTER_REQUIRED/);
    assert.equal(destination.prepare('SELECT body FROM messages').get().body, 'original');
  } finally { baseline.close(); current.close(); destination.close(); }
});

test('additive recovery retains the exact session item cursor and rejects collisions', () => {
  const baseline = fixture(), current = fixture(), destination = fixture();
  try {
    for (const db of [baseline,current,destination]) db.exec('CREATE TABLE session_items(id TEXT PRIMARY KEY)');
    current.exec("INSERT INTO session_items(rowid,id) VALUES(47,'one')");
    const input = { baseline,current,destination,tables:['session_items'] };
    assert.equal(replayRecoveryAdditions(input).inserted,1);
    assert.equal(destination.prepare('SELECT rowid FROM session_items').get().rowid,47);
    current.exec("INSERT INTO session_items(rowid,id) VALUES(80,'next')");
    destination.exec("INSERT INTO session_items(rowid,id) VALUES(80,'different')");
    assert.throws(()=>replayRecoveryAdditions(input),/UNIQUE constraint/);
    assert.equal(destination.prepare('SELECT id FROM session_items WHERE rowid=80').get().id,'different');
  } finally { baseline.close(); current.close(); destination.close(); }
});

test('full forward checkpoint retains updates, deletes, sparse item rowids and schema evolution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ownership-recovery-'));
  const db = fixture();
  try {
    // Measurement metadata tables exist in real databases.
    db.exec(`CREATE TABLE logical_sessions(id TEXT); CREATE TABLE sessions(id TEXT);
      CREATE TABLE session_items(id TEXT); CREATE TABLE session_events(id TEXT);
      INSERT INTO session_items(rowid,id) VALUES(17,'item'),(3001,'next');
      ALTER TABLE messages ADD COLUMN revision INTEGER DEFAULT 1;
      UPDATE messages SET body='edited',revision=2;
      INSERT INTO messages VALUES('deleted','remove me',1);
      DELETE FROM messages WHERE id='deleted';
      CREATE TABLE new_resources(id TEXT PRIMARY KEY,hash TEXT);
      INSERT INTO new_resources VALUES('resource','original-hash');`);
    const checkpointPath = join(root, 'checkpoint.sqlite');
    const receipt = await createSessionRecoveryCheckpoint(db, checkpointPath);
    await assert.rejects(createSessionRecoveryCheckpoint(db, checkpointPath), /DESTINATION_MUST_BE_NEW/);
    const destination = join(root, 'restored.sqlite');
    await restoreSessionRecoveryCheckpoint({ checkpointPath, destination, expectedFingerprint: receipt.fingerprint });
    const restored = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.equal(restored.prepare('SELECT body FROM messages').get().body, 'edited');
      assert.equal(restored.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
      assert.equal(restored.prepare('SELECT hash FROM new_resources').get().hash, 'original-hash');
      assert.deepEqual(restored.prepare('SELECT rowid FROM session_items ORDER BY rowid').all().map(r=>r.rowid),[17,3001]);
    } finally { restored.close(); }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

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

for (const target of ['current', 'destination']) {
  for (const sql of [
    'CREATE INDEX messages_body ON messages(body)',
    "CREATE TRIGGER rewrite_reply AFTER INSERT ON messages BEGIN UPDATE messages SET body='rewritten' WHERE id=new.id; END",
    'CREATE VIEW message_bodies AS SELECT body FROM messages',
  ]) {
    test(`additive recovery rejects ${target} schema drift: ${sql.split(' ')[1]}`, () => {
      const baseline = fixture(), current = fixture(), destination = fixture();
      try {
        current.exec("INSERT INTO messages VALUES('new','must survive unchanged')");
        (target === 'current' ? current : destination).exec(sql);
        assert.throws(() => replayRecoveryAdditions({ baseline, current, destination, tables: ['messages'] }),
          /RECOVERY_SCHEMA_ADAPTER_REQUIRED/);
        assert.deepEqual(destination.prepare('SELECT id,body FROM messages').all().map(row => ({ ...row })),
          [{ id: 'old', body: 'original' }]);
      } finally { baseline.close(); current.close(); destination.close(); }
    });
  }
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

test('full forward checkpoint retains updates, deletes and schema evolution', () => {
  const root = mkdtempSync(join(tmpdir(), 'ownership-recovery-'));
  const db = fixture();
  try {
    // Measurement metadata tables exist in real databases.
    db.exec(`CREATE TABLE logical_sessions(id TEXT); CREATE TABLE sessions(id TEXT);
      CREATE TABLE session_items(id TEXT); CREATE TABLE session_events(id TEXT);
      ALTER TABLE messages ADD COLUMN revision INTEGER DEFAULT 1;
      UPDATE messages SET body='edited',revision=2;
      INSERT INTO messages VALUES('deleted','remove me',1);
      DELETE FROM messages WHERE id='deleted';
      CREATE TABLE new_resources(id TEXT PRIMARY KEY,hash TEXT);
      INSERT INTO new_resources VALUES('resource','original-hash');`);
    const checkpointPath = join(root, 'checkpoint.sqlite');
    const receipt = createSessionRecoveryCheckpoint(db, checkpointPath);
    const destination = join(root, 'restored.sqlite');
    restoreSessionRecoveryCheckpoint({ checkpointPath, destination, expectedFingerprint: receipt.fingerprint });
    const restored = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.equal(restored.prepare('SELECT body FROM messages').get().body, 'edited');
      assert.equal(restored.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
      assert.equal(restored.prepare('SELECT hash FROM new_resources').get().hash, 'original-hash');
    } finally { restored.close(); }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

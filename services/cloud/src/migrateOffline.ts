import { DatabaseSync } from "node:sqlite";
import { checkCloudDatabase, CLOUD_SCHEMA_VERSION, openCloudDatabase } from "./database.js";

// Only run on a private copy of a stopped database. The live file and its WAL
// are never opened by this routine. No account data is printed on failure.
export function migrateOffline(copy: string): void {
  const before = new DatabaseSync(copy, { readOnly: true });
  const version = (db: DatabaseSync) => Number(db.prepare(
    "SELECT max(version) AS version FROM cloud_schema_migrations"
  ).get()?.version);
  const snapshot = (db: DatabaseSync) => JSON.stringify(db.prepare(`
    SELECT id, account_id, public_key, auth_epoch, auth_source, authorization_session_id, revoked_at
    FROM cloud_devices ORDER BY id
  `).all());
  let devices: string;
  let accounts: string;
  let previous: number;
  try {
    previous = version(before);
    if (previous < 3 || previous > CLOUD_SCHEMA_VERSION ||
        before.prepare("SELECT count(*) AS n FROM cloud_schema_migrations").get()?.n !== previous) {
      throw Error("Unexpected source schema");
    }
    devices = snapshot(before);
    accounts = JSON.stringify(before.prepare('SELECT id FROM "user" ORDER BY id').all());
  } finally { before.close(); }
  const db = openCloudDatabase(copy);
  try {
    checkCloudDatabase(db);
    if (version(db) !== CLOUD_SCHEMA_VERSION || snapshot(db) !== devices ||
        JSON.stringify(db.prepare('SELECT id FROM "user" ORDER BY id').all()) !== accounts ||
        db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
        db.prepare("PRAGMA foreign_key_check").get() ||
        !db.prepare("SELECT 1 FROM pragma_index_list('cloud_devices') WHERE name='idx_cloud_devices_active_authorization_session' AND \"unique\"=1").get()) {
      throw Error("Migrated database failed validation");
    }
    if (previous < 6 && db.prepare(`
      SELECT 1 FROM native_upgrades u LEFT JOIN cloud_devices d ON d.id = u.device_id
      WHERE d.id IS NULL OR d.account_id <> u.account_id OR d.revoked_at IS NOT NULL
        OR d.authorization_session_id IS NOT u.login_session
    `).get()) throw Error("Invalid one-time authorization");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw Error("Failed to consolidate the database copy");
    }
  } finally { db.close(); }
}

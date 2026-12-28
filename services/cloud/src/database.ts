import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { betterAuthSchemaV1 } from "./authSchema.js";

const applicationMigration = `
CREATE TABLE IF NOT EXISTS cloud_schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('mac', 'mobile')),
  display_name TEXT NOT NULL,
  public_key_algorithm TEXT NOT NULL CHECK (public_key_algorithm = 'X25519'),
  public_key TEXT NOT NULL,
  auth_source TEXT NOT NULL CHECK (auth_source IN ('cloud_account', 'legacy_lan')),
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE(account_id, public_key)
);

CREATE INDEX IF NOT EXISTS idx_cloud_devices_account_active
  ON cloud_devices(account_id, revoked_at, kind, updated_at DESC);

CREATE TABLE IF NOT EXISTS cloud_account_security_state (
  account_id TEXT PRIMARY KEY,
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch > 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_revocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  device_id TEXT,
  reason TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL,
  revoked_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_revocations_account
  ON cloud_revocations(account_id, id DESC);

CREATE TABLE IF NOT EXISTS cloud_invitations (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  max_uses INTEGER NOT NULL CHECK (max_uses > 0),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0 AND use_count <= max_uses),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS cloud_invitation_redemptions (
  id TEXT PRIMARY KEY,
  invitation_id TEXT NOT NULL REFERENCES cloud_invitations(id) ON DELETE CASCADE,
  normalized_email TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'released')),
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_invitation_redemptions_pending
  ON cloud_invitation_redemptions(state, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_invitation_redemptions_email_active
  ON cloud_invitation_redemptions(normalized_email)
  WHERE state IN ('pending', 'complete');

CREATE TABLE IF NOT EXISTS cloud_mail_capture (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('email_verification', 'password_reset')),
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

const applicationMigrationV2 = `
ALTER TABLE cloud_devices ADD COLUMN authorization_session_id TEXT;
CREATE UNIQUE INDEX idx_cloud_devices_active_authorization_session
  ON cloud_devices(authorization_session_id)
  WHERE revoked_at IS NULL AND authorization_session_id IS NOT NULL;
`;

const applicationMigrationV3 = `
CREATE TABLE cloud_account_avatars (
  account_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  jpeg BLOB NOT NULL CHECK (length(jpeg) BETWEEN 1 AND 45000),
  updated_at TEXT NOT NULL
);
ALTER TABLE cloud_devices ADD COLUMN form_factor TEXT CHECK (form_factor IN ('phone', 'tablet'));
`;

// Mobile artwork is determined entirely by the existing form factor.
const applicationMigrationV4 = `
ALTER TABLE cloud_devices ADD COLUMN mac_icon TEXT CHECK (mac_icon IS NULL OR kind = 'mac');
`;

// SQLite cannot alter a CHECK constraint. Rebuild inside applyMigration's transaction.
const applicationMigrationV5 = `
ALTER TABLE cloud_devices RENAME TO cloud_devices_v4;
CREATE TABLE cloud_devices (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('mac', 'mobile', 'windows')),
  display_name TEXT NOT NULL,
  public_key_algorithm TEXT NOT NULL CHECK (public_key_algorithm = 'X25519'),
  public_key TEXT NOT NULL,
  auth_source TEXT NOT NULL CHECK (auth_source IN ('cloud_account', 'legacy_lan')),
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch > 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  revoked_at TEXT, authorization_session_id TEXT,
  form_factor TEXT CHECK (form_factor IN ('phone', 'tablet')),
  mac_icon TEXT CHECK (mac_icon IS NULL OR kind = 'mac'),
  UNIQUE(account_id, public_key)
);
INSERT INTO cloud_devices SELECT id, account_id, kind, display_name, public_key_algorithm,
  public_key, auth_source, auth_epoch, created_at, updated_at, last_seen_at, revoked_at,
  authorization_session_id, form_factor, mac_icon FROM cloud_devices_v4;
DROP TABLE cloud_devices_v4;
CREATE INDEX idx_cloud_devices_account_active
  ON cloud_devices(account_id, revoked_at, kind, updated_at DESC);
CREATE UNIQUE INDEX idx_cloud_devices_active_authorization_session
  ON cloud_devices(authorization_session_id)
  WHERE revoked_at IS NULL AND authorization_session_id IS NOT NULL;
`;

// Browser sessions never own native grants. A device binds to its current grant
// through cloud_devices.authorization_session_id, including after a key renewal.
const applicationMigrationV6 = `
CREATE TABLE native_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  login_session TEXT NOT NULL,
  thumbprint TEXT NOT NULL,
  refresh_hash TEXT UNIQUE,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  refreshed_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  revoked_ms INTEGER,
  reason TEXT
);
CREATE INDEX native_login_session ON native_grants(login_session);
CREATE INDEX native_account ON native_grants(account_id);
CREATE TABLE native_access (
  digest TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES native_grants(id) ON DELETE CASCADE,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX native_access_expiry ON native_access(expires_ms);
CREATE INDEX native_access_grant ON native_access(grant_id);
CREATE TABLE native_proofs (
  digest TEXT PRIMARY KEY,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX native_proof_expiry ON native_proofs(expires_ms);
-- Only live, bound authorizations are candidates for one-time proof of possession.
CREATE TABLE native_upgrades (
  digest TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL, device_id TEXT NOT NULL,
  login_session TEXT NOT NULL, expires_at TEXT NOT NULL, scopes TEXT NOT NULL, resources TEXT
);
INSERT INTO native_upgrades
SELECT t.token,t.userId,t.clientId,d.id,t.sessionId,t.expiresAt,t.scopes,t.resources
FROM oauthRefreshToken t JOIN cloud_devices d
 ON d.authorization_session_id=t.sessionId AND d.account_id=t.userId
JOIN session s ON s.id=t.sessionId AND s.userId=t.userId
WHERE t.clientId IN ('corptie-ios','corptie-macos') AND t.revoked IS NULL
 AND t.expiresAt > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND d.revoked_at IS NULL;
UPDATE oauthRefreshToken SET revoked=coalesce(revoked,strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 rotationReplayResponse=NULL, rotationReplayExpiresAt=NULL
 WHERE clientId IN ('corptie-ios','corptie-macos');
`;

// Platform labels are display metadata. Relay permissions are derived from
// the bound native grant, including after transfer, without a second ACL.
const applicationMigrationV7 = `
ALTER TABLE cloud_devices RENAME TO cloud_devices_v6;
CREATE TABLE cloud_devices (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 48),
  display_name TEXT NOT NULL,
  public_key_algorithm TEXT NOT NULL CHECK (public_key_algorithm = 'X25519'),
  public_key TEXT NOT NULL,
  auth_source TEXT NOT NULL CHECK (auth_source IN ('cloud_account', 'legacy_lan')),
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch > 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  revoked_at TEXT, authorization_session_id TEXT,
  form_factor TEXT CHECK (form_factor IN ('phone', 'tablet')),
  device_icon TEXT CHECK (device_icon IS NULL OR length(device_icon) BETWEEN 1 AND 48),
  UNIQUE(account_id, public_key)
);
INSERT INTO cloud_devices SELECT id, account_id, kind, display_name, public_key_algorithm,
  public_key, auth_source, auth_epoch, created_at, updated_at, last_seen_at, revoked_at,
  authorization_session_id, form_factor, mac_icon FROM cloud_devices_v6;
DROP TABLE cloud_devices_v6;
CREATE INDEX idx_cloud_devices_account_active
  ON cloud_devices(account_id, revoked_at, kind, updated_at DESC);
CREATE UNIQUE INDEX idx_cloud_devices_active_authorization_session
  ON cloud_devices(authorization_session_id)
  WHERE revoked_at IS NULL AND authorization_session_id IS NOT NULL;
`;

export const CLOUD_SCHEMA_VERSION = 7;

export function openCloudDatabase(databasePath: string): DatabaseSync {
  if (databasePath !== ":memory:") {
    const absolutePath = resolve(databasePath);
    mkdirSync(dirname(absolutePath), { recursive: true, mode: 0o700 });
  }

  const database = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA synchronous = FULL");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec(betterAuthSchemaV1);
  database.exec(applicationMigration);
  database.prepare(`
    INSERT OR IGNORE INTO cloud_schema_migrations(version, applied_at)
    VALUES (1, ?)
  `).run(new Date().toISOString());
  applyMigration(database, 2, applicationMigrationV2);
  applyMigration(database, 3, applicationMigrationV3);
  applyMigration(database, 4, applicationMigrationV4);
  applyMigration(database, 5, applicationMigrationV5);
  applyMigration(database, 6, applicationMigrationV6);
  applyMigration(database, CLOUD_SCHEMA_VERSION, applicationMigrationV7);
  return database;
}

function applyMigration(database: DatabaseSync, version: number, sql: string): void {
  const applied = database.prepare(
    "SELECT 1 FROM cloud_schema_migrations WHERE version = ?"
  ).get(version);
  if (applied) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(sql);
    database.prepare(`
      INSERT INTO cloud_schema_migrations(version, applied_at)
      VALUES (?, ?)
    `).run(version, new Date().toISOString());
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function checkCloudDatabase(database: DatabaseSync): void {
  const result = database.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
  if (result?.quick_check !== "ok") {
    throw new Error("SQLite quick_check failed");
  }
  const requiredTables = ["user", "session", "account", "jwks", "oauthClient", "oauthResource", "cloud_devices", "cloud_account_avatars", "native_grants", "native_access", "native_proofs", "native_upgrades"];
  const rows = database.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN (${requiredTables.map(() => "?").join(", ")})
  `).all(...requiredTables) as unknown as Array<{ name: string }>;
  const present = new Set(rows.map((row) => row.name));
  const missing = requiredTables.filter((name) => !present.has(name));
  if (missing.length > 0) throw new Error(`Database schema is missing required tables: ${missing.join(", ")}`);
}

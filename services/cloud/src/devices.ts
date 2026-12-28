import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { nativeClient, type RelayAccess } from "./oauthClients.js";
import { z } from "zod";

const publicKey = z.string().min(40).max(256).regex(/^[A-Za-z0-9+/]+={0,2}$/);
const macIcons = ["mac", "mac-mini", "mac-studio", "mac-pro", "imac", "macbook", "macbook-air", "macbook-pro", "macbook-neo"] as const;
const deviceIcon = z.string().regex(/^[a-z][a-z0-9._-]{0,47}$/);

export const registerDeviceInputSchema = z.object({
  id: z.uuid(),
  kind: z.string().regex(/^[a-z][a-z0-9._-]{0,47}$/),
  formFactor: z.enum(["phone", "tablet"]).optional(),
  deviceIcon: deviceIcon.optional().catch(undefined),
  displayName: z.string().trim().min(1).max(80),
  publicKeyAlgorithm: z.literal("X25519"),
  publicKey: publicKey
});

export interface CloudDevice {
  id: string;
  accountId: string;
  relay: RelayAccess;
  kind: RegisterDeviceInput["kind"];
  formFactor?: "phone" | "tablet";
  deviceIcon?: z.infer<typeof deviceIcon>;
  displayName: string;
  publicKeyAlgorithm: "X25519";
  publicKey: string;
  authSource: "cloud_account" | "legacy_lan";
  authEpoch: number;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export type RegisterDeviceInput = z.infer<typeof registerDeviceInputSchema>;

export const deviceRequestSchema = registerDeviceInputSchema.extend({
  renewal: z.discriminatedUnion("step", [
    z.object({ step: z.literal("begin") }),
    z.object({ step: z.literal("finish"), challengeId: z.uuid(), proof: z.string().length(44) })
  ]).optional()
});

interface PendingRenewal {
  accountId: string;
  deviceId: string;
  publicKey: string;
  previousSession: string | null;
  nextSession: string;
  expiresAt: number;
  expected: Buffer;
}

const selectDevice = `SELECT d.*, (
  SELECT g.client_id FROM native_grants g
  JOIN oauthClient c ON c.clientId = g.client_id AND c.disabled = 0
  WHERE instr(' ' || g.scopes || ' ', ' connections:write ') > 0
    AND g.id = d.authorization_session_id AND g.account_id = d.account_id
    AND g.revoked_ms IS NULL AND g.expires_ms > unixepoch('subsec') * 1000
) AS client_id FROM cloud_devices d`;

interface DeviceRow {
  client_id: string | null;
  id: string;
  account_id: string;
  kind: RegisterDeviceInput["kind"];
  form_factor: "phone" | "tablet" | null;
  device_icon: string | null;
  display_name: string;
  public_key_algorithm: "X25519";
  public_key: string;
  auth_source: "cloud_account" | "legacy_lan";
  auth_epoch: number;
  created_at: string;
  updated_at: string;
  last_seen_at: string;
  revoked_at: string | null;
  authorization_session_id: string | null;
}

function mapDevice(row: DeviceRow): CloudDevice {
  const icon = row.kind === "windows" ? "windows" : row.device_icon ??
    (row.form_factor === "phone" ? "iphone" : row.form_factor === "tablet" ? "ipad" : null);
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    relay: row.revoked_at || row.auth_source !== "cloud_account" ? {} : nativeClient(row.client_id)?.relay ?? {},
    ...(row.kind === "mobile" && row.form_factor ? { formFactor: row.form_factor } : {}),
    ...(icon && !row.revoked_at && { deviceIcon: icon }),
    displayName: row.display_name,
    publicKeyAlgorithm: row.public_key_algorithm,
    publicKey: row.public_key,
    authSource: row.auth_source,
    authEpoch: row.auth_epoch,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at
  };
}

export class DeviceConflictError extends Error {
  readonly code = "DEVICE_CONFLICT";
}

export class DeviceSessionBoundError extends DeviceConflictError {}

export class DeviceNotFoundError extends Error {
  readonly code = "DEVICE_NOT_FOUND";
}

export class CloudDeviceService {
  private readonly renewals = new Map<string, PendingRenewal>();

  constructor(
    private readonly database: DatabaseSync,
    private readonly now: () => Date = () => new Date()
  ) {}

  register(accountId: string, authorizationSessionId: string, uncheckedInput: RegisterDeviceInput): CloudDevice {
    const input = registerDeviceInputSchema.parse(uncheckedInput);
    if (!authorizationSessionId || authorizationSessionId.length > 255) {
      throw new DeviceConflictError("Device authorization session is invalid");
    }
    const timestamp = this.now().toISOString();
    const existing = this.database.prepare(`
      SELECT id, account_id, authorization_session_id, kind, public_key FROM cloud_devices WHERE id = ? COLLATE NOCASE
    `).get(input.id) as
      | Pick<DeviceRow, "id" | "account_id" | "authorization_session_id" | "kind" | "public_key">
      | undefined;
    if (existing && existing.account_id !== accountId) {
      throw new DeviceConflictError("Device identifier is already registered to another account");
    }
    if (existing?.authorization_session_id && existing.authorization_session_id !== authorizationSessionId) {
      throw new DeviceConflictError("Device is bound to another authorization session");
    }
    if (existing && existing.public_key !== input.publicKey) {
      throw new DeviceConflictError("Device registration does not match its original identity");
    }
    if (!existing && this.database.prepare(
      "SELECT 1 FROM cloud_devices WHERE account_id = ? AND public_key = ?"
    ).get(accountId, input.publicKey)) {
      throw new DeviceConflictError("This device key is already registered to this account");
    }
    const storedId = existing?.id ?? input.id.toLowerCase();
    if (this.hasActiveDeviceForSession(authorizationSessionId, storedId)) {
      throw new DeviceSessionBoundError("Sign in again to register a different device");
    }

    const formFactor = input.kind !== "mobile" ? null : input.deviceIcon === "iphone" ? "phone"
      : input.deviceIcon === "ipad" ? "tablet" : input.formFactor ?? null;
    const icon = input.kind === "mac" ? macIcons.find(icon => icon === input.deviceIcon)
      : input.kind === "mobile" ? undefined : input.deviceIcon;
    this.ensureAccountState(accountId, timestamp);
    this.database.prepare(`
      INSERT INTO cloud_devices(
        id, account_id, kind, display_name, public_key_algorithm, public_key,
        auth_source, auth_epoch, created_at, updated_at, last_seen_at, revoked_at,
        authorization_session_id, form_factor, device_icon
      ) VALUES (?, ?, ?, ?, ?, ?, 'cloud_account', 1, ?, ?, ?, NULL, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        form_factor = CASE WHEN excluded.kind != cloud_devices.kind THEN excluded.form_factor ELSE COALESCE(excluded.form_factor, cloud_devices.form_factor) END,
        device_icon = CASE WHEN excluded.kind != cloud_devices.kind THEN excluded.device_icon
          ELSE COALESCE(NULLIF(excluded.device_icon, 'mac'), cloud_devices.device_icon, excluded.device_icon) END,
        display_name = excluded.display_name,
        authorization_session_id = excluded.authorization_session_id,
        updated_at = excluded.updated_at,
        last_seen_at = excluded.last_seen_at
      WHERE cloud_devices.account_id = excluded.account_id
        AND cloud_devices.revoked_at IS NULL
    `).run(
      storedId,
      accountId,
      input.kind,
      input.displayName,
      input.publicKeyAlgorithm,
      input.publicKey,
      timestamp,
      timestamp,
      timestamp,
      authorizationSessionId,
      formFactor,
      icon ?? null
    );

    const device = this.getForAccount(accountId, storedId);
    if (!device || device.revokedAt) {
      throw new DeviceConflictError("A revoked device identifier cannot be registered again");
    }
    return device;
  }

  hasActiveDeviceForSession(authorizationSessionId: string, excludingId = ""): boolean {
    return Boolean(this.database.prepare(`
      SELECT 1 FROM cloud_devices
      WHERE (authorization_session_id = ? OR authorization_session_id IN
        (SELECT id FROM native_grants WHERE login_session = ? AND revoked_ms IS NULL))
        AND revoked_at IS NULL AND id <> ? COLLATE NOCASE
    `).get(authorizationSessionId, authorizationSessionId, excludingId));
  }

  // Only an interactive login may request a change of session. A normal
  // registration (including background retries) never transfers a binding.
  renew(accountId: string, sessionId: string, request: z.infer<typeof deviceRequestSchema>, onTransfer?: () => void) {
    const input = deviceRequestSchema.parse(request);
    const step = input.renewal;
    const row = this.database.prepare(`
      ${selectDevice} WHERE account_id = ? AND id = ? COLLATE NOCASE AND revoked_at IS NULL
    `).get(accountId, input.id) as DeviceRow | undefined;
    if (!step || !sessionId || sessionId.length > 255 || !row
        || row.public_key !== input.publicKey || row.auth_source !== "cloud_account") {
      throw new DeviceConflictError("Device cannot be renewed");
    }
    if (step.step === "begin" && row.authorization_session_id === sessionId) {
      return { device: mapDevice(row), transferred: false };
    }
    const now = this.now();
    if (step.step === "begin") {
      const challengeId = randomUUID();
      const ephemeral = generateKeyPairSync("x25519");
      const key = Buffer.from(row.public_key, "base64");
      if (key.length !== 32) throw new DeviceConflictError("Invalid device public key");
      let shared: Buffer;
      try {
        const peer = createPublicKey({
          format: "jwk", key: { kty: "OKP", crv: "X25519", x: key.toString("base64url") }
        });
        shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: peer });
      } catch {
        throw new DeviceConflictError("Invalid device public key");
      }
      const info = "corptie-cloud-renewal-v1\n" + row.id.toLowerCase();
      const expected = Buffer.from(hkdfSync("sha256", shared, challengeId, info, 32));
      for (const [id, item] of this.renewals) {
        if (item.expiresAt <= now.getTime() || this.renewals.size >= 256) this.renewals.delete(id);
      }
      this.renewals.set(challengeId, {
        accountId, deviceId: row.id, publicKey: row.public_key, previousSession: row.authorization_session_id,
        nextSession: sessionId, expiresAt: now.getTime() + 60_000, expected
      });
      const publicKey = Buffer.from(ephemeral.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
      return { challenge: { challengeId, publicKey } };
    }

    const pending = this.renewals.get(step.challengeId);
    this.renewals.delete(step.challengeId);
    const proof = Buffer.from(step.proof, "base64");
    if (!pending || pending.expiresAt <= now.getTime() || pending.accountId !== accountId
        || pending.deviceId !== row.id || pending.publicKey !== row.public_key
        || pending.previousSession !== row.authorization_session_id || pending.nextSession !== sessionId
        || proof.length !== pending.expected.length || !timingSafeEqual(proof, pending.expected)) {
      throw new DeviceConflictError("Device renewal proof is invalid or expired");
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.database.prepare(`
        UPDATE cloud_devices SET authorization_session_id = ?, updated_at = ?, last_seen_at = ?
        WHERE id = ? AND account_id = ? AND authorization_session_id IS ? AND revoked_at IS NULL
          AND public_key = ? AND kind = ?
          AND NOT EXISTS (SELECT 1 FROM cloud_devices WHERE authorization_session_id = ? AND revoked_at IS NULL)
      `).run(sessionId, now.toISOString(), now.toISOString(), row.id, accountId,
        pending.previousSession, pending.publicKey, row.kind, sessionId);
      if (changed.changes !== 1) throw new DeviceConflictError("Device authorization changed");
      onTransfer?.();
      if (pending.previousSession) this.revokeAuthorizationSession(accountId, pending.previousSession, now.toISOString());
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return { device: this.getForAccount(accountId, row.id)!, transferred: true };
  }

  activeGrantExpiry(id: string): number {
    return Number(this.database.prepare("SELECT expires_ms FROM native_grants WHERE id=? AND revoked_ms IS NULL")
      .get(id)?.expires_ms ?? 0);
  }

  listForAccount(accountId: string): CloudDevice[] {
    return (this.database.prepare(`
      ${selectDevice}
      WHERE account_id = ?
      ORDER BY revoked_at IS NOT NULL, kind, updated_at DESC, id
    `).all(accountId) as unknown as DeviceRow[]).map(mapDevice);
  }

  getForAccount(accountId: string, deviceId: string): CloudDevice | null {
    const row = this.database.prepare(
      `${selectDevice} WHERE account_id = ? AND id = ? COLLATE NOCASE`
    ).get(accountId, deviceId) as DeviceRow | undefined;
    return row ? mapDevice(row) : null;
  }

  getAuthorizedForAccount(accountId: string, deviceId: string, authorizationSessionId: string): CloudDevice | null {
    const row = this.database.prepare(`
      ${selectDevice}
      WHERE account_id = ? AND id = ? COLLATE NOCASE AND authorization_session_id = ?
    `).get(accountId, deviceId, authorizationSessionId) as DeviceRow | undefined;
    return row ? mapDevice(row) : null;
  }

  revokeAuthorizationDevice(accountId: string, authorizationSessionId: string): CloudDevice {
    const row = this.database.prepare(`
      SELECT id FROM cloud_devices
      WHERE account_id = ? AND authorization_session_id = ? AND revoked_at IS NULL
    `).get(accountId, authorizationSessionId) as { id: string } | undefined;
    if (!row) throw new DeviceNotFoundError("No active device is bound to this authorization session");
    return this.revokeDevice(accountId, row.id, "sign_out");
  }

  revokeDevice(accountId: string, deviceId: string, reason = "user_requested"): CloudDevice {
    const timestamp = this.now().toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getForAccount(accountId, deviceId);
      if (!current) throw new DeviceNotFoundError("Device does not exist for this account");
      if (!current.revokedAt) {
        const binding = this.database.prepare(`
          SELECT authorization_session_id FROM cloud_devices
          WHERE account_id = ? AND id = ?
        `).get(accountId, current.id) as { authorization_session_id: string | null };
        const nextEpoch = current.authEpoch + 1;
        this.database.prepare(`
          UPDATE cloud_devices
          SET revoked_at = ?, updated_at = ?, auth_epoch = ?
          WHERE account_id = ? AND id = ? AND revoked_at IS NULL
        `).run(timestamp, timestamp, nextEpoch, accountId, current.id);
        this.database.prepare(`
          INSERT INTO cloud_revocations(account_id, device_id, reason, auth_epoch, revoked_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(accountId, current.id, reason, nextEpoch, timestamp);
        if (binding.authorization_session_id) {
          this.revokeAuthorizationSession(accountId, binding.authorization_session_id, timestamp);
        }
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    const revoked = this.getForAccount(accountId, deviceId);
    if (!revoked) throw new DeviceNotFoundError("Device does not exist for this account");
    return revoked;
  }

  revokeAccount(accountId: string, reason = "password_recovery"): number {
    const timestamp = this.now().toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.ensureAccountState(accountId, timestamp);
      const state = this.database.prepare(`
        UPDATE cloud_account_security_state
        SET auth_epoch = auth_epoch + 1, updated_at = ?
        WHERE account_id = ?
        RETURNING auth_epoch
      `).get(timestamp, accountId) as { auth_epoch: number };
      this.database.prepare(`
        UPDATE cloud_devices
        SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?, auth_epoch = auth_epoch + 1
        WHERE account_id = ?
      `).run(timestamp, timestamp, accountId);
      this.database.prepare(`
        INSERT INTO cloud_revocations(account_id, device_id, reason, auth_epoch, revoked_at)
        VALUES (?, NULL, ?, ?, ?)
      `).run(accountId, reason, state.auth_epoch, timestamp);
      this.database.prepare("UPDATE native_grants SET revoked_ms=?, reason=? WHERE account_id=? AND revoked_ms IS NULL")
        .run(Date.parse(timestamp), reason, accountId);
      this.database.prepare("DELETE FROM native_upgrades WHERE account_id=?").run(accountId);
      this.database.prepare(`UPDATE oauthAccessToken SET revoked = ? WHERE userId = ? AND revoked IS NULL`)
        .run(timestamp, accountId);
      this.database.prepare(`
        UPDATE oauthRefreshToken SET revoked = COALESCE(revoked, ?), rotationReplayResponse = NULL
        WHERE userId = ? AND (revoked IS NULL OR rotationReplayResponse IS NOT NULL)
      `).run(timestamp, accountId);
      this.database.exec("COMMIT");
      return state.auth_epoch;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private ensureAccountState(accountId: string, timestamp: string): void {
    this.database.prepare(`
      INSERT OR IGNORE INTO cloud_account_security_state(account_id, auth_epoch, updated_at)
      VALUES (?, 1, ?)
    `).run(accountId, timestamp);
  }

  private revokeAuthorizationSession(accountId: string, sessionId: string, timestamp: string): void {
    this.database.prepare("UPDATE native_grants SET revoked_ms=?, reason='device_revoked' WHERE account_id=? AND id=? AND revoked_ms IS NULL")
      .run(Date.parse(timestamp), accountId, sessionId);
    this.database.prepare("DELETE FROM native_upgrades WHERE account_id=? AND login_session=?").run(accountId, sessionId);
    this.database.prepare(`
      UPDATE oauthAccessToken SET revoked = ?
      WHERE userId = ? AND sessionId = ? AND revoked IS NULL
    `).run(timestamp, accountId, sessionId);
    this.database.prepare(`
      UPDATE oauthRefreshToken SET revoked = COALESCE(revoked, ?), rotationReplayResponse = NULL
      WHERE userId = ? AND sessionId = ? AND (revoked IS NULL OR rotationReplayResponse IS NOT NULL)
    `).run(timestamp, accountId, sessionId);
    // Delete only after token rows are revoked; their FK otherwise clears sessionId.
    this.database.prepare(`DELETE FROM session WHERE id = ? AND userId = ?`).run(sessionId, accountId);
  }
}

export function createTestDeviceInput(overrides: Partial<RegisterDeviceInput> = {}): RegisterDeviceInput {
  return {
    id: randomUUID(),
    kind: "mobile",
    displayName: "Test device",
    publicKeyAlgorithm: "X25519",
    publicKey: Buffer.alloc(32, 7).toString("base64"),
    ...overrides
  };
}

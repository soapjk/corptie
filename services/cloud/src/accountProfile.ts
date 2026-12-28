import type { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { z } from "zod";
import { AuthenticationError, AuthorizationError, type CloudPrincipal } from "./auth.js";

const prefix = "data:image/jpeg;base64,";
const edit = z.strictObject({
  subject: z.string().min(1).max(256),
  name: z.string().trim().min(1).refine(name => [...name].length <= 100 && !/[\p{Cc}\u2028\u2029]/u.test(name)),
  // Omission preserves an existing avatar, including legacy HTTPS links.
  picture: z.string().max(60023).startsWith(prefix).nullable().optional()
});

export function readProfile(db: DatabaseSync, principal: CloudPrincipal, withEmail: boolean) {
  // Re-check inside the write transaction as image processing may have yielded.
  const native = principal.nativeExpiry !== undefined;
  const row = db.prepare(
    'SELECT u.name, u.email, u.emailVerified, u.createdAt, u.image, a.jpeg, ' +
    (native ? 's.expires_ms AS expiresAt FROM "user" u JOIN native_grants s ON s.account_id=u.id AND s.id=? AND s.revoked_ms IS NULL '
      : 's.expiresAt FROM "user" u JOIN "session" s ON s.userId = u.id AND s.id = ? ') +
    'LEFT JOIN cloud_account_avatars a ON a.account_id = u.id WHERE u.id = ?'
  ).get(principal.authorizationSessionId, principal.accountId) as {
    expiresAt: string | number; name: string; email: string; emailVerified: number; createdAt: string;
    image: string | null; jpeg: Uint8Array | null;
  } | undefined;
  if (!row || !((typeof row.expiresAt === "number" ? row.expiresAt : Date.parse(row.expiresAt)) > Date.now())) throw new AuthenticationError("Login expired");
  return {
    sub: principal.accountId, name: row.name, created_at: row.createdAt,
    ...(withEmail ? { email: row.email, email_verified: Boolean(row.emailVerified) } : {}),
    picture: row.jpeg ? prefix + Buffer.from(row.jpeg).toString("base64") : row.image
  };
}

async function thumbnail(url: string) {
  const payload = url.slice(prefix.length);
  const bytes = Buffer.from(payload, "base64");
  const invalid = new z.ZodError([{ code: "custom", path: ["picture"], message: "Invalid JPEG" }]);
  if (!bytes.length || bytes.toString("base64") !== payload || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalid;
  try {
    const image = sharp(bytes, { limitInputPixels: 512 * 512, failOn: "warning" });
    if ((await image.metadata()).format !== "jpeg") throw invalid;
    // A single bounded, metadata-free image; never persist the upload or fetch a supplied URL.
    const result = await image.rotate().resize(192, 192, { fit: "cover" }).jpeg({ quality: 82 }).toBuffer();
    if (result.length > 45000) throw invalid;
    return result;
  } catch {
    throw invalid;
  }
}

export async function updateProfile(db: DatabaseSync, principal: CloudPrincipal, body: unknown, now: Date) {
  const input = edit.parse(body);
  if (input.subject !== principal.accountId) throw new AuthorizationError("Account changed", "ACCOUNT_SUBJECT_MISMATCH");
  const jpeg = input.picture ? await thumbnail(input.picture) : null;
  const stamp = now.toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    // readProfile rechecks the session inside this transaction after asynchronous image processing.
    db.prepare('UPDATE "user" SET name = ?, updatedAt = ?, image = CASE WHEN ? THEN NULL ELSE image END WHERE id = ?')
      .run(input.name, stamp, Number(input.picture !== undefined), principal.accountId);
    if (jpeg) {
      db.prepare("INSERT INTO cloud_account_avatars(account_id, jpeg, updated_at) VALUES(?, ?, ?) " +
        "ON CONFLICT(account_id) DO UPDATE SET jpeg = excluded.jpeg, updated_at = excluded.updated_at")
        .run(principal.accountId, jpeg, stamp);
    } else if (input.picture === null) {
      db.prepare("DELETE FROM cloud_account_avatars WHERE account_id = ?").run(principal.accountId);
    }
    const receipt = readProfile(db, principal, true);
    db.exec("COMMIT");
    return receipt;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

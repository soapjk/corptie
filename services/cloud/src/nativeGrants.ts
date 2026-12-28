import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { z } from "zod";
import type { CloudPrincipal } from "./auth.js";
import { CloudDeviceService, DeviceConflictError } from "./devices.js";
import { CLOUD_ACCESS_TOKEN_TTL_SECONDS, CLOUD_NATIVE_SCOPES, nativeClient } from "./oauthClients.js";

export const NATIVE_IDLE_MS = 180 * 86_400_000;
const proofWindow = 120_000;
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");
const json = (body: object, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "no-store", pragma: "no-cache" }
});
const invalid = (reason: string) => json({ error: "invalid_grant", reason }, 400);
const jwkSchema = z.strictObject({
  kty: z.literal("EC"), crv: z.literal("P-256"),
  x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/)
});
const upgradeSchema = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("begin") }),
  z.strictObject({ step: z.literal("finish"), challengeId: z.uuid(), proof: z.string().length(44) })
]);

export class NativeAuthorizationError extends Error {
  constructor(readonly code: "INVALID_DEVICE_PROOF" | "ACCESS_EXPIRED" | "GRANT_REVOKED" |
    "GRANT_EXPIRED" | "INSUFFICIENT_SCOPE", readonly status = 401) { super(code); }
}

// Verify against the configured public origin, never a proxy's untrusted Host header.
// Reserve each proof once, including across a process restart or concurrent requests.
async function verifyProof(req: Request, origin: string, access?: string) {
  const proof = req.headers.get("dpop") ?? "";
  let jkt: string, jti: string, issued: number;
  try {
    if (proof.length > 4096) throw Error();
    const header = decodeProtectedHeader(proof);
    const jwk = jwkSchema.parse(header.jwk);
    const { payload } = await jwtVerify(proof, await importJWK(jwk, "ES256"), {
      algorithms: ["ES256"], typ: "dpop+jwt", requiredClaims: ["iat", "jti", "htm", "htu"]
    });
    if (payload.htm !== req.method || payload.htu !== origin + new URL(req.url).pathname ||
        typeof payload.jti !== "string" || payload.jti.length < 16 || payload.jti.length > 128 ||
        typeof payload.iat !== "number" || !Number.isSafeInteger(payload.iat) ||
        Math.abs(Date.now() - payload.iat * 1000) > proofWindow ||
        payload.ath !== (access ? digest(access) : undefined)) throw Error();
    jkt = await calculateJwkThumbprint(jwk);
    jti = payload.jti;
    issued = payload.iat * 1000;
  } catch {
    throw new NativeAuthorizationError("INVALID_DEVICE_PROOF");
  }
  return { jkt, id: digest(jkt + ":" + jti), expires: issued + proofWindow };
}

// Reserve after checking ownership. Invalid keys must not fill the replay table.
type Proof = Awaited<ReturnType<typeof verifyProof>>;
function reserve(db: DatabaseSync, proof: Proof) {
  const inserted = db.prepare("INSERT OR IGNORE INTO native_proofs VALUES (?,?)").run(proof.id, proof.expires);
  if (!inserted.changes) throw new NativeAuthorizationError("INVALID_DEVICE_PROOF");
}

type Grant = {
  id: string;
  account_id: string;
  client_id: string;
  thumbprint: string;
  scopes: string;
  revoked_ms: number | null;
  expires_ms: number;
  access_expiry: number;
};

export async function nativePrincipal(db: DatabaseSync, origin: string, req: Request, scopes: readonly string[]): Promise<CloudPrincipal> {
  const token = req.headers.get("authorization")?.match(/^DPoP ([\w-]{43})$/)?.[1];
  if (!token || req.headers.has("cookie")) throw new NativeAuthorizationError("INVALID_DEVICE_PROOF");
  const proof = await verifyProof(req, origin, token);
  const grant = db.prepare(`SELECT g.id,g.account_id,g.client_id,g.thumbprint,g.scopes,g.revoked_ms,g.expires_ms,a.expires_ms AS access_expiry FROM native_access a
    JOIN native_grants g ON g.id=a.grant_id JOIN oauthClient c ON c.clientId=g.client_id AND c.disabled=0
    JOIN oauthResource r ON r.identifier=g.resource AND r.disabled=0
    JOIN oauthClientResource cr ON cr.clientId=g.client_id AND cr.resourceId=g.resource
    WHERE a.digest=? AND g.resource=?`).get(digest(token), origin + "/v1") as Grant | undefined;
  if (!grant) throw new NativeAuthorizationError("ACCESS_EXPIRED");
  if (grant.thumbprint !== proof.jkt) throw new NativeAuthorizationError("INVALID_DEVICE_PROOF");
  reserve(db, proof);
  if (grant.revoked_ms !== null) throw new NativeAuthorizationError("GRANT_REVOKED");
  if (grant.expires_ms <= Date.now()) throw new NativeAuthorizationError("GRANT_EXPIRED");
  if (grant.access_expiry <= Date.now()) throw new NativeAuthorizationError("ACCESS_EXPIRED");
  const granted = new Set(grant.scopes.split(" "));
  if (scopes.some(scope => !granted.has(scope))) throw new NativeAuthorizationError("INSUFFICIENT_SCOPE", 403);
  return { accountId: grant.account_id, authorizationSessionId: grant.id, oauthClientId: grant.client_id,
    scopes: granted, nativeExpiry: grant.expires_ms };
}

function issue(db: DatabaseSync, id: string, scopes: string, now: number, until: number, ttl: number,
               refresh?: string) {
  const access = randomBytes(32).toString("base64url");
  const expires = Math.min(now + ttl * 1000, until);
  db.prepare("DELETE FROM native_access WHERE expires_ms<=?").run(now);
  db.prepare("DELETE FROM native_proofs WHERE expires_ms<?").run(now);
  db.prepare("INSERT INTO native_access VALUES (?,?,?)").run(digest(access), id, expires);
  return json({ token_type: "DPoP", access_token: access, refresh_token: refresh, scope: scopes,
    expires_in: Math.floor((expires - now) / 1000), grant_expires_at: until });
}

function transaction<T>(db: DatabaseSync, op: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = op();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function createGrant(db: DatabaseSync, id: string, user: string, client: string, session: string, thumbprint: string,
                     hash: string | null, scopes: string, resource: string, now: number, until: number) {
  db.prepare(`INSERT INTO native_grants(id,account_id,client_id,login_session,thumbprint,refresh_hash,
    scopes,resource,created_ms,refreshed_ms,expires_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, user, client, session, thumbprint, hash, scopes, resource, now, now, until);
}

// Better Auth authenticates the user, checks PKCE, client, scopes and verifies
// the DPoP proof. Its signed result never leaves the server for first-party apps.
async function exchange(db: DatabaseSync, client: string, resource: string, response: Response) {
  if (!response.ok) return response;
  const pair = z.object({ token_type: z.literal("DPoP"), access_token: z.string(),
    refresh_token: z.string().optional(), expires_in: z.number().positive().int(), scope: z.string() })
    .parse(await response.json());
  const claims = z.object({ sub: z.string(), sid: z.string(), client_id: z.literal(client),
    aud: z.union([z.literal(resource), z.array(z.string()).refine(values => values.includes(resource))]),
    cnf: z.object({ jkt: z.string().length(43) }) }).parse(decodeJwt(pair.access_token));
  const now = Date.now();
  const until = now + (pair.refresh_token ? NATIVE_IDLE_MS : pair.expires_in * 1000);
  return transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM session WHERE id=? AND userId=? AND expiresAt>?")
      .get(claims.sid, claims.sub, new Date(now).toISOString())) return invalid("GRANT_REVOKED");
    if (pair.refresh_token) {
      const removed = db.prepare("DELETE FROM oauthRefreshToken WHERE token=? AND sessionId=? AND clientId=? AND revoked IS NULL")
        .run(digest(pair.refresh_token), claims.sid, client);
      if (!removed.changes) return invalid("GRANT_REVOKED");
    }
    const id = randomUUID();
    createGrant(db, id, claims.sub, client, claims.sid, claims.cnf.jkt,
      pair.refresh_token ? digest(pair.refresh_token) : null, pair.scope, resource, now, until);
    return issue(db, id, pair.scope, now, until, pair.expires_in, pair.refresh_token);
  });
}

function refreshGrant(db: DatabaseSync, hash: string, client: string, resource: string, proof: Proof) {
  return transaction(db, () => {
    const now = Date.now();
    const grant = db.prepare(`SELECT g.*,r.accessTokenTtl, r.allowedScopes FROM native_grants g
      JOIN oauthClient c ON c.clientId=g.client_id AND c.disabled=0
      JOIN oauthResource r ON r.identifier=g.resource AND r.disabled=0
      JOIN oauthClientResource cr ON cr.clientId=c.clientId AND cr.resourceId=r.identifier
      WHERE g.refresh_hash=? AND g.client_id=? AND g.resource=?`)
      .get(hash, client, resource) as (Grant & { accessTokenTtl: number | null; allowedScopes: string }) | undefined;
    if (!grant) {
      if (db.prepare("SELECT 1 FROM native_grants WHERE refresh_hash=?").get(hash)) {
        return json({ error: "invalid_target" }, 400);
      }
      return invalid("GRANT_MISSING");
    }
    if (grant.thumbprint !== proof.jkt) return json({ error: "invalid_dpop_proof" }, 400);
    reserve(db, proof);
    if (grant.revoked_ms !== null) return invalid("GRANT_REVOKED");
    if (grant.expires_ms <= now) return invalid("GRANT_EXPIRED");
    const allowed = z.array(z.string()).parse(JSON.parse(grant.allowedScopes));
    if (grant.scopes.split(" ").some(s => !allowed.includes(s))) return json({ error: "invalid_scope" }, 400);
    const until = now + NATIVE_IDLE_MS;
    db.prepare("UPDATE native_grants SET refreshed_ms=?,expires_ms=? WHERE id=?").run(now, until, grant.id);
    return issue(db, grant.id, grant.scopes, now, until,
      Math.min(grant.accessTokenTtl ?? CLOUD_ACCESS_TOKEN_TTL_SECONDS, CLOUD_ACCESS_TOKEN_TTL_SECONDS));
  });
}

// This path only accepts rows captured by migration 6. It never reads the old
// token store on a normal refresh. Use the existing X25519 ownership challenge.
function upgrade(db: DatabaseSync, devices: CloudDeviceService, hash: string, client: string, resource: string,
                 proof: Proof, form: URLSearchParams, disconnected: (account: string, device: string) => void) {
  const id = form.get("device_id");
  if (!id || form.has("challenge_id") !== form.has("proof")) return json({ error: "invalid_request" }, 400);
  const old = db.prepare(`SELECT u.*,d.kind,d.display_name,d.public_key FROM native_upgrades u JOIN cloud_devices d
    ON d.id=u.device_id AND d.account_id=u.account_id AND d.authorization_session_id=u.login_session
    WHERE u.digest=? AND u.client_id=? AND u.device_id=? COLLATE NOCASE AND d.revoked_at IS NULL`)
    .get(hash, client, id) as { account_id: string; login_session: string; expires_at: string;
      resources: string; scopes: string; display_name: string; public_key: string; kind: "mobile" | "mac" } | undefined;
  // An upgrade may have committed just before the app was terminated. The
  // original secret now works only in combination with the bound signing key.
  if (!old) return refreshGrant(db, hash, client, resource, proof);
  if (!(Date.parse(old.expires_at) > Date.now())) return invalid("GRANT_EXPIRED");
  const scopes = z.array(z.string()).parse(JSON.parse(old.scopes));
  if (!CLOUD_NATIVE_SCOPES.every(s => scopes.includes(s)) ||
      !old.resources || !z.array(z.string()).parse(JSON.parse(old.resources)).includes(resource)) return invalid("GRANT_MISSING");
  reserve(db, proof);
  const { jkt } = proof;
  const challengeId = form.get("challenge_id");
  const step = upgradeSchema.safeParse(challengeId ? { step: "finish", challengeId, proof: form.get("proof") } : { step: "begin" });
  if (!step.success) return json({ error: "invalid_request" }, 400);
  const grant = "upgrade-" + digest(hash + "." + jkt);
  const now = Date.now();
  try {
    const result = devices.renew(old.account_id, grant, {
      id, kind: old.kind, displayName: old.display_name, publicKeyAlgorithm: "X25519",
      publicKey: old.public_key, renewal: step.data
    }, () => createGrant(db, grant, old.account_id, client, old.login_session, jkt, hash,
      CLOUD_NATIVE_SCOPES.join(" "), resource, now, now + NATIVE_IDLE_MS));
    if (result.challenge) return json({ challenge: result.challenge });
    disconnected(old.account_id, id);
    return transaction(db, () => issue(db, grant, CLOUD_NATIVE_SCOPES.join(" "), now, now + NATIVE_IDLE_MS, CLOUD_ACCESS_TOKEN_TTL_SECONDS));
  } catch (error) {
    if (error instanceof DeviceConflictError) return json({ error: "invalid_device_proof" }, 400);
    throw error;
  }
}

export async function tokenEndpoint(db: DatabaseSync, origin: string, devices: CloudDeviceService, request: Request,
                                    provider: () => Promise<Response>, disconnected: (account: string, device: string) => void) {
  if (request.method !== "POST" || request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return json({ error: "invalid_request" }, 400);
  }
  const form = new URLSearchParams(await request.clone().text());
  if (new Set(form.keys()).size !== form.size) return json({ error: "invalid_request" }, 400);
  const client = form.get("client_id");
  if (!client || !nativeClient(client)) return provider();
  const resource = origin + "/v1";
  if (form.get("resource") !== resource || request.headers.has("authorization")) return json({ error: "invalid_target" }, 400);
  if (!request.headers.has("dpop")) return json({ error: "invalid_dpop_proof" }, 400);
  const type = form.get("grant_type");
  if (type === "authorization_code") return exchange(db, client, resource, await provider());
  const migrating = type === "urn:corptie:device-upgrade";
  const fields = ["grant_type", "client_id", "resource", "refresh_token"];
  if (migrating) fields.push("device_id", "challenge_id", "proof");
  if ((!migrating && type !== "refresh_token") || [...form.keys()].some(key => !fields.includes(key))) {
    return json({ error: "invalid_request" }, 400);
  }
  const secret = form.get("refresh_token");
  if (!secret) return json({ error: "invalid_request" }, 400);
  try {
    const proof = await verifyProof(request, origin);
    const hash = digest(secret);
    return migrating ? upgrade(db, devices, hash, client, resource, proof, form, disconnected)
      : refreshGrant(db, hash, client, resource, proof);
  } catch (error) {
    if (error instanceof NativeAuthorizationError) return json({ error: "invalid_dpop_proof" }, 400);
    throw error;
  }
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const redirectUriSchema = z.url().refine((value) => {
  const url = new URL(value);
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return url.protocol === "corptie:";
}, "must use HTTPS, a loopback HTTP callback, or the corptie app scheme");

export const nativeOAuthClientInputSchema = z.object({
  clientId: z.string().min(3).max(100).regex(/^[A-Za-z0-9._:-]+$/),
  name: z.string().trim().min(1).max(100),
  redirectUris: z.array(redirectUriSchema).min(1).max(8)
});

export type NativeOAuthClientInput = z.infer<typeof nativeOAuthClientInputSchema>;

export interface NativeOAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none";
  requirePKCE: true;
}

export class OAuthClientConflictError extends Error {
  readonly code = "OAUTH_CLIENT_CONFLICT";
}

export const CLOUD_RESOURCE_SCOPES = [
  "devices:read",
  "devices:write",
  "devices:manage",
  "connections:read",
  "connections:write"
] as const;

// The provider intersects *all* requested scopes with each resource policy,
// including OpenID Connect scopes used by native clients and UserInfo.
export const CLOUD_NATIVE_SCOPES = [
  "openid", "profile", "email", "offline_access", ...CLOUD_RESOURCE_SCOPES
] as const;

export class NativeOAuthClientRegistry {
  constructor(
    private readonly database: DatabaseSync,
    private readonly resourceIdentifier: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  ensureFirstPartyClients(): void {
    // insertOnly leaves the original device-only policy in upgraded databases.
    // Only upgrade our exact initial policy. Never replace an administrator's edits.
    this.database.prepare(`
      UPDATE oauthResource SET allowedScopes = ?, policyVersion = 2, updatedAt = ?
      WHERE identifier = ? AND disabled = 0 AND policyVersion = 1
        AND accessTokenTtl = 600 AND allowedScopes = ?
    `).run(JSON.stringify(CLOUD_NATIVE_SCOPES), this.now().toISOString(),
      this.resourceIdentifier, JSON.stringify(CLOUD_RESOURCE_SCOPES));
    this.register({
      clientId: "corptie-ios",
      name: "Corptie for iPhone and iPad",
      redirectUris: ["corptie://oauth/callback"]
    });
    this.register({
      clientId: "corptie-macos",
      name: "Corptie for macOS",
      redirectUris: ["corptie://oauth/callback"]
    });
  }

  register(unchecked: NativeOAuthClientInput): NativeOAuthClient {
    const input = nativeOAuthClientInputSchema.parse(unchecked);
    const redirectUris = [...new Set(input.redirectUris)].sort();
    const existing = this.database.prepare(`
      SELECT name, redirectUris, tokenEndpointAuthMethod, requirePKCE
      FROM oauthClient WHERE clientId = ?
    `).get(input.clientId) as {
      name: string | null;
      redirectUris: string;
      tokenEndpointAuthMethod: string | null;
      requirePKCE: number | null;
    } | undefined;
    if (existing) {
      const same = existing.name === input.name
        && JSON.stringify(JSON.parse(existing.redirectUris)) === JSON.stringify(redirectUris)
        && existing.tokenEndpointAuthMethod === "none"
        && existing.requirePKCE === 1;
      if (!same) throw new OAuthClientConflictError("OAuth client already exists with different immutable settings");
      return this.present(input.clientId, input.name, redirectUris);
    }

    const timestamp = this.now().toISOString();
    const internalId = randomUUID();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare(`
        INSERT OR IGNORE INTO oauthResource(
          id, identifier, name, accessTokenTtl, allowedScopes, disabled,
          createdAt, updatedAt, policyVersion
        ) VALUES (?, ?, 'Corptie API', 600, ?, 0, ?, ?, 1)
      `).run(randomUUID(), this.resourceIdentifier, JSON.stringify(CLOUD_NATIVE_SCOPES), timestamp, timestamp);
      this.database.prepare(`
        INSERT INTO oauthClient(
          id, clientId, clientSecret, disabled, skipConsent, enableEndSession,
          subjectType, scopes, createdAt, updatedAt, name, redirectUris,
          tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes,
          requirePKCE, dpopBoundAccessTokens
        ) VALUES (?, ?, NULL, 0, 1, 1, 'public', ?, ?, ?, ?, ?, 'none', 'native', ?, ?, 1, 0)
      `).run(
        internalId,
        input.clientId,
        JSON.stringify(CLOUD_NATIVE_SCOPES),
        timestamp,
        timestamp,
        input.name,
        JSON.stringify(redirectUris),
        JSON.stringify(["authorization_code", "refresh_token"]),
        JSON.stringify(["code"])
      );
      this.database.prepare(`
        INSERT INTO oauthClientResource(id, clientId, resourceId, createdAt)
        VALUES (?, ?, ?, ?)
      `).run(randomUUID(), input.clientId, this.resourceIdentifier, timestamp);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return this.present(input.clientId, input.name, redirectUris);
  }

  private present(clientId: string, name: string, redirectUris: string[]): NativeOAuthClient {
    return { clientId, name, redirectUris, tokenEndpointAuthMethod: "none", requirePKCE: true };
  }
}

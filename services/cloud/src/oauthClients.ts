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

// Trusted registration policy. The device's display metadata and requested
// WebSocket role never grant access. A new registration has no implicit roles.
export type HostAccess = "account" | "approval";
export interface RelayAccess { host?: HostAccess; client?: readonly HostAccess[] }

export const nativeApplications: readonly (NativeOAuthClientInput & { relay: RelayAccess })[] = [
  { clientId: "corptie-ios", name: "Corptie for iPhone and iPad",
    redirectUris: ["corptie://oauth/callback"], relay: { client: ["account", "approval"] } },
  { clientId: "corptie-windows", name: "Corptie for Windows",
    redirectUris: ["corptie://oauth/callback"], relay: { host: "approval", client: ["account", "approval"] } },
  { clientId: "corptie-macos", name: "Corptie for macOS",
    redirectUris: ["corptie://oauth/callback"], relay: { host: "account", client: ["account", "approval"] } }
];

export const nativeClient = (id: string | null | undefined) =>
  nativeApplications.find(app => app.clientId === id);

export const CLOUD_ACCESS_TOKEN_TTL_SECONDS = 3600;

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
    // insertOnly does not migrate existing rows. Match only the original
    // device-only policy or our native policy, including pre-upgrade installs.
    const scopes = JSON.stringify(CLOUD_NATIVE_SCOPES);
    this.database.prepare(`
      UPDATE oauthResource SET accessTokenTtl = ?, allowedScopes = ?, policyVersion = 3, updatedAt = ?
      WHERE identifier = ? AND name IN ('Corptie API', identifier) AND disabled = 0
        AND accessTokenTtl = 600 AND refreshTokenTtl IS NULL
        AND signingAlgorithm IS NULL AND signingKeyId IS NULL AND customClaims IS NULL
        AND COALESCE(dpopBoundAccessTokensRequired, 0) = 0 AND metadata IS NULL
        AND ((policyVersion = 1 AND allowedScopes = ?)
          OR (policyVersion IN (1, 2) AND allowedScopes = ?))
    `).run(CLOUD_ACCESS_TOKEN_TTL_SECONDS, scopes, this.now().toISOString(),
      this.resourceIdentifier, JSON.stringify(CLOUD_RESOURCE_SCOPES), scopes);
    const bind = this.database.prepare(
      "UPDATE oauthClient SET dpopBoundAccessTokens = 1 WHERE clientId = ? AND dpopBoundAccessTokens IS NOT 1"
    );
    for (const app of nativeApplications) {
      this.register(app);
      bind.run(app.clientId);
    }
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
        ) VALUES (?, ?, 'Corptie API', ?, ?, 0, ?, ?, 3)
      `).run(randomUUID(), this.resourceIdentifier, CLOUD_ACCESS_TOKEN_TTL_SECONDS,
        JSON.stringify(CLOUD_NATIVE_SCOPES), timestamp, timestamp);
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

import { nativePrincipal } from "./nativeGrants.js";
import { oauthProvider, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { jwt } from "better-auth/plugins";
import type { DatabaseSync } from "node:sqlite";
import type { CloudConfig } from "./config.js";
import type { CloudMailer } from "./mail.js";
import { CloudDeviceService } from "./devices.js";
import type { AccountRevocationEvents } from "./accountSecurity.js";
import { CLOUD_ACCESS_TOKEN_TTL_SECONDS, CLOUD_NATIVE_SCOPES, CLOUD_RESOURCE_SCOPES, nativeClient } from "./oauthClients.js";

export { CLOUD_RESOURCE_SCOPES };

export interface CloudPrincipal {
  accountId: string;
  authorizationSessionId: string;
  scopes: ReadonlySet<string>;
  oauthClientId?: string;
  nativeExpiry?: number;
}

export type PrincipalResolver = (request: Request, requiredScopes: readonly string[]) => Promise<CloudPrincipal>;

export interface InvitedUserInput {
  email: string;
  name: string;
  password: string;
}

export interface InvitedUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

export class AccountAlreadyExistsError extends Error {
  readonly code = "ACCOUNT_ALREADY_EXISTS";
}

export function createCloudAuth(
  config: CloudConfig,
  database: DatabaseSync,
  services: { mailer?: CloudMailer; revocations?: AccountRevocationEvents } = {}
) {
  const resourceIdentifier = `${config.publicBaseUrl}/v1`;
  // OAuth Provider 1.7.7 currently exposes a stricter OpenAPI metadata type
  // than Better Auth's plugin slot, although both packages share the same
  // runtime contract and synchronized release. Keep the cast at this boundary.
  const oauthPlugin = oauthProvider({
    loginPage: "/auth/sign-in",
    consentPage: "/auth/consent",
    scopes: [...CLOUD_NATIVE_SCOPES],
    resources: [{
      identifier: resourceIdentifier,
      allowedScopes: [...CLOUD_NATIVE_SCOPES],
      accessTokenTtl: CLOUD_ACCESS_TOKEN_TTL_SECONDS
    }],
    resourceSeedMode: "insertOnly",
    dpop: { signingAlgorithms: ["ES256"] },
    // Provider rotation applies only to third-party clients.
    refreshTokenReuseInterval: 10,
    enforcePerClientResources: true,
    clientRegistrationDefaultResources: [resourceIdentifier],
    grantTypes: ["authorization_code", "refresh_token"]
  }) as unknown as BetterAuthPlugin;

  const auth = betterAuth({
    appName: "Corptie",
    baseURL: config.publicBaseUrl,
    secret: config.authSecret,
    database,
    trustedOrigins: config.trustedOrigins,
    emailAndPassword: {
      enabled: true,
      disableSignUp: !config.publicRegistration,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        if (!services.mailer) throw new Error("Cloud mailer is not configured");
        await services.mailer.sendPasswordReset(user.email, url);
      },
      onPasswordReset: async ({ user }) => {
        revokeAccountAfterPasswordReset(database, user.id, services.revocations);
      }
    },
    emailVerification: {
      sendOnSignUp: true,
      // The sign-in endpoint reuses callbackURL as its successful login
      // destination. Let the account page request a dedicated verification
      // email instead so OAuth sign-in redirects remain untouched.
      sendOnSignIn: false,
      sendVerificationEmail: async ({ user, url }) => {
        if (!services.mailer) throw new Error("Cloud mailer is not configured");
        await services.mailer.sendVerification(user.email, url);
      }
    },
    plugins: [
      jwt(),
      oauthPlugin
    ]
  });

  const resourceActions = oauthProviderResourceClient(auth).getActions();
  const provisionInvitedUser = async (input: InvitedUserInput): Promise<InvitedUser> => {
    const context = await auth.$context;
    const email = input.email.trim().toLowerCase();
    if (await context.internalAdapter.findUserByEmail(email)) {
      throw new AccountAlreadyExistsError("An account already exists for this email address");
    }
    const password = await context.password.hash(input.password);
    const user = await context.internalAdapter.createUser({
      email,
      name: input.name.trim(),
      emailVerified: false
    }, { method: "invitation" });
    if (!user) throw new Error("Better Auth did not create the invited user");
    try {
      await context.internalAdapter.linkAccount({
        userId: user.id,
        providerId: "credential",
        accountId: user.id,
        password
      });
    } catch (error) {
      await context.internalAdapter.deleteUser(user.id);
      throw error;
    }
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      emailVerified: user.emailVerified
    };
  };
  const resolvePrincipal: PrincipalResolver = async (request, requiredScopes) => {
    const authorization = request.headers.get("authorization");
    if (authorization?.startsWith("DPoP ")) {
      return nativePrincipal(database, config.publicBaseUrl, request, requiredScopes);
    }
    if (authorization?.startsWith("Bearer ")) {
      const payload = await resourceActions.verifyAccessTokenRequest(request, {
        // Better Auth's resource-client default uses /jwks, while this app
        // mounts the JWT endpoint beneath /api/auth/jwks.
        jwksUrl: `${config.publicBaseUrl}/api/auth/jwks`,
        verifyOptions: {
          audience: resourceIdentifier,
          issuer: `${config.publicBaseUrl}/api/auth`
        },
        requiredScopes
      });
      if (typeof payload.client_id === "string" && nativeClient(payload.client_id)) {
        throw new AuthenticationError("Native login upgrade required");
      }
      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        throw new AuthenticationError("Access token is missing a subject");
      }
      if (typeof payload.sid !== "string" || payload.sid.length === 0) {
        throw new AuthenticationError("Access token is not bound to an authorization session");
      }
      // A signed access token can outlive the session that issued it.
      if (requiredScopes.includes("devices:manage")) {
        const row = database.prepare('SELECT expiresAt FROM "session" WHERE id = ? AND userId = ?')
          .get(payload.sid, payload.sub) as { expiresAt: string } | undefined;
        if (!row || !(Date.parse(row.expiresAt) > Date.now())) throw new AuthenticationError("Login expired");
      }
      return {
        accountId: payload.sub,
        authorizationSessionId: payload.sid,
        scopes: new Set(readScopeClaim(payload.scope)),
        ...(typeof payload.client_id === "string" ? { oauthClientId: payload.client_id } : {})
      };
    }

    if (authorization) throw new AuthenticationError("Invalid authorization");
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) throw new AuthenticationError("Authentication required");
    const missingScope = requiredScopes.find((scope) => !CLOUD_RESOURCE_SCOPES.includes(scope as typeof CLOUD_RESOURCE_SCOPES[number]));
    if (missingScope) throw new AuthorizationError(`Unsupported scope: ${missingScope}`);
    return {
      accountId: session.user.id,
      authorizationSessionId: session.session.id,
      scopes: new Set(CLOUD_RESOURCE_SCOPES)
    };
  };

  const verifyOAuthPageQuery = async (query: string): Promise<boolean> => {
    if (!query) return false;
    const context = await auth.$context;
    return verifyOAuthQueryParams(query, context.secret);
  };

  return { auth, resolvePrincipal, provisionInvitedUser, verifyOAuthPageQuery, resourceIdentifier };
}

export function revokeAccountAfterPasswordReset(
  database: DatabaseSync,
  accountId: string,
  revocations?: AccountRevocationEvents
): void {
  new CloudDeviceService(database).revokeAccount(accountId, "password_recovery");
  database.prepare('DELETE FROM "session" WHERE "userId" = ?').run(accountId);
  revocations?.publish(accountId);
}

function readScopeClaim(claim: unknown): string[] {
  if (typeof claim === "string") return claim.split(" ").filter(Boolean);
  if (Array.isArray(claim)) return claim.filter((value): value is string => typeof value === "string");
  return [];
}

export class AuthenticationError extends Error {
  readonly status = 401;
  readonly code = "AUTHENTICATION_REQUIRED";
}

export class AuthorizationError extends Error {
  readonly status = 403;

  constructor(message: string, readonly code: "AUTHORIZATION_DENIED" | "PROFILE_WRITE_FORBIDDEN" |
    "ACCOUNT_SUBJECT_MISMATCH" = "AUTHORIZATION_DENIED") {
    super(message);
  }
}

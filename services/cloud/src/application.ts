import { readProfile, updateProfile } from "./accountProfile.js";
import { tokenEndpoint, NativeAuthorizationError } from "./nativeGrants.js";
import { nativeClient } from "./oauthClients.js";
import { createWebsiteHandler } from "./websitePages.js";
import { logCloudError } from "./errorDiagnostics.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { CloudConfig } from "./config.js";
import {
  AccountAlreadyExistsError,
  AuthenticationError,
  AuthorizationError,
  type InvitedUser,
  type InvitedUserInput,
  type PrincipalResolver
} from "./auth.js";
import { checkCloudDatabase } from "./database.js";
import {
  CloudDeviceService,
  DeviceConflictError,
  DeviceSessionBoundError,
  DeviceNotFoundError,
  deviceRequestSchema
} from "./devices.js";
import {
  InvitationError,
  InvitationService,
  createInvitationInputSchema,
  redeemInvitationInputSchema
} from "./invitations.js";
import { RelayHub, RELAY_PROTOCOL_VERSION } from "./relay.js";
import {
  CLOUD_NATIVE_SCOPES,
  NativeOAuthClientRegistry,
  OAuthClientConflictError,
  nativeOAuthClientInputSchema
} from "./oauthClients.js";
import type { AccountRevocationEvents } from "./accountSecurity.js";
import { authPageResponse } from "./authPages.js";

interface AuthHandler {
  handler(request: Request): Promise<Response>;
}

interface ApplicationDependencies {
  config: CloudConfig;
  database: DatabaseSync;
  auth: AuthHandler;
  resolvePrincipal: PrincipalResolver;
  provisionInvitedUser: (input: InvitedUserInput) => Promise<InvitedUser>;
  verifyOAuthPageQuery?: (query: string) => Promise<boolean>;
  revocations?: AccountRevocationEvents;
  now?: () => Date;
}

const deleteAccountInputSchema = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase())
});

class AccountNotFoundError extends Error {
  readonly status = 404;
  readonly code = "ACCOUNT_NOT_FOUND";
}

export function createCloudApplication(dependencies: ApplicationDependencies) {
  const website = createWebsiteHandler({
    baseURL: dependencies.config.publicBaseUrl, version: dependencies.config.version,
    downloads: dependencies.config.downloads, publicRegistration: dependencies.config.publicRegistration,
    environment: dependencies.config.environment
  });
  const devices = new CloudDeviceService(dependencies.database, dependencies.now);
  const invitations = new InvitationService(
    dependencies.database,
    dependencies.config.authSecret,
    dependencies.config.adminToken,
    dependencies.provisionInvitedUser,
    dependencies.now
  );
  const oauthClients = new NativeOAuthClientRegistry(
    dependencies.database,
    `${dependencies.config.publicBaseUrl}/v1`,
    dependencies.now
  );
  oauthClients.ensureFirstPartyClients();
  let relay: RelayHub;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const request = await toWebRequest(incoming, dependencies.config);
      const response = await dispatch(request, dependencies, devices, invitations, oauthClients, relay, website);
      await sendWebResponse(outgoing, response);
    } catch (error) {
      logCloudError("cloud.http", error);
      await sendWebResponse(outgoing, errorResponse(error));
    }
  });
  relay = new RelayHub({
    server,
    config: dependencies.config,
    devices,
    resolvePrincipal: dependencies.resolvePrincipal
  });
  const unsubscribeRevocations = dependencies.revocations?.subscribe((accountId) => relay.revokeAccount(accountId));

  return {
    server,
    async listen(): Promise<AddressInfo> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(dependencies.config.port, dependencies.config.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server.address() as AddressInfo;
    },
    async close(): Promise<void> {
      unsubscribeRevocations?.();
      await relay.close();
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}

async function dispatch(
  request: Request,
  dependencies: ApplicationDependencies,
  devices: CloudDeviceService,
  invitations: InvitationService,
  oauthClients: NativeOAuthClientRegistry,
  relay: RelayHub,
  website: ReturnType<typeof createWebsiteHandler>
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz" && request.method === "GET") {
    return json(200, { status: "ok", version: dependencies.config.version, relayProtocol: RELAY_PROTOCOL_VERSION });
  }
  if (url.pathname === "/readyz" && request.method === "GET") {
    checkCloudDatabase(dependencies.database);
    return json(200, { status: "ready", version: dependencies.config.version });
  }
  if (url.pathname.startsWith("/api/auth/")) {
    if (url.pathname === "/api/auth/oauth2/token") {
      return tokenEndpoint(dependencies.database, dependencies.config.publicBaseUrl, devices, request,
        () => dependencies.auth.handler(request), (account, id) => relay.disconnectDevice(account, id));
    }
    // Native sign-in creates a new device key. An existing browser session may
    // already own a different key, including when upgrading profile scopes.
    const query = url.searchParams;
    if (request.method === "GET" && url.pathname === "/api/auth/oauth2/authorize"
      && request.headers.has("cookie") && !request.headers.has("authorization")
      && nativeClient(query.get("client_id"))
      && query.get("scope")?.split(" ").includes("devices:write") && !query.has("prompt")) {
      const principal = await dependencies.resolvePrincipal(request, []).catch((error: unknown) => {
        if (error instanceof AuthenticationError) return null;
        throw error;
      });
      if (principal && devices.hasActiveDeviceForSession(principal.authorizationSessionId)) {
        query.set("prompt", "login");
        return dependencies.auth.handler(new Request(url, { headers: request.headers, signal: request.signal }));
      }
    }
    return dependencies.auth.handler(request);
  }
  const authPage = await authPageResponse(request, {
    verifyOAuthPageQuery: dependencies.verifyOAuthPageQuery ?? (async () => false),
    publicRegistration: dependencies.config.publicRegistration,
    assetVersion: dependencies.config.version,
    cacheControl: dependencies.config.environment === "production" ? "public, max-age=3600" : "no-store"
  });
  if (authPage) return authPage;
  const websitePage = await website(request);
  if (websitePage) return websitePage;

  if (url.pathname === "/v1/admin/invitations" && request.method === "POST") {
    if (!invitations.authorizeAdminToken(request.headers.get("authorization"))) {
      throw new AuthenticationError("Valid local administration token required");
    }
    const input = createInvitationInputSchema.parse(await request.json());
    return json(201, { invitation: invitations.create(input) });
  }
  if (url.pathname === "/v1/admin/oauth-clients" && request.method === "POST") {
    if (!invitations.authorizeAdminToken(request.headers.get("authorization"))) {
      throw new AuthenticationError("Valid local administration token required");
    }
    const input = nativeOAuthClientInputSchema.parse(await request.json());
    return json(201, { client: oauthClients.register(input) });
  }
  if (url.pathname === "/v1/admin/accounts" && request.method === "DELETE") {
    if (!invitations.authorizeAdminToken(request.headers.get("authorization"))) {
      throw new AuthenticationError("Valid local administration token required");
    }
    const input = deleteAccountInputSchema.parse(await request.json());
    const account = dependencies.database.prepare(
      'SELECT id, email FROM "user" WHERE lower(email) = ?'
    ).get(input.email) as { id: string; email: string } | undefined;
    if (!account) throw new AccountNotFoundError("Account does not exist");
    dependencies.database.exec("BEGIN IMMEDIATE");
    try {
      dependencies.database.prepare("DELETE FROM cloud_devices WHERE account_id = ?").run(account.id);
      dependencies.database.prepare("DELETE FROM cloud_account_security_state WHERE account_id = ?").run(account.id);
      dependencies.database.prepare("DELETE FROM cloud_revocations WHERE account_id = ?").run(account.id);
      dependencies.database.prepare("UPDATE cloud_invitation_redemptions SET user_id = NULL WHERE user_id = ?").run(account.id);
      dependencies.database.prepare("DELETE FROM cloud_mail_capture WHERE recipient = ?").run(input.email);
      dependencies.database.prepare('DELETE FROM "verification" WHERE identifier = ?').run(input.email);
      dependencies.database.prepare('DELETE FROM "user" WHERE id = ?').run(account.id);
      dependencies.database.exec("COMMIT");
    } catch (error) {
      dependencies.database.exec("ROLLBACK");
      throw error;
    }
    dependencies.revocations?.publish(account.id);
    return json(200, { deleted: true, email: input.email });
  }
  if (url.pathname === "/v1/invitations/redeem" && request.method === "POST") {
    const input = redeemInvitationInputSchema.parse(await request.json());
    const user = await invitations.redeem(input);
    return json(201, { user });
  }

  enforceOrigin(request, dependencies.config.trustedOrigins);
  if (url.pathname === "/v1/account" && request.method === "GET") {
    const bearer = request.headers.has("authorization");
    const principal = await dependencies.resolvePrincipal(request, []);
    if (bearer && (!principal.scopes.has("openid") || !principal.scopes.has("profile"))) {
      throw new AuthorizationError("Profile access required");
    }
    return json(200, readProfile(dependencies.database, principal, !bearer || principal.scopes.has("email")));
  }
  if (url.pathname === "/v1/account" && request.method === "POST") {
    const bearer = request.headers.has("authorization");
    if ((bearer ? request.headers.has("cookie") : !request.headers.get("origin")) ||
        request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AuthorizationError("Invalid account request");
    }
    const principal = await dependencies.resolvePrincipal(request, []);
    // Only the full first-party app grant can edit. A delegated profile
    // read or a third-party OAuth client must never acquire write access.
    if (bearer && (!nativeClient(principal.oauthClientId) ||
        !CLOUD_NATIVE_SCOPES.every(scope => principal.scopes.has(scope)))) {
      throw new AuthorizationError("Profile editing not allowed", "PROFILE_WRITE_FORBIDDEN");
    }
    const body: unknown = await request.json().catch(() => null);
    return json(200, await updateProfile(dependencies.database, principal, body, dependencies.now?.() ?? new Date()));
  }
  if (url.pathname === "/v1/devices" && request.method === "GET") {
    const principal = await dependencies.resolvePrincipal(request, ["devices:read"]);
    const online = relay.onlineHosts(principal.accountId);
    return json(200, { devices: devices.listForAccount(principal.accountId).map(device => relay.withPresence(device, online)) });
  }
  if (url.pathname === "/v1/devices" && request.method === "POST") {
    const principal = await dependencies.resolvePrincipal(request, ["devices:write"]);
    const input = deviceRequestSchema.parse(await request.json());
    if (input.renewal) {
      const result = devices.renew(principal.accountId, principal.authorizationSessionId, input);
      if (result.challenge) return json(200, { challenge: result.challenge });
      if (result.transferred) relay.disconnectDevice(principal.accountId, result.device.id);
      return json(200, { device: relay.withPresence(result.device) });
    }
    const device = devices.register(principal.accountId, principal.authorizationSessionId, input);
    return json(201, { device: relay.withPresence(device) });
  }
  // An account-only desktop login may never have enabled host sharing.
  if (url.pathname === "/v1/account/authorization" && request.method === "DELETE") {
    const principal = await dependencies.resolvePrincipal(request, ["devices:write"]);
    if (!principal.nativeExpiry) throw new AuthorizationError("Native login required");
    try {
      const device = devices.revokeAuthorizationDevice(principal.accountId, principal.authorizationSessionId);
      relay.revokeDevice(principal.accountId, device.id);
    } catch (error) {
      if (!(error instanceof DeviceNotFoundError)) throw error;
      dependencies.database.prepare("UPDATE native_grants SET revoked_ms=?, reason='sign_out' WHERE id=? AND account_id=? AND revoked_ms IS NULL")
        .run(Date.now(), principal.authorizationSessionId, principal.accountId);
    }
    return json(200, { success: true });
  }
  if (url.pathname === "/v1/devices/current" && request.method === "DELETE") {
    const principal = await dependencies.resolvePrincipal(request, ["devices:write"]);
    const device = devices.revokeAuthorizationDevice(principal.accountId, principal.authorizationSessionId);
    relay.revokeDevice(principal.accountId, device.id);
    return json(200, { device });
  }

  const deviceMatch = /^\/v1\/devices\/([0-9a-f-]+)$/i.exec(url.pathname);
  if (deviceMatch && request.method === "DELETE") {
    const deviceId = deviceMatch[1];
    if (!deviceId) return json(404, { code: "NOT_FOUND" });
    if (request.headers.has("cookie") && (!request.headers.get("origin") || request.headers.has("authorization"))) {
      throw new AuthorizationError("Invalid device request");
    }
    const principal = await dependencies.resolvePrincipal(request, ["devices:manage"]);
    const device = devices.revokeDevice(principal.accountId, deviceId);
    relay.revokeDevice(principal.accountId, device.id);
    return json(200, { device });
  }

  return json(404, { code: "NOT_FOUND" });
}

function enforceOrigin(request: Request, trustedOrigins: readonly string[]): void {
  const origin = request.headers.get("origin");
  if (origin && !trustedOrigins.includes(origin)) {
    throw new AuthorizationError("Origin is not trusted");
  }
}

async function toWebRequest(incoming: IncomingMessage, config: CloudConfig): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > config.maxJsonBytes) {
      const error = new Error("Request body is too large");
      Object.assign(error, { status: 413, code: "PAYLOAD_TOO_LARGE" });
      throw error;
    }
    chunks.push(buffer);
  }
  // TLS terminates at the proxy. OAuth verifies the signed URI against
  // Request.url, so use the configured public origin, never proxy headers.
  const target = incoming.url ?? "/";
  if (!target.startsWith("/")) {
    throw Object.assign(new Error("Expected a request path"), { status: 400, code: "INVALID_REQUEST" });
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  const init: RequestInit = {
    method: incoming.method ?? "GET",
    headers: incoming.headers as HeadersInit
  };
  if (body) init.body = body;
  return new Request(config.publicBaseUrl + target, init);
}

async function sendWebResponse(outgoing: ServerResponse, response: Response): Promise<void> {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, name) => outgoing.setHeader(name, value));
  const buffer = Buffer.from(await response.arrayBuffer());
  outgoing.end(buffer);
}

function json(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8"
    }
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof NativeAuthorizationError) return json(error.status, { code: error.code, message: error.message });
  if (error instanceof AuthenticationError || error instanceof AuthorizationError) {
    return json(error.status, { code: error.code, message: error.message });
  }
  if (error && typeof error === "object" && "statusCode" in error && "status" in error) {
    const candidate = error as { statusCode: unknown; status: unknown };
    if (candidate.statusCode === 401 && candidate.status === "UNAUTHORIZED") {
      return json(401, { code: "AUTHENTICATION_REQUIRED", message: "Access token is invalid" });
    }
    if (candidate.statusCode === 403 && candidate.status === "FORBIDDEN") {
      return json(403, { code: "AUTHORIZATION_DENIED", message: "Access denied" });
    }
  }
  // A valid token can still read the account but cannot authorize a second
  // device. Existing native clients use 403 to offer interactive sign-in.
  if (error instanceof DeviceSessionBoundError) return json(403, { code: "DEVICE_SESSION_BOUND", message: error.message });
  if (error instanceof DeviceConflictError) return json(409, { code: error.code, message: error.message });
  if (error instanceof DeviceNotFoundError) return json(404, { code: error.code, message: error.message });
  if (error instanceof AccountAlreadyExistsError) return json(409, { code: error.code, message: error.message });
  if (error instanceof InvitationError) {
    const status = error.code === "INVITATION_EXPIRY_INVALID" ? 400 : 409;
    return json(status, { code: error.code, message: error.message });
  }
  if (error instanceof OAuthClientConflictError) return json(409, { code: error.code, message: error.message });
  if (error && typeof error === "object" && "issues" in error) {
    return json(400, { code: "INVALID_REQUEST", message: "Request validation failed" });
  }
  if (error && typeof error === "object" && "status" in error && "code" in error) {
    const candidate = error as { status: unknown; code: unknown; message?: unknown };
    if (typeof candidate.status === "number" && typeof candidate.code === "string") {
      return json(candidate.status, {
        code: candidate.code,
        message: typeof candidate.message === "string" ? candidate.message : "Request failed"
      });
    }
  }
  return json(500, { code: "INTERNAL_ERROR", message: "The request could not be completed" });
}

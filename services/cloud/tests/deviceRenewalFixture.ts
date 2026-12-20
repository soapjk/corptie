// Loopback-only fixture for the native CloudDeviceSignInTests. Use the real
// directory, authorization bindings, challenge exchange and in-memory SQLite.
import { createCloudApplication } from "../src/application.js";
import { openCloudDatabase } from "../src/database.js";
import { loadDownloadCatalog } from "../src/downloads.js";

const database = openCloudDatabase(":memory:");
const application = createCloudApplication({
  config: {
    downloads: loadDownloadCatalog({}),
    host: "127.0.0.1", port: 0, databasePath: ":memory:", publicBaseUrl: "http://127.0.0.1",
    authSecret: "test-only-device-renewal-local-authorization", adminToken: "test-only-device-renewal-local-admin",
    publicRegistration: false, trustedOrigins: [], logLevel: "error", maxJsonBytes: 65_536,
    relayMaxFrameBytes: 262_144, relayMaxQueuedBytes: 1_048_576, relayHeartbeatMs: 30_000,
    version: "test", environment: "test", mail: { mode: "capture" }
  },
  database,
  auth: { handler: async () => new Response(null, { status: 404 }) },
  provisionInvitedUser: async () => { throw new Error("unused"); },
  resolvePrincipal: async (request, scopes) => {
    const bearer = request.headers.get("authorization");
    if (!bearer?.startsWith("Bearer test-")) throw new Error("Test session required");
    return {
      accountId: bearer.endsWith("-other") ? "other" : "owner",
      authorizationSessionId: bearer.slice(7), scopes: new Set(scopes), reauthenticatedAt: new Date()
    };
  }
});
const address = await application.listen();
process.stdout.write(JSON.stringify({ port: address.port }));
setTimeout(() => process.exit(1), 60_000).unref();

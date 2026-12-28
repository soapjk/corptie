// Loopback-only fixture for the native CloudDeviceSignInTests. Use the real
// directory, authorization bindings, challenge exchange and in-memory SQLite.
import { createServer } from "node:net";
import { createCloudAuth } from "../src/auth.js";
import type { CloudConfig } from "../src/config.js";
import { createCloudApplication } from "../src/application.js";
import { openCloudDatabase } from "../src/database.js";
import { loadDownloadCatalog } from "../src/downloads.js";

const database = openCloudDatabase(":memory:");
const reservation = createServer();
await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
const port = reservation.address();
if (!port || typeof port === "string") throw new Error("Loopback unavailable");
await new Promise<void>(resolve => reservation.close(() => resolve()));
const origin = "http://127.0.0.1:" + port.port;
const config: CloudConfig = {
  downloads: loadDownloadCatalog({}),
  host: "127.0.0.1", port: port.port, databasePath: ":memory:", publicBaseUrl: origin,
  authSecret: "test-only-device-renewal-local-authorization", adminToken: "test-only-device-renewal-local-admin",
  publicRegistration: false, trustedOrigins: [origin], logLevel: "error", maxJsonBytes: 65_536,
  relayMaxFrameBytes: 262_144, relayMaxQueuedBytes: 1_048_576, relayHeartbeatMs: 30_000,
  version: "test", environment: "test", mail: { mode: "capture" }
};
const cloud = createCloudAuth(config, database);
await cloud.provisionInvitedUser({name:"Apple",email:"apple@example.test",password:"fixture-only-password"});
database.prepare('UPDATE "user" SET emailVerified=1').run();
const application = createCloudApplication({
  config, database, ...cloud,
  resolvePrincipal: async (request, scopes) => {
    const bearer = request.headers.get("authorization");
    if (!bearer?.startsWith("DPoP test-")) return cloud.resolvePrincipal(request, scopes);
    if (!request.headers.get("dpop")) throw new Error("Test session required");
    return {
      accountId: bearer.endsWith("-other") ? "other" : "owner",
      authorizationSessionId: bearer.slice(5), scopes: new Set(scopes)
    };
  }
});
// Simulated sessions exercise the same role lookup as the signed PKCE flow.
database.exec("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES ('owner','Fixture','fixture@example.test',1,0,0)");
for (const [name, client] of [["mac","corptie-macos"], ["mobile","corptie-ios"]] as const) {
  for (const suffix of ["", "-new"]) {
    const id = "test-" + name + suffix;
    database.prepare(`INSERT INTO native_grants(id,account_id,client_id,login_session,thumbprint,scopes,resource,
      created_ms,refreshed_ms,expires_ms) VALUES (?,'owner',?,?,'test','connections:write','test',0,0,?)`)
      .run(id, client, id, Date.now()+60000);
  }
}
const address = await application.listen();
process.stdout.write(JSON.stringify({ port: address.port }));
setTimeout(() => process.exit(1), 60_000).unref();

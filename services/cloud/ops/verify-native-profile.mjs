// Check the compiled release, including selectively assembled packages, before switching Cloud.
// No production configuration, account or database is used.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const moduleURL = name => pathToFileURL(resolve(process.argv[2], "dist/src", name)).href;
const { createCloudApplication } = await import(moduleURL("application.js"));
const { loadCloudConfig } = await import(moduleURL("config.js"));
const { openCloudDatabase } = await import(moduleURL("database.js"));
const { CLOUD_NATIVE_SCOPES } = await import(moduleURL("oauthClients.js"));

const config = loadCloudConfig({
  CORPTIE_CLOUD_ENV: "test", CORPTIE_CLOUD_DATABASE_PATH: ":memory:",
  CORPTIE_CLOUD_PUBLIC_BASE_URL: "http://127.0.0.1", CORPTIE_CLOUD_TRUSTED_ORIGINS: "http://127.0.0.1",
  CORPTIE_CLOUD_AUTH_SECRET: "profile-release-check".repeat(2),
  CORPTIE_CLOUD_ADMIN_TOKEN: "profile-check-only".repeat(2)
});
const database = openCloudDatabase(":memory:");
const start = new Date(Date.now() - 86_400_000).toISOString();
database.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,1,?,?)')
  .run("owner", "Before", "owner@example.test", start, start);
database.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)')
  .run("existing", new Date(Date.now() + 60_000).toISOString(), "fixture", start, start, "owner");

const app = createCloudApplication({
  config: { ...config, host: "127.0.0.1", port: 0 }, database,
  resolvePrincipal: async () => ({
    accountId: "owner", authorizationSessionId: "existing",
    oauthClientId: "corptie-ios", scopes: new Set(CLOUD_NATIVE_SCOPES)
  })
});
try {
  const { port } = await app.listen();
  const url = `http://127.0.0.1:${port}/v1/account`;
  const health = await fetch(new URL("/healthz", url), { redirect: "error" });
  assert.equal((await health.json()).relayProtocol, 2, "Cloud must support the stable routing header");
  const unbound = await fetch(new URL("/api/auth/oauth2/token", url), {
    method: "POST", redirect: "error",
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: "corptie-ios",
      resource: config.publicBaseUrl + "/v1", refresh_token: "fixture" })
  });
  assert.equal(unbound.status, 400, "A native grant requires a device proof");
  assert.equal((await unbound.json()).error, "invalid_dpop_proof");
  const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
  const write = await fetch(url, {
    method: "POST", headers, redirect: "error", body: JSON.stringify({ subject: "owner", name: "After" })
  });
  assert.equal(write.status, 200, `Native profile save failed (HTTP ${write.status})`);
  const profile = await write.json();
  assert.equal(profile.sub, "owner");
  assert.equal(profile.name, "After");
  const read = await fetch(url, { headers, redirect: "error" });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), profile);
} finally {
  await app.close();
  database.close();
}

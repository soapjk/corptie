import assert from "node:assert/strict";
import test from "node:test";
import { openCloudDatabase } from "../src/database.js";
import { NativeOAuthClientRegistry, OAuthClientConflictError } from "../src/oauthClients.js";

test("registers a secretless native OAuth client with PKCE and exact resource binding", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const registry = new NativeOAuthClientRegistry(database, "https://corptie.example.test/v1");
    const input = {
      clientId: "corptie-ios",
      name: "Corptie iOS",
      redirectUris: ["corptie://oauth/callback"]
    };
    const client = registry.register(input);
    const resource = database.prepare("SELECT accessTokenTtl FROM oauthResource WHERE identifier = ?")
      .get("https://corptie.example.test/v1");
    assert.equal(resource?.accessTokenTtl, 3600);
    assert.equal(client.tokenEndpointAuthMethod, "none");
    assert.equal(client.requirePKCE, true);
    assert.deepEqual(registry.register(input), client);

    const row = database.prepare(`
      SELECT clientSecret, tokenEndpointAuthMethod, requirePKCE, redirectUris
      FROM oauthClient WHERE clientId = ?
    `).get(input.clientId) as {
      clientSecret: string | null;
      tokenEndpointAuthMethod: string;
      requirePKCE: number;
      redirectUris: string;
    };
    assert.equal(row.clientSecret, null);
    assert.equal(row.tokenEndpointAuthMethod, "none");
    assert.equal(row.requirePKCE, 1);
    assert.deepEqual(JSON.parse(row.redirectUris), input.redirectUris);
    assert.equal((database.prepare(`
      SELECT resourceId FROM oauthClientResource WHERE clientId = ?
    `).get(input.clientId) as { resourceId: string }).resourceId, "https://corptie.example.test/v1");
  } finally {
    database.close();
  }
});

test("refuses silent native OAuth client mutation and unsafe callbacks", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const registry = new NativeOAuthClientRegistry(database, "https://corptie.example.test/v1");
    registry.register({ clientId: "corptie-macos", name: "Corptie macOS", redirectUris: ["corptie://oauth/callback"] });
    assert.throws(() => registry.register({
      clientId: "corptie-macos",
      name: "Changed",
      redirectUris: ["https://attacker.example.test/callback"]
    }), OAuthClientConflictError);
    assert.throws(() => registry.register({
      clientId: "bad-client",
      name: "Bad",
      redirectUris: ["http://attacker.example.test/callback"]
    }));
  } finally {
    database.close();
  }
});

test("upgrades only the original resource policy and leaves customized scopes alone", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const identifier = "https://corptie.example.test/v1";
    const registry = new NativeOAuthClientRegistry(database, identifier);
    registry.ensureFirstPartyClients();
    const policy = () => database.prepare(
      "SELECT allowedScopes, policyVersion, accessTokenTtl FROM oauthResource WHERE identifier = ?"
    ).get(identifier)!;
    const initial = policy().allowedScopes;
    assert.ok(typeof initial === "string");
    const expected = JSON.parse(initial) as string[];
    assert.ok(["openid", "profile", "email", "offline_access"].every(scope => expected.includes(scope)));
    const previous = JSON.stringify(["devices:read", "devices:write", "devices:manage", "connections:read", "connections:write"]);
    const replace = database.prepare(
      "UPDATE oauthResource SET allowedScopes = ?, disabled = ?, policyVersion = 1, accessTokenTtl = 600 WHERE identifier = ?"
    );
    replace.run(previous, 1, identifier);
    registry.ensureFirstPartyClients();
    assert.equal(policy().allowedScopes, previous);
    assert.equal(policy().accessTokenTtl, 600);
    replace.run(previous, 0, identifier);
    registry.ensureFirstPartyClients();
    registry.ensureFirstPartyClients();
    assert.equal(policy().allowedScopes, initial);
    assert.equal(policy().policyVersion, 3);
    assert.equal(policy().accessTokenTtl, 3600);
    const limited = JSON.stringify(["devices:read"]);
    replace.run(limited, 0, identifier);
    registry.ensureFirstPartyClients();
    assert.equal(policy().allowedScopes, limited);
    assert.equal(policy().accessTokenTtl, 600);
    const setPolicy = database.prepare(
      "UPDATE oauthResource SET allowedScopes = ?, policyVersion = ?, accessTokenTtl = ? WHERE identifier = ?"
    );
    for (const version of [1, 2]) {
      setPolicy.run(initial, version, 600, identifier);
      registry.ensureFirstPartyClients();
      assert.equal(policy().accessTokenTtl, 3600);
      assert.equal(policy().policyVersion, 3);
      assert.equal(policy().allowedScopes, initial);
    }
    setPolicy.run(initial, 2, 900, identifier);
    registry.ensureFirstPartyClients();
    assert.equal(policy().accessTokenTtl, 900);
    setPolicy.run(initial, 3, 600, identifier);
    registry.ensureFirstPartyClients();
    assert.equal(policy().accessTokenTtl, 600);
  } finally {
    database.close();
  }
});

test("first-party native clients are idempotently available without dynamic registration", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const registry = new NativeOAuthClientRegistry(database, "https://corptie.example.test/v1");
    registry.ensureFirstPartyClients();
    registry.ensureFirstPartyClients();
    const rows = database.prepare(`
      SELECT clientId, clientSecret, requirePKCE FROM oauthClient ORDER BY clientId
    `).all() as unknown as Array<{ clientId: string; clientSecret: string | null; requirePKCE: number }>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { clientId: "corptie-ios", clientSecret: null, requirePKCE: 1 },
      { clientId: "corptie-macos", clientSecret: null, requirePKCE: 1 },
      { clientId: "corptie-windows", clientSecret: null, requirePKCE: 1 }
    ]);
  } finally {
    database.close();
  }
});

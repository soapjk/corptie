import { WebSocket } from "ws";
import { once } from "node:events";
import { digest, sender } from "./nativeProof.js";
import { NATIVE_IDLE_MS } from "../src/nativeGrants.js";
import { loadDownloadCatalog } from "../src/downloads.js";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { get, type IncomingMessage } from "node:http";
import { createServer } from "node:net";
import test from "node:test";
import { createCloudApplication } from "../src/application.js";
import { createCloudAuth } from "../src/auth.js";
import type { CloudConfig } from "../src/config.js";
import { openCloudDatabase } from "../src/database.js";
import { CloudMailer } from "../src/mail.js";
import { CLOUD_NATIVE_SCOPES, NativeOAuthClientRegistry } from "../src/oauthClients.js";

const config: CloudConfig = {
  downloads: loadDownloadCatalog({}),
  host: "127.0.0.1",
  port: 4310,
  databasePath: ":memory:",
  publicBaseUrl: "http://127.0.0.1:4310",
  authSecret: "7vQ!2mx9L#p4Az8Wc6Ty1Nk5Rs3Hd0Uf",
  adminToken: "8wR!3ny0M$q5Ba9Xd7Uz2Pm6St4Je1Vg",
  publicRegistration: true,
  trustedOrigins: ["http://127.0.0.1:4310"],
  logLevel: "error",
  maxJsonBytes: 65_536,
  relayMaxFrameBytes: 262_144,
  relayMaxQueuedBytes: 1_048_576,
  relayHeartbeatMs: 30_000,
  version: "test",
  environment: "test",
  mail: { mode: "capture" }
};

test("public registration creates a credential account and requests email verification", async () => {
  const database = openCloudDatabase(":memory:");
  try {
    const mailer = new CloudMailer({ mode: "capture" }, database);
    const { auth } = createCloudAuth(config, database, { mailer });
    const response = await auth.handler(new Request("http://127.0.0.1:4310/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:4310" },
      body: JSON.stringify({
        name: "Uninvited",
        email: "uninvited@example.test",
        password: "correct horse battery staple",
        callbackURL: "http://127.0.0.1:4310/auth/verified"
      })
    }));

    assert.equal(response.status, 200);
    const count = database.prepare('SELECT COUNT(*) AS count FROM "user"').get() as { count: number };
    assert.equal(count.count, 1);
    const mail = database.prepare("SELECT kind, recipient, text_body FROM cloud_mail_capture").get() as {
      kind: string;
      recipient: string;
      text_body: string;
    };
    assert.equal(mail.kind, "email_verification");
    assert.equal(mail.recipient, "uninvited@example.test");
    const verificationUrl = mail.text_body.match(/https?:\/\/\S+/)?.[0];
    assert.ok(verificationUrl);
    assert.equal(new URL(verificationUrl).searchParams.get("callbackURL"), "http://127.0.0.1:4310/auth/verified");

    const verification = await auth.handler(new Request(verificationUrl));
    assert.equal(verification.status, 302);
    assert.equal(verification.headers.get("location"), "http://127.0.0.1:4310/auth/verified");
    const user = database.prepare('SELECT emailVerified FROM "user" WHERE email = ?').get("uninvited@example.test") as {
      emailVerified: number;
    };
    assert.equal(user.emailVerified, 1);
    await mailer.close();
  } finally {
    database.close();
  }
});

test("public registration can be disabled by configuration", async () => {
  const database = openCloudDatabase(":memory:");
  try {
    const { auth } = createCloudAuth({ ...config, publicRegistration: false }, database);
    const response = await auth.handler(new Request("http://127.0.0.1:4310/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:4310" },
      body: JSON.stringify({ name: "Closed", email: "closed@example.test", password: "correct horse battery staple" })
    }));
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { code: string }).code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
  } finally {
    database.close();
  }
});

test("unverified sign-in uses a dedicated verification resend callback", async () => {
  const database = openCloudDatabase(":memory:");
  const mailer = new CloudMailer({ mode: "capture" }, database);
  try {
    const { auth } = createCloudAuth(config, database, { mailer });
    const headers = { "content-type": "application/json", origin: "http://127.0.0.1:4310" };
    const signUp = await auth.handler(new Request("http://127.0.0.1:4310/api/auth/sign-up/email", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Pending",
        email: "pending@example.test",
        password: "correct horse battery staple",
        callbackURL: "http://127.0.0.1:4310/auth/verified"
      })
    }));
    assert.equal(signUp.status, 200);
    database.exec("DELETE FROM cloud_mail_capture");

    const signIn = await auth.handler(new Request("http://127.0.0.1:4310/api/auth/sign-in/email", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: "pending@example.test", password: "correct horse battery staple" })
    }));
    assert.equal(signIn.status, 403);
    assert.equal((await signIn.json() as { code: string }).code, "EMAIL_NOT_VERIFIED");
    const automaticMailCount = database.prepare("SELECT COUNT(*) AS count FROM cloud_mail_capture").get() as { count: number };
    assert.equal(automaticMailCount.count, 0);

    const resend = await auth.handler(new Request("http://127.0.0.1:4310/api/auth/send-verification-email", {
      method: "POST",
      headers,
      body: JSON.stringify({
        email: "pending@example.test",
        callbackURL: "http://127.0.0.1:4310/auth/verified"
      })
    }));
    assert.equal(resend.status, 200);
    const mail = database.prepare("SELECT text_body FROM cloud_mail_capture").get() as { text_body: string };
    const verificationUrl = mail.text_body.match(/https?:\/\/\S+/)?.[0];
    assert.ok(verificationUrl);
    assert.equal(new URL(verificationUrl).searchParams.get("callbackURL"), "http://127.0.0.1:4310/auth/verified");
  } finally {
    await mailer.close();
    database.close();
  }
});

test("Windows login behind a TLS proxy accepts only the configured public token URL", async () => {
  const origin = "https://login.example.test";
  const database = openCloudDatabase(":memory:");
  const settings = { ...config, port: 0, publicBaseUrl: origin, trustedOrigins: [origin] };
  const auth = createCloudAuth(settings, database);
  const app = createCloudApplication({ config: settings, database, ...auth });
  try {
    const { port } = await app.listen();
    const upstream = `http://127.0.0.1:${port}`;
    const email = "windows@example.test", password = "test-proxy-login-only";
    const user = await auth.provisionInvitedUser({ name: "Windows", email, password });
    database.prepare('UPDATE "user" SET emailVerified = 1 WHERE id = ?').run(user.id);
    const client = "corptie-windows", redirect = "corptie://oauth/callback";
    const resource = origin + "/v1", tokenPath = "/api/auth/oauth2/token";
    const sign = sender();
    const headers = { accept: "application/json", "x-forwarded-host": "other.example.test", "x-forwarded-proto": "http" };
    async function exchange(signedOrigin: string) {
      const verifier = "p".repeat(43);
      const query = new URLSearchParams({
        client_id: client, redirect_uri: redirect, response_type: "code", scope: CLOUD_NATIVE_SCOPES.join(" "),
        resource, code_challenge: digest(verifier), code_challenge_method: "S256", state: "s".repeat(43)
      });
      const start = await fetch(upstream + "/api/auth/oauth2/authorize?" + query, { headers, redirect: "error" });
      assert.equal(start.status, 200);
      const page = new URL((await start.json() as { url: string }).url, origin);
      const login = await fetch(upstream + "/api/auth/sign-in/email", {
        method: "POST", redirect: "error", headers: { ...headers, origin, "content-type": "application/json" },
        body: JSON.stringify({ email, password, oauth_query: page.search.slice(1) })
      });
      assert.equal(login.status, 200);
      const code = new URL((await login.json() as { url: string }).url).searchParams.get("code");
      assert.ok(code);
      return fetch(upstream + tokenPath, {
        method: "POST", redirect: "error", headers: { ...headers, dpop: await sign(signedOrigin + tokenPath) },
        body: new URLSearchParams({ client_id: client, resource, grant_type: "authorization_code",
          code, code_verifier: verifier, redirect_uri: redirect })
      });
    }
    const rejected = await exchange(upstream);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json() as { error: string }).error, "invalid_dpop_proof");
    const issued = await exchange(origin);
    assert.equal(issued.status, 200);
    const pair = await issued.json() as { token_type: string; access_token: string };
    assert.equal(pair.token_type, "DPoP");
    const profile = await fetch(upstream + "/v1/account", { headers: {
      authorization: "DPoP " + pair.access_token, dpop: await sign(origin + "/v1/account", "GET", pair.access_token)
    } });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json() as { sub: string }).sub, user.id);
  } finally {
    await app.close();
    database.close();
  }
});

test("native OAuth preserves profile scopes and separates account edits from device access", async (t) => {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localConfig = { ...config, port: address.port, publicBaseUrl: baseUrl, trustedOrigins: [baseUrl] };
  const database = openCloudDatabase(":memory:");
  const mailer = new CloudMailer({ mode: "capture" }, database);
  const cloudAuth = createCloudAuth(localConfig, database, { mailer });
  const application = createCloudApplication({
    config: localConfig,
    database,
    auth: cloudAuth.auth,
    resolvePrincipal: cloudAuth.resolvePrincipal,
    provisionInvitedUser: cloudAuth.provisionInvitedUser,
    verifyOAuthPageQuery: cloudAuth.verifyOAuthPageQuery
  });
  try {
    await application.listen();
    const sign = sender(), other = sender();
    const tokenUrl = baseUrl + "/api/auth/oauth2/token";
    const proofFor = new Map<string, typeof sign>();
    const call = async (input: string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const access = request.headers.get("authorization")?.match(/^DPoP (.+)$/)?.[1];
      const signer = access && proofFor.get(access);
      if (access && signer) {
        request.headers.set("dpop", await signer(baseUrl + new URL(request.url).pathname, request.method, access));
      }
      return fetch(request);
    };
    const email = "device-login@example.test";
    const password = "correct horse battery staple";
    const headers = { "content-type": "application/json", origin: baseUrl };
    const signUp = await call(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST", headers, body: JSON.stringify({ name: "Device", email, password })
    });
    assert.equal(signUp.status, 200);
    database.prepare('UPDATE "user" SET emailVerified = 1 WHERE email = ?').run(email);
    const signIn = await call(`${baseUrl}/api/auth/sign-in/email`, {
      method: "POST", headers, body: JSON.stringify({ email, password })
    });
    assert.equal(signIn.status, 200);
    const cookie = signIn.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
    assert.ok(cookie);
    const verifier = "a".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      client_id: "corptie-ios", redirect_uri: "corptie://oauth/callback", response_type: "code",
      resource: `${baseUrl}/v1`, code_challenge: challenge, code_challenge_method: "S256", state: "b".repeat(43)
    });
    async function authorize(scope: string, clientId = "corptie-ios") {
      query.set("client_id", clientId);
      query.set("scope", scope);
      const authorization = await call(`${baseUrl}/api/auth/oauth2/authorize?${query}`, {
        headers: { cookie }, redirect: "manual"
      });
      assert.equal(authorization.status, 200);
      return exchange(new URL((await authorization.json() as { url: string }).url), clientId);
    }
    async function exchange(callback: URL, clientId: string, key = sign) {
      assert.equal(callback.protocol, "corptie:");
      assert.equal(callback.searchParams.get("state"), query.get("state"));
      const code = callback.searchParams.get("code");
      assert.ok(code);
      const token = await call(tokenUrl, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded",
          ...(clientId !== "other-app" && { dpop: await key(tokenUrl) }) },
        body: new URLSearchParams({
          grant_type: "authorization_code", client_id: clientId, code,
          redirect_uri: "corptie://oauth/callback", code_verifier: verifier, resource: `${baseUrl}/v1`
        })
      });
      if (!token.ok) assert.fail("Token exchange failed: " + token.status + " " + (await token.json() as {error:string}).error);
      const pair = await token.json() as { access_token: string; refresh_token?: string; expires_in: number };
      assert.equal(pair.expires_in, 3600);
      assert.ok(pair.access_token);
      if (clientId !== "other-app") proofFor.set(pair.access_token, key);
      return pair;
    }
    const fullGrant = CLOUD_NATIVE_SCOPES.join(" ");
    // The app starts without a browser cookie. Use the provider's JSON reply
    // and signed query directly, never loading the login page or following a redirect.
    let tablet = "";
    for (const client of ["corptie-ios", "corptie-macos", "corptie-windows"]) {
      const native = new URLSearchParams(query);
      native.set("client_id", client);
      native.set("scope", [...CLOUD_NATIVE_SCOPES].sort().join(" "));
      const start = await call(baseUrl + "/api/auth/oauth2/authorize?" + native, {
        headers: { accept: "application/json" }, redirect: "error"
      });
      assert.equal(start.status, 200);
      const page = new URL((await start.json() as { url: string }).url, baseUrl);
      assert.equal(page.origin, baseUrl);
      assert.equal(page.pathname, "/auth/sign-in");
      assert.ok(page.searchParams.get("sig"));
      for (const [key, value] of native) assert.deepEqual(page.searchParams.getAll(key), [value]);
      const reply = await call(baseUrl + "/api/auth/sign-in/email", {
        method: "POST", headers: { ...headers, accept: "application/json" }, redirect: "error",
        body: JSON.stringify({ email, password, oauth_query: page.search.slice(1) })
      });
      assert.equal(reply.status, 200);
      const callback = new URL((await reply.json() as { url: string }).url);
      assert.equal(callback.hostname, "oauth");
      assert.equal(callback.pathname, "/callback");
      const issued = await exchange(callback, client, other);
      if (client === "corptie-ios") tablet = issued.refresh_token!;
      assert.ok(issued.refresh_token);
      // Exercise the exact app path without a website session or a second login.
      const nativeHeaders = { authorization: "DPoP " + issued.access_token };
      const url = baseUrl + "/v1/account";
      const current = await call(url, { headers: nativeHeaders });
      assert.equal(current.status, 200);
      const { sub } = await current.json() as { sub: string };
      const saved = await call(url, {
        method: "POST", headers: { ...nativeHeaders, "content-type": "application/json" },
        body: JSON.stringify({ subject: sub, name: client })
      });
      assert.equal(saved.status, 200, client);
      const receipt = await saved.json() as { sub: string; name: string };
      assert.equal(receipt.sub, sub);
      assert.equal(receipt.name, client);
      assert.deepEqual(await (await call(url, { headers: nativeHeaders })).json(), receipt);
    }
    const { access_token: accessToken, refresh_token: refreshToken } = await authorize(fullGrant);
    assert.ok(refreshToken);
    const claims = database.prepare("SELECT id,login_session AS sid,scopes AS scope,resource FROM native_grants WHERE refresh_hash=?")
      .get(digest(refreshToken)) as {id:string;sid:string;scope:string;resource:string};
    assert.equal(claims.resource, baseUrl + "/v1");
    assert.ok(claims.sid);
    for (const scope of ["openid", "profile", "email"]) assert.ok(claims.scope.split(" ").includes(scope));
    const authHeaders = { authorization: "DPoP " + accessToken };
    const accountUrl = baseUrl + "/v1/account";
    const anonymous = await call(accountUrl);
    assert.equal(anonymous.status, 401);
    const profile = await call(accountUrl, { headers: authHeaders });
    assert.equal(profile.status, 200);
    assert.equal(profile.headers.get("cache-control"), "no-store");
    const info = await profile.json() as { sub: string; email: string; created_at: string; email_verified: boolean };
    assert.ok(info.sub && info.created_at);
    assert.ok(Number.isFinite(Date.parse(info.created_at)));
    assert.equal(info.email, email);
    assert.equal(info.email_verified, true);
    const legacy = await fetch(accountUrl, { headers: { authorization: "Bearer " + accessToken } });
    assert.equal(legacy.status, 401);
    const proof = await sign(accountUrl, "GET", accessToken);
    const replay = () => fetch(accountUrl, { headers: { ...authHeaders, dpop: proof } });
    assert.equal((await replay()).status, 200);
    assert.equal((await replay()).status, 401);
    for (const dpop of [await other(accountUrl, "GET", accessToken), await sign(accountUrl, "GET", "another"),
      await sign(accountUrl, "PUT", accessToken), await sign(accountUrl + "/other", "GET", accessToken),
      await sign(accountUrl, "GET", accessToken, Math.floor(Date.now()/1000) - 180)]) {
      assert.equal((await fetch(accountUrl, {headers: {...authHeaders, dpop}})).status, 401);
    }
    const scopedRead = async (scope: string) => call(accountUrl, {
      headers: { authorization: "DPoP " + (await authorize(scope)).access_token }
    });
    assert.equal((await scopedRead("devices:read")).status, 403);
    const limited = await scopedRead("openid profile devices:read");
    assert.equal(limited.status, 200);
    const limitedInfo = await limited.json() as Record<string, unknown>;
    assert.equal(limitedInfo.sub, info.sub);
    assert.ok(!("email" in limitedInfo) && !("email_verified" in limitedInfo));
    assert.doesNotMatch(JSON.stringify(info), /password|session|token/i);
    const change = (data: object, extras: Record<string, string> = {}) => call(accountUrl, {
      method: "POST", headers: { ...headers, cookie, ...extras },
      body: JSON.stringify({ subject: info.sub, name: "新名字", ...data })
    });
    const editAsApp = (token: string, data: object) => call(accountUrl, {
      method: "POST", headers: { "content-type": "application/json", authorization: (proofFor.has(token) ? "DPoP " : "Bearer ") + token },
      body: JSON.stringify({ subject: info.sub, name: "App", ...data })
    });
    new NativeOAuthClientRegistry(database, baseUrl + "/v1").register({
      clientId: "other-app", name: "Other", redirectUris: ["corptie://oauth/callback"]
    });
    const otherApp = await authorize(fullGrant, "other-app");
    const readOnly = await authorize("openid profile email devices:read");
    async function assertDenied(result: Response, code: string) {
      assert.equal(result.status, 403);
      assert.equal((await result.json() as { code: string }).code, code);
    }
    await assertDenied(await editAsApp(otherApp.access_token, {}), "PROFILE_WRITE_FORBIDDEN");
    await assertDenied(await editAsApp(readOnly.access_token, {}), "PROFILE_WRITE_FORBIDDEN");
    await assertDenied(await editAsApp(accessToken, { subject: "other" }), "ACCOUNT_SUBJECT_MISMATCH");
    await assertDenied(await change({}, authHeaders), "AUTHORIZATION_DENIED");
    assert.equal((await change({ subject: "other" })).status, 403);
    assert.equal((await change({}, { origin: "https://other.example.test" })).status, 403);
    assert.deepEqual(await (await call(accountUrl, { headers: authHeaders })).json(), info);
    for (const invalid of [{ email: "change@example.test" }, { name: "a\nb" }, { name: "  " }, { name: "a".repeat(101) },
      { picture: "data:image/jpeg;base64,/9j/2Q==" }, { picture: "https://attacker.example.test/image" }]) {
      assert.equal((await change(invalid)).status, 400);
    }
    const input = await sharp({ create: { width: 220, height: 192, channels: 3, background: "teal" } })
      .jpeg().withExif({ IFD0: { Artist: "remove" } }).toBuffer();
    const upload = await change({ picture: "data:image/jpeg;base64," + input.toString("base64") });
    assert.equal(upload.status, 200);
    const updated = await upload.json() as { picture: string; name: string };
    assert.equal(updated.name, "新名字");
    const metadata = await sharp(Buffer.from(updated.picture.split(",")[1]!, "base64")).metadata();
    assert.deepEqual([metadata.width, metadata.height, metadata.exif], [192, 192, undefined]);
    assert.deepEqual(await (await call(accountUrl, { headers: authHeaders })).json(), updated);
    assert.equal((await change({ name: "保留头像" })).status, 200);
    assert.equal((await (await call(accountUrl, { headers: { cookie } })).json() as typeof updated).picture, updated.picture);
    assert.equal((await change({ picture: null })).status, 200);
    assert.equal(database.prepare("SELECT count(*) AS n FROM cloud_account_avatars").get()!.n, 0);
    const device = {
      id: "a64d49ad-eb0f-44bc-bfe8-048b7cf79d96", kind: "mobile", formFactor: "phone",
      displayName: "Test iPhone", publicKeyAlgorithm: "X25519", publicKey: Buffer.alloc(32, 7).toString("base64")
    };
    const registered = await call(`${baseUrl}/v1/devices`, {
      method: "POST",
      headers: { authorization: `DPoP ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(device)
    });
    assert.equal(registered.status, 201, JSON.stringify(await registered.json()));
    const listed = await call(`${baseUrl}/v1/devices`, {
      headers: { authorization: `DPoP ${accessToken}` }
    });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json() as {devices: { formFactor: string }[]}).devices[0]?.formFactor, "phone");

    // A client that already saved a new identity must be able to sign in
    // without logging out (which would revoke the original device).
    const mac = {
      id: "b499c616-d2e2-4ace-b059-415ea5b0e8e4", kind: "mac", displayName: "Test Mac",
      publicKeyAlgorithm: "X25519", publicKey: Buffer.alloc(32, 8).toString("base64")
    };
    const registerMac = (token: string) => call(baseUrl + "/v1/devices", {
      method: "POST", headers: { ...headers, authorization: (proofFor.has(token) ? "DPoP " : "Bearer ") + token }, body: JSON.stringify(mac)
    });
    const denied = await registerMac(accessToken);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { code: string }).code, "DEVICE_SESSION_BOUND");
    assert.equal((await scopedRead("openid profile devices:read")).status, 200);
    const devicesURL = baseUrl + "/v1/devices";
    const readDevices = async () => {
      const result = await call(devicesURL, { headers: authHeaders });
      assert.equal(result.status, 200);
      return (await result.json() as { devices: { id: string; publicKey: string; revokedAt: string | null }[] }).devices;
    };
    assert.deepEqual((await readDevices()).map(d => d.id), [device.id]);
    query.set("scope", fullGrant);
    for (const client of ["corptie-ios", "corptie-macos"]) {
      query.set("client_id", client);
      // fetch adds Sec-Fetch-Mode: cors, which asks the provider for JSON.
      // Keep the legacy browser redirect working for already released clients.
      const login = await new Promise<IncomingMessage>((resolve, reject) => {
        get(baseUrl + "/api/auth/oauth2/authorize?" + query, {
          headers: { cookie, accept: "text/html", "sec-fetch-mode": "navigate" }
        }, resolve).on("error", reject);
      });
      login.resume();
      assert.equal(login.statusCode, 302);
      assert.ok(login.headers.location);
      const page = new URL(login.headers.location, baseUrl);
      assert.equal(page.pathname, "/auth/sign-in");
      assert.equal(page.searchParams.get("prompt"), "login");
      assert.equal((await call(page)).status, 200);
      if (client === "corptie-ios") continue;
      const fresh = await call(baseUrl + "/api/auth/sign-in/email", {
        method: "POST", headers: { ...headers, cookie },
        body: JSON.stringify({ email, password, oauth_query: page.searchParams.toString() })
      });
      assert.equal(fresh.status, 200);
      const { access_token: freshToken } = await exchange(new URL((await fresh.json() as { url: string }).url), client);
      assert.equal((await editAsApp(freshToken, { name: "Mac" })).status, 200);
      assert.equal((await registerMac(freshToken)).status, 201);
      assert.equal((await registerMac(freshToken)).status, 201);
    }
    const after = await readDevices();
    assert.equal(after.length, 2);
    assert.ok(after.every(d => d.revokedAt === null));
    assert.equal(after.find(d => d.id === device.id)?.publicKey, device.publicKey);
    assert.equal(after.find(d => d.id === mac.id)?.publicKey, mac.publicKey);
    database.prepare('UPDATE "session" SET createdAt = ? WHERE id = ?')
      .run(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), claims.sid);
    assert.equal((await change({ name: "Website" })).status, 200);
    assert.equal((await editAsApp(accessToken, { picture: "data:image/jpeg;base64," + input.toString("base64") })).status, 200);
    assert.equal((await call(devicesURL + "/" + device.id, {
      method:"DELETE", headers:{authorization:"DPoP " + readOnly.access_token}
    })).status, 403);
    const refresh = async (secret = refreshToken, key = sign, extra: Record<string,string> = {}, proof?: string) =>
      fetch(tokenUrl, {
        method: "POST", headers: { dpop: proof ?? await key(tokenUrl) },
        body: new URLSearchParams({ grant_type:"refresh_token", client_id:"corptie-ios", refresh_token:secret!,
          resource:baseUrl + "/v1", ...extra })
      });
    // No website session survives. A new proof recovers even after a lost response.
    database.prepare('DELETE FROM "session" WHERE id=?').run(claims.sid);
    assert.equal((await call(accountUrl, {headers:authHeaders})).status, 200);
    const used = await sign(tokenUrl);
    assert.equal((await refresh(refreshToken, sign, {}, used)).status, 200);
    assert.equal((await refresh(refreshToken, sign, {}, used)).status, 400);
    assert.equal((await refresh(refreshToken, other)).status, 400);
    assert.equal((await refresh(refreshToken, sign, {scope:"devices:read"})).status, 400);
    const startTime = Date.now(), day = 86_400_000;
    t.mock.timers.enable({apis:["Date"], now:startTime});
    let renewed = "";
    for (const offset of [11_000, 3_600_000, 7*day, 30*day, 209*day, 365*day]) {
      t.mock.timers.setTime(startTime + offset);
      const result = await refresh();
      assert.equal(result.status, 200);
      const next = await result.json() as {access_token:string;refresh_token?:string;expires_in:number;grant_expires_at:number};
      assert.equal(next.refresh_token, undefined);
      assert.equal(next.expires_in, 3600);
      assert.equal(next.grant_expires_at, startTime + offset + NATIVE_IDLE_MS);
      assert.notEqual(next.access_token, renewed);
      renewed = next.access_token;
      proofFor.set(renewed, sign);
      assert.equal((await call(accountUrl, { headers:{ authorization:"DPoP " + renewed } })).status, 200);
      assert.equal((await refresh(tablet, other)).status, 200);
    }
    const relayURL = baseUrl + "/v1/relay";
    const socket = new WebSocket(relayURL.replace("http:", "ws:") + "?role=client&deviceId=" + device.id, {
      headers:{authorization:"DPoP " + renewed, dpop: await sign(relayURL, "GET", renewed)}
    });
    const [ready] = await once(socket, "message");
    assert.equal(JSON.parse(String(ready)).type, "ready");
    const closed = once(socket, "close");
    const rename = await editAsApp(renewed, { name: "Updated" });
    assert.equal(rename.status, 200);
    assert.equal((await rename.json() as typeof updated).picture, updated.picture);
    const reset = await editAsApp(renewed, { picture: null });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json() as typeof updated).picture, null);

    const remove = (id: string, headers: Record<string, string>) => call(devicesURL + "/" + id, {
      method: "DELETE", headers
    });
    assert.equal((await remove(device.id, { cookie })).status, 403);
    assert.equal((await remove(device.id, { cookie, origin: baseUrl, ...authHeaders })).status, 403);
    const removed = await remove(device.id, { authorization: "DPoP " + renewed });
    assert.equal(removed.status, 200);
    assert.ok((await removed.json() as { device: { revokedAt: string } }).device.revokedAt);
    assert.equal((await closed)[0], 4003);
    assert.equal((await refresh(tablet, other)).status, 200);
    const afterRevocation = await refresh();
    assert.equal(afterRevocation.status, 400);
    assert.equal((await afterRevocation.json() as { error: string }).error, "invalid_grant");
    assert.equal((await remove(mac.id, authHeaders)).status, 401);
    assert.equal((await editAsApp(renewed, { name: "Revoked" })).status, 401);
    assert.equal(database.prepare('SELECT name FROM "user" WHERE id = ?').get(info.sub)!.name, "App");
    const tampered = await call(`${baseUrl}/v1/devices`, {
      headers: { authorization: `Bearer ${accessToken.slice(0, -2)}aa` }
    });
    assert.equal(tampered.status, 401);
    t.mock.timers.setTime(Date.now() + NATIVE_IDLE_MS);
    const idle = await refresh(tablet, other);
    assert.equal(idle.status, 400);
    assert.deepEqual(await idle.json(), {error:"invalid_grant", reason:"GRANT_EXPIRED"});
  } finally {
    await application.close();
    await mailer.close();
    database.close();
  }
});

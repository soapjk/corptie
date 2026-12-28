import assert from "node:assert/strict";
import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openCloudDatabase } from "../src/database.js";
import { CloudDeviceService } from "../src/devices.js";
import { CLOUD_NATIVE_SCOPES, NativeOAuthClientRegistry } from "../src/oauthClients.js";
import { nativePrincipal, tokenEndpoint } from "../src/nativeGrants.js";
import { digest, sender } from "./nativeProof.js";

test("v5 upgrade requires the original device and recovers after commit without reviving revoked sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "corptie-migration-"));
  const path = join(root, "fixture.sqlite");
  let db = openCloudDatabase(path);
  try {
    const origin = "https://cloud.example.test", resource = origin + "/v1", url = origin + "/api/auth/oauth2/token";
    new NativeOAuthClientRegistry(db, resource).ensureFirstPartyClients();
    db.exec(`DROP TABLE native_access; DROP TABLE native_grants; DROP TABLE native_proofs;
      DROP TABLE native_upgrades; DELETE FROM cloud_schema_migrations WHERE version=6;`);
    const now = new Date().toISOString(), later = new Date(Date.now() + 60_000).toISOString();
    db.prepare("INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('a','A','a@example.test',1,?,?)")
      .run(now, now);
    db.prepare("INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES ('s',?,'login',?,?,'a')")
      .run(new Date(Date.now()-1000).toISOString(), now, now);
    const keys = generateKeyPairSync("x25519");
    const id = randomUUID();
    const originalKey = Buffer.from(keys.publicKey.export({format:"jwk"}).x!, "base64url").toString("base64");
    db.prepare("INSERT INTO cloud_devices(id,account_id,kind,display_name,public_key_algorithm,public_key,auth_source," +
      "created_at,updated_at,last_seen_at,authorization_session_id) VALUES (?,'a','mobile','iPhone','X25519',?,'cloud_account',?,?,?,'s')")
      .run(id, originalKey, now, now, now);
    for (const secret of ["original", "revoked", "expired"]) {
      db.prepare(`INSERT INTO oauthRefreshToken(id,token,clientId,sessionId,userId,expiresAt,createdAt,scopes,resources,revoked)
        VALUES (?,?,'corptie-ios','s','a',?,?,?,?,?)`)
        .run(randomUUID(), digest(secret), secret === "expired" ? now : later, now, JSON.stringify(CLOUD_NATIVE_SCOPES),
          JSON.stringify([resource]), secret === "revoked" ? now : null);
    }
    db.close();
    db = openCloudDatabase(path);
    assert.equal(db.prepare("SELECT count(*) AS n FROM native_upgrades").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM oauthRefreshToken WHERE revoked IS NULL").get()?.n, 0);
    let devices = new CloudDeviceService(db);
    const sign = sender(), wrong = sender();
    let transfers = 0;
    const submit = async (extra:Record<string,string> = {}, signer = sign) => {
      const request = new Request(url, {method:"POST", headers:{DPoP:await signer(url)},
        body:new URLSearchParams({grant_type:"urn:corptie:device-upgrade", client_id:"corptie-ios", resource,
          device_id:id, refresh_token:"original", ...extra})});
      return tokenEndpoint(db, origin, devices, request, async () => { throw Error("old token path"); },
        () => { transfers++; });
    };
    assert.equal((await submit({refresh_token:"revoked"})).status, 400);
    assert.equal((await submit({grant_type:"refresh_token", device_id:""})).status, 400);
    const begin = async () => (await (await submit()).json() as {
      challenge:{challengeId:string;publicKey:string}
    }).challenge;
    const first = await begin();
    assert.equal((await submit({challenge_id:first.challengeId, proof:Buffer.alloc(32).toString("base64")})).status, 400);
    const {challengeId, publicKey} = await begin();
    const peer = createPublicKey({format:"jwk", key:{kty:"OKP", crv:"X25519", x:Buffer.from(publicKey, "base64").toString("base64url")}});
    const shared = diffieHellman({privateKey:keys.privateKey,publicKey:peer});
    const proof = Buffer.from(hkdfSync("sha256", shared, challengeId, "corptie-cloud-renewal-v1\n" + id, 32)).toString("base64");
    assert.equal((await submit({challenge_id:challengeId, proof})).status, 200);
    db.close();
    db = openCloudDatabase(path);
    devices = new CloudDeviceService(db);
    const retry = await submit();
    assert.equal(retry.status, 200);
    assert.equal(transfers, 1);
    assert.equal((await submit({}, wrong)).status, 400);
    assert.equal(db.prepare("SELECT count(*) AS n FROM native_grants").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM native_upgrades").get()?.n, 0);
    const {access_token:access} = await retry.json() as {access_token:string};
    const auth = async () => nativePrincipal(db, origin, new Request(resource + "/devices", {headers:{
      authorization:"DPoP " + access, DPoP:await sign(resource + "/devices", "GET", access)
    }}), ["devices:manage"]);
    const principal = await auth();
    const current = new CloudDeviceService(db);
    const preserved = current.getAuthorizedForAccount("a", id, principal.authorizationSessionId);
    assert.equal(preserved?.createdAt, now);
    assert.equal(preserved?.publicKey, originalKey);
    current.revokeAccount("a", "password_recovery");
    await assert.rejects(auth(), {code:"GRANT_REVOKED"});
    assert.deepEqual(await (await submit()).json(), {error:"invalid_grant",reason:"GRANT_REVOKED"});
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

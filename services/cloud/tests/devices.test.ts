import assert from "node:assert/strict";
import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import test from "node:test";
import { openCloudDatabase } from "../src/database.js";
import {
  CloudDeviceService,
  DeviceConflictError,
  createTestDeviceInput
} from "../src/devices.js";

test("a new session can only renew its own active registration with a fresh device proof", () => {
  const database = openCloudDatabase(":memory:");
  try {
    let now = new Date("2026-12-20T00:00:00.000Z");
    const service = new CloudDeviceService(database, () => now);
    const keys = generateKeyPairSync("x25519");
    const input = createTestDeviceInput({
      kind: "mac", displayName: "Mac mini",
      publicKey: Buffer.from(keys.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64")
    });
    const original = service.register("a", "old", input);
    const duplicate = createTestDeviceInput({ kind: "mac", publicKey: input.publicKey, displayName: "Renamed Mac" });
    assert.throws(() => service.register("a", "another", duplicate), DeviceConflictError);
    assert.deepEqual(service.listForAccount("a"), [original]);
    const other = service.register("a", "other", createTestDeviceInput({ kind: "mac", displayName: "Mac mini" }));
    const begin = { ...input, renewal: { step: "begin" as const } };
    const prove = (session: string) => {
      const { challenge } = service.renew("a", session, begin);
      assert.ok(challenge);
      const key = createPublicKey({ format: "jwk", key: {
        kty: "OKP", crv: "X25519", x: Buffer.from(challenge.publicKey, "base64").toString("base64url")
      } });
      const shared = diffieHellman({ privateKey: keys.privateKey, publicKey: key });
      const proof = Buffer.from(hkdfSync("sha256", shared, challenge.challengeId,
        "corptie-cloud-renewal-v1\n" + original.id, 32)).toString("base64");
      return { ...input, renewal: { step: "finish" as const, challengeId: challenge.challengeId, proof } };
    };
    assert.equal(service.renew("a", "old", begin).transferred, false);
    assert.throws(() => service.register("a", "new", input), DeviceConflictError);
    assert.throws(() => service.register("a", "old", { ...input, publicKey: other.publicKey }), DeviceConflictError);
    assert.throws(() => service.renew("b", "new", begin), DeviceConflictError);
    assert.throws(() => service.renew("a", "new", { ...begin, kind: "mobile" }), DeviceConflictError);
    assert.throws(() => service.renew("a", "new", { ...begin, publicKey: other.publicKey }), DeviceConflictError);
    const invalid = prove("new");
    invalid.renewal.proof = Buffer.alloc(32).toString("base64");
    assert.throws(() => service.renew("a", "new", invalid), DeviceConflictError);
    assert.throws(() => service.renew("a", "different", prove("new")), DeviceConflictError);
    assert.throws(() => service.renew("a", "other", prove("other")), DeviceConflictError);
    const expired = prove("new");
    now = new Date(now.getTime() + 60_000);
    assert.throws(() => service.renew("a", "new", expired), DeviceConflictError);
    assert.equal(service.getAuthorizedForAccount("a", input.id, "old")?.id, original.id);

    const race = prove("concurrent");
    const valid = prove("new");
    const renewed = service.renew("a", "new", valid);
    assert.equal(renewed.transferred, true);
    assert.equal(renewed.device?.id, original.id);
    assert.equal(renewed.device?.createdAt, original.createdAt);
    assert.equal(renewed.device?.publicKey, original.publicKey);
    assert.equal(service.getAuthorizedForAccount("a", input.id, "old"), null);
    assert.equal(service.getAuthorizedForAccount("a", input.id, "new")?.id, original.id);
    assert.equal(service.getAuthorizedForAccount("a", other.id, "other")?.id, other.id);
    assert.throws(() => service.renew("a", "new", valid), DeviceConflictError);
    assert.throws(() => service.renew("a", "concurrent", race), DeviceConflictError);
    assert.throws(() => service.register("a", "old", input), DeviceConflictError);
    service.register("a", "new", { ...input, displayName: "Renamed" });
    assert.equal(service.listForAccount("a").length, 2);
    const late = prove("later");
    service.revokeDevice("a", input.id);
    assert.throws(() => service.renew("a", "later", late), DeviceConflictError);
    assert.throws(() => service.renew("a", "later", begin), DeviceConflictError);
    assert.equal(service.listForAccount("a").filter(d => !d.revokedAt).length, 1);
  } finally {
    database.close();
  }
});

test("devices are account-isolated and cannot be claimed by another account", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const service = new CloudDeviceService(database, () => new Date("2026-10-03T00:00:00.000Z"));
    const input = createTestDeviceInput();
    const device = service.register("account:a", "session:a", input);

    assert.equal(device.accountId, "account:a");
    assert.equal(service.listForAccount("account:b").length, 0);
    assert.throws(() => service.register("account:b", "session:b", input), DeviceConflictError);
  } finally {
    database.close();
  }
});

test("authenticated device icons survive restarts and incomplete registrations without changing identity", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const service = new CloudDeviceService(database);
    const input = createTestDeviceInput({ kind: "mac" });
    const mac = service.register("account:a", "session:a", { ...input, deviceIcon: "mac-mini" });
    assert.equal(mac.deviceIcon, "mac-mini");
    assert.equal(service.getAuthorizedForAccount("account:a", mac.id, "session:a")?.deviceIcon, "mac-mini");
    assert.throws(() => service.register("account:b", "session:b", { ...input, deviceIcon: "imac" }), DeviceConflictError);
    assert.equal(service.listForAccount("account:a")[0]?.deviceIcon, "mac-mini");
    assert.equal(new CloudDeviceService(database).getForAccount("account:a", mac.id)?.deviceIcon, "mac-mini");
    assert.equal(service.register("account:a", "session:a", { ...input, deviceIcon: "iphone" }).deviceIcon, "mac-mini");
    assert.equal(service.register("account:a", "session:a", { ...input, deviceIcon: "mac" }).deviceIcon, "mac-mini");
    const mobile = createTestDeviceInput({ kind: "mobile", publicKey: Buffer.alloc(32, 8).toString("base64") });
    const tablet = service.register("account:a", "session:c", { ...mobile, deviceIcon: "ipad" });
    assert.equal(tablet.deviceIcon, "ipad");
    assert.equal(tablet.formFactor, "tablet");
    assert.equal(service.register("account:a", "session:c", mobile).deviceIcon, "ipad");
    const phone = service.register("account:a", "session:d", createTestDeviceInput({
      kind: "mobile", formFactor: "phone", publicKey: Buffer.alloc(32, 9).toString("base64")
    }));
    const reopened = new CloudDeviceService(database);
    assert.equal(reopened.getAuthorizedForAccount("account:a", tablet.id, "session:c")?.deviceIcon, "ipad");
    assert.equal(reopened.getAuthorizedForAccount("account:a", phone.id, "session:d")?.deviceIcon, "iphone");
    assert.equal(reopened.getAuthorizedForAccount("account:a", tablet.id, "session:d"), null);
    assert.equal(reopened.getForAccount("account:b", phone.id), null);
    assert.equal(reopened.revokeDevice("account:a", tablet.id).deviceIcon, undefined);
    assert.equal(reopened.listForAccount("account:a").find(d => d.id === phone.id)?.deviceIcon, "iphone");
  } finally {
    database.close();
  }
});

test("Swift uppercase UUIDs match lowercase relay and revocation requests", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const service = new CloudDeviceService(database);
    const input = createTestDeviceInput({ id: "A64D49AD-EB0F-44BC-BFE8-048B7CF79D96" });
    const first = service.register("account:a", "session:a", input);
    assert.equal(service.getAuthorizedForAccount("account:a", input.id.toLowerCase(), "session:a")?.id, first.id);
    const second = service.register("account:a", "session:a", { ...input, id: input.id.toLowerCase() });
    assert.equal(second.id, first.id);
    assert.equal(service.listForAccount("account:a").length, 1);
    assert.throws(
      () => service.register("account:b", "session:b", { ...input, id: input.id.toLowerCase() }),
      DeviceConflictError
    );
    assert.equal(service.revokeDevice("account:a", input.id.toLowerCase()).revokedAt !== null, true);
  } finally {
    database.close();
  }
});

test("device revocation is durable, idempotent, and prevents identifier reuse", () => {
  const database = openCloudDatabase(":memory:");
  try {
    let now = new Date("2026-10-03T00:00:00.000Z");
    const service = new CloudDeviceService(database, () => now);
    const input = createTestDeviceInput();
    service.register("account:a", "session:a", input);

    now = new Date("2026-10-03T00:01:00.000Z");
    const first = service.revokeDevice("account:a", input.id);
    const second = service.revokeDevice("account:a", input.id);
    assert.equal(first.revokedAt, now.toISOString());
    assert.equal(second.authEpoch, 2);
    assert.throws(() => service.register("account:a", "session:a2", input), DeviceConflictError);
  } finally {
    database.close();
  }
});

test("account-wide recovery increments the account epoch and revokes every device", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const service = new CloudDeviceService(database);
    service.register("account:a", "session:a", createTestDeviceInput());
    service.register("account:a", "session:b", createTestDeviceInput({
      publicKey: Buffer.alloc(32, 8).toString("base64")
    }));

    assert.equal(service.revokeAccount("account:a"), 2);
    assert.equal(service.listForAccount("account:a").every((device) => device.revokedAt !== null), true);
  } finally {
    database.close();
  }
});

test("one authorization session binds one active device and revocation invalidates its OAuth credentials", () => {
  const database = openCloudDatabase(":memory:");
  try {
    const service = new CloudDeviceService(database);
    const first = createTestDeviceInput();
    service.register("account:a", "session:a", first);
    assert.equal(service.getAuthorizedForAccount("account:a", first.id, "session:other"), null);
    assert.throws(
      () => service.register("account:a", "session:a", createTestDeviceInput()),
      DeviceConflictError
    );

    const now = new Date().toISOString();
    database.prepare(`
      INSERT INTO user(id, name, email, emailVerified, createdAt, updatedAt)
      VALUES ('account:a', 'A', 'a@example.test', 1, ?, ?)
    `).run(now, now);
    database.prepare(`
      INSERT INTO session(id, expiresAt, token, createdAt, updatedAt, userId)
      VALUES ('session:a', ?, 'session-token', ?, ?, 'account:a')
    `).run(new Date(Date.now() + 60_000).toISOString(), now, now);
    database.prepare(`
      INSERT INTO oauthClient(id, clientId, redirectUris)
      VALUES ('client:a', 'corptie-ios', '["corptie://oauth/callback"]')
    `).run();
    database.prepare(`
      INSERT INTO oauthRefreshToken(id, token, clientId, sessionId, userId, expiresAt, createdAt, scopes)
      VALUES ('refresh:a', 'refresh-token', 'corptie-ios', 'session:a', 'account:a', ?, ?, '[]')
    `).run(new Date(Date.now() + 60_000).toISOString(), now);

    service.revokeDevice("account:a", first.id);
    assert.equal(database.prepare(`SELECT id FROM session WHERE id = 'session:a'`).get(), undefined);
    const refresh = database.prepare(`SELECT revoked FROM oauthRefreshToken WHERE id = 'refresh:a'`).get() as { revoked: string };
    assert.equal(typeof refresh.revoked, "string");
    assert.equal(service.getAuthorizedForAccount("account:a", first.id, "session:a")?.revokedAt !== null, true);
  } finally {
    database.close();
  }
});

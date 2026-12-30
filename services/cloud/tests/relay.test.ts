import { loadDownloadCatalog } from "../src/downloads.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { WebSocket, type RawData } from "ws";
import { createCloudApplication } from "../src/application.js";
import type { CloudPrincipal } from "../src/auth.js";
import type { CloudConfig } from "../src/config.js";
import { openCloudDatabase } from "../src/database.js";
import { CloudDeviceService, createTestDeviceInput } from "../src/devices.js";
import { NativeOAuthClientRegistry } from "../src/oauthClients.js";
import { uuidToBytes } from "../src/relay.js";

const config: CloudConfig = {
  downloads: loadDownloadCatalog({}),
  host: "127.0.0.1",
  port: 0,
  databasePath: ":memory:",
  publicBaseUrl: "http://127.0.0.1",
  authSecret: "9xS!4oz1N%r6Cb0Ye8Va3Qn7Tu5Kf2Wh",
  adminToken: "0yT!5pa2O^s7Dc1Zf9Wb4Ro8Uv6Lg3Xi",
  publicRegistration: true,
  trustedOrigins: ["http://127.0.0.1"],
  logLevel: "error",
  maxJsonBytes: 65_536,
  relayMaxFrameBytes: 262_144,
  relayMaxQueuedBytes: 1_048_576,
  relayHeartbeatMs: 30_000,
  version: "test",
  environment: "test",
  mail: { mode: "capture" }
};

function grants(db: ReturnType<typeof openCloudDatabase>, account: string, clients: Record<string, string>) {
  new NativeOAuthClientRegistry(db, config.publicBaseUrl + "/v1").ensureFirstPartyClients();
  db.prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES (?, 'A', 'a@example.test',1,0,0)").run(account);
  for (const [id, client] of Object.entries(clients)) {
    db.prepare(`INSERT INTO native_grants(id,account_id,client_id,login_session,thumbprint,scopes,resource,
      created_ms,refreshed_ms,expires_ms) VALUES (?,?,?,?,'test','connections:write','test',0,0,?)`)
      .run(id, account, client, id, Date.now()+60000);
  }
}

test("Relay isolates late frames after revocation while rejecting nonparticipants and unknown connections", { timeout: 10_000 }, async () => {
  const database = openCloudDatabase(":memory:");
  const devices = new CloudDeviceService(database);
  const accountId = "account:relay";
  grants(database, accountId, {"session:mac":"corptie-macos", "session:mobile":"corptie-ios", "session:tablet":"corptie-ios"});
  const mac = devices.register(accountId, "session:mac", createTestDeviceInput({
    id: randomUUID().toUpperCase(), kind: "mac", displayName: "Mac", deviceIcon: "mac-mini"
  }));
  const mobile = devices.register(accountId, "session:mobile", createTestDeviceInput({
    id: randomUUID().toUpperCase(),
    kind: "mobile",
    formFactor: "phone",
    displayName: "Phone",
    publicKey: Buffer.alloc(32, 9).toString("base64")
  }));
  const tablet = devices.register(accountId, "session:tablet", createTestDeviceInput({
    id: randomUUID().toUpperCase(), kind: "mobile", displayName: "Tablet",
    publicKey: Buffer.alloc(32, 10).toString("base64")
  }));
  const application = createCloudApplication({
    config,
    database,
    auth: { handler: async () => new Response(null, { status: 404 }) },
    resolvePrincipal: async (request, scopes): Promise<CloudPrincipal> => ({
      accountId: request.headers.get("x-test-account") ?? "",
      authorizationSessionId: request.headers.get("x-test-session") ?? "",
      scopes: new Set(scopes)
    }),
    provisionInvitedUser: async () => { throw new Error("unused"); }
  });
  let macSocket: WebSocket | undefined;
  let mobileSocket: WebSocket | undefined;
  let tabletSocket: WebSocket | undefined;
  try {
    const address = await application.listen();
    const relayUrl = `ws://127.0.0.1:${address.port}/v1/relay`;
    macSocket = new WebSocket(`${relayUrl}?role=host&deviceId=${mac.id.toLowerCase()}`, {
      headers: { "x-test-account": accountId, "x-test-session": "session:mac" }
    });
    mobileSocket = new WebSocket(`${relayUrl}?role=client&deviceId=${mobile.id.toLowerCase()}`, {
      headers: { "x-test-account": accountId, "x-test-session": "session:mobile" }
    });
    const macReady = nextJson(macSocket);
    const mobileReady = nextJson(mobileSocket);
    await Promise.all([nextOpen(macSocket), nextOpen(mobileSocket)]);
    assert.equal((await macReady).type, "ready");
    assert.equal((await mobileReady).type, "ready");

    const incoming = nextJson(macSocket);
    const connected = nextJson(mobileSocket);
    mobileSocket.send(JSON.stringify({ type: "connect", targetDeviceId: mac.id.toLowerCase(), requestId: "request:one" }));
    const mobileControl = await connected;
    const macControl = await incoming;
    assert.equal(mobileControl.type, "connected");
    assert.equal(macControl.type, "incoming");
    assert.equal((mobileControl.peer as { id: string }).id, mac.id);
    assert.equal((macControl.peer as { id: string }).id, mobile.id);
    assert.equal((mobileControl.peer as { deviceIcon: string }).deviceIcon, "mac-mini");
    assert.equal((macControl.peer as { deviceIcon: string }).deviceIcon, "iphone");

    const connectionId = mobileControl.connectionId as string;
    const opaqueCiphertext = Buffer.from("this-is-test-ciphertext-not-business-plaintext");
    const frame = Buffer.concat([Buffer.from([2]), uuidToBytes(connectionId), opaqueCiphertext]);
    const received = nextBinary(macSocket);
    mobileSocket.send(frame, { binary: true });
    assert.deepEqual(await received, frame);

    tabletSocket = new WebSocket(`${relayUrl}?role=client&deviceId=${tablet.id.toLowerCase()}`, {
      headers: { "x-test-account": accountId, "x-test-session": "session:tablet" }
    });
    const tabletReady = nextJson(tabletSocket);
    await nextOpen(tabletSocket);
    assert.equal((await tabletReady).type, "ready");
    const tabletConnected = nextJson(tabletSocket);
    const tabletIncoming = nextJson(macSocket);
    tabletSocket.send(JSON.stringify({ type: "connect", targetDeviceId: mac.id.toLowerCase() }));
    const tabletConnectionId = (await tabletConnected).connectionId as string;
    await tabletIncoming;

    const mobileClosed = nextClose(mobileSocket);
    const revokedNotice = nextJson(macSocket);
    const disconnectedNotice = new Promise<Record<string, unknown>>(resolve => {
      const listener = (data: RawData, binary: boolean) => {
        if (binary) return;
        const control = JSON.parse(data.toString());
        if (control.type !== "disconnected") return;
        macSocket!.removeListener("message", listener);
        resolve(control);
      };
      macSocket!.on("message", listener);
    });
    const revoked = await fetch(`http://127.0.0.1:${address.port}/v1/devices/${mobile.id.toLowerCase()}`, {
      method: "DELETE",
      headers: { "x-test-account": accountId }
    });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revokedNotice, { type: "device_revoked", deviceId: mobile.id });
    assert.equal((await mobileClosed).code, 4003);
    assert.equal((await disconnectedNotice).connectionId, connectionId);

    // A late Mac frame for the revoked phone must not tear down the Mac socket
    // or the unrelated tablet connection. Ordering is verified by the next frame.
    const tabletFrame = Buffer.concat([Buffer.from([2]), uuidToBytes(tabletConnectionId), opaqueCiphertext]);
    const tabletReceived = nextBinary(tabletSocket);
    macSocket.send(frame, { binary: true });
    macSocket.send(tabletFrame, { binary: true });
    assert.deepEqual(await tabletReceived, tabletFrame);
    assert.equal(macSocket.readyState, WebSocket.OPEN);

    // Another peer cannot reuse the phone's tombstone, even on the same account.
    const tabletClosed = nextClose(tabletSocket);
    tabletSocket.send(frame, { binary: true });
    assert.equal((await tabletClosed).code, 4002);
    const macClosed = nextClose(macSocket);
    macSocket.send(Buffer.concat([Buffer.from([2]), uuidToBytes(randomUUID()), opaqueCiphertext]), { binary: true });
    assert.equal((await macClosed).code, 4002);
  } finally {
    macSocket?.terminate();
    mobileSocket?.terminate();
    tabletSocket?.terminate();
    await application.close();
    database.close();
  }
});

test("all signed-in desktop pairs and mobile clients can reach online hosts on the same account", {timeout: 10000}, async () => {
  const database = openCloudDatabase(":memory:");
  const devices = new CloudDeviceService(database);
  grants(database, "a", {1:"corptie-windows", 2:"corptie-macos", 3:"corptie-ios", 5:"corptie-ios", 7:"corptie-macos", 8:"corptie-windows"});
  const make = (kind: "mac" | "mobile" | "windows", key: number, account = "a") =>
    devices.register(account, String(key), createTestDeviceInput({kind, publicKey: Buffer.alloc(32, key).toString("base64")}));
  const pc = make("windows", 1), mac = make("mac", 2), phone = make("mobile", 3), other = make("windows", 4, "b");
  const studio = make("mac", 7), laptop = make("windows", 8);
  assert.equal(pc.deviceIcon, "windows");
  const future = devices.register("a", "5", createTestDeviceInput({
    kind: "future-device", publicKey: Buffer.alloc(32,5).toString("base64")
  }));
  assert.deepEqual(future.relay, phone.relay);
  assert.deepEqual(future.relay.client, ["account","approval"]);
  database.exec("UPDATE native_grants SET scopes='devices:read' WHERE id='5'");
  assert.deepEqual(devices.getForAccount("a", future.id)?.relay, {});
  database.exec("UPDATE native_grants SET scopes='connections:write' WHERE id='5'");
  const untrusted = make("mac", 6);
  assert.deepEqual(untrusted.relay, {});
  const application = createCloudApplication({
    config, database, auth: { handler: async () => new Response(null, { status: 404 }) },
    resolvePrincipal: async (request, scopes): Promise<CloudPrincipal> => ({
      accountId: "a", authorizationSessionId: request.headers.get("x-test-session")!, scopes: new Set(scopes)
    }),
    provisionInvitedUser: async () => { throw new Error("unused"); }
  });
  const sockets: WebSocket[] = [];
  try {
    const address = await application.listen();
    async function join(id: string, key: number, role: "host" | "client") {
      const ws = new WebSocket("ws://127.0.0.1:" + address.port + "/v1/relay?role=" + role + "&deviceId=" + id,
        { headers: { "x-test-session": String(key) } });
      sockets.push(ws);
      assert.equal((await nextJson(ws)).protocolVersion, 2);
      return ws;
    }
    const connect = async (ws: WebSocket, id: string) => {
      const response = nextJson(ws);
      ws.send(JSON.stringify({type:"connect", targetDeviceId:id, requestId:"open"}));
      return response;
    };
    for (const origin of ["https://unrelated.invalid", undefined]) {
      const untrusted = new WebSocket("ws://127.0.0.1:" + address.port + "/v1/relay?role=host&deviceId=" + pc.id,
        { origin, headers: { Cookie: "fixture=1", "x-test-session": "1" } });
      sockets.push(untrusted);
      await new Promise<void>((resolve, reject) => {
        untrusted.once("open", () => reject(Error("accepted untrusted origin")));
        untrusted.once("error", error => {
          if (!error.message.includes("403")) reject(error);
          else resolve();
        });
      });
    }
    const desktop = await join(mac.id, 2, "client");
    const mobile = await join(phone.id, 3, "client");
    assert.equal((await connect(mobile, mac.id)).reason, "HOST_OFFLINE");
    assert.equal((await connect(desktop, mac.id)).reason, "HOST_UNAVAILABLE");
    assert.equal((await connect(desktop, other.id)).reason, "HOST_UNAVAILABLE");
    const presence = async () => {
      const response = await fetch("http://127.0.0.1:" + address.port + "/v1/devices", {headers:{"x-test-session":"2"}});
      assert.equal(response.status, 200);
      const {devices} = await response.json() as {devices: {id: string; hostOnline?: boolean}[]};
      return new Map(devices.map(d => [d.id, d.hostOnline]));
    };
    assert.equal((await presence()).get(pc.id), false);
    const host = await join(pc.id, 1, "host");
    const secondMac = await join(studio.id, 7, "host");
    const secondPC = await join(laptop.id, 8, "host");
    const windows = await join(pc.id, 1, "client");
    const online = await presence();
    assert.equal(online.get(pc.id), true);
    assert.equal(online.get(mac.id), false);
    assert.equal(online.has(other.id), false);
    assert.equal(online.get(phone.id), undefined);
    assert.equal((await connect(windows, pc.id)).reason, "HOST_UNAVAILABLE");
    assert.equal((await connect(windows, other.id)).reason, "HOST_UNAVAILABLE");
    for (const origin of [desktop, windows, mobile]) {
      for (const [target, receiver] of [[studio.id, secondMac], [laptop.id, secondPC]] as const) {
        const incoming = nextJson(receiver);
        const reply = await connect(origin, target);
        assert.equal(reply.type, "connected");
        assert.equal((await incoming).connectionId, reply.connectionId);
      }
    }
    const futureClient = await join(future.id, 5, "client");
    for (const [id, session] of [[untrusted.id, "6"], [future.id, "5"], [phone.id, "3"]] as const) {
      const denied = new WebSocket("ws://127.0.0.1:" + address.port + "/v1/relay?role=host&deviceId=" + id,
        {headers: {"x-test-session": session}});
      sockets.push(denied);
      await assert.rejects(nextOpen(denied), /403/);
    }
    for (const origin of [desktop, mobile, futureClient]) {
      const incoming = nextJson(host);
      const reply = await connect(origin, pc.id);
      assert.equal(reply.type, "connected");
      assert.equal((await incoming).connectionId, reply.connectionId);
      const frame = Buffer.concat([Buffer.from([2]), uuidToBytes(reply.connectionId as string), Buffer.from("opaque")]);
      const received = nextBinary(origin);
      host.send(frame);
      assert.deepEqual(await received, frame);
    }
  } finally {
    for (const ws of sockets) ws.terminate();
    await application.close();
    database.close();
  }
});

function nextOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
}

function nextJson(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("message", (data, isBinary) => {
      if (isBinary) return reject(new Error("expected JSON control message"));
      resolve(JSON.parse(data.toString()) as Record<string, unknown>);
    });
  });
}

function nextBinary(socket: WebSocket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("message", (data: RawData, isBinary) => {
      if (!isBinary) return reject(new Error("expected binary relay frame"));
      resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
  });
}

function nextClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

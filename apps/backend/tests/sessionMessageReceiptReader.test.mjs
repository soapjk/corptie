import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { DatabaseWorkerPool } from "../src/store/databaseWorkerPool.mjs";
import { MessageReceiptReadPool } from "../src/store/messageReceiptReadPool.mjs";
import { readSessionMessageReceipt } from "../src/store/sessionMessageReceiptRead.mjs";
import { createSessionMessageReceiptReader } from "../src/application/sessionMessageReceiptReader.mjs";
import { handleSessionInteractionHttpRequest } from "../src/application/sessionInteractionHttpApi.mjs";

test("receipt query rejects the main thread before touching a database handle", () => {
  const database = new Proxy({}, { get() { assert.fail("Main thread touched SQLite"); } });
  assert.throws(() => readSessionMessageReceipt(database, {}), { code: "DATABASE_THREAD_BOUNDARY" });
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "corptie-receipt-read-"));
  const dbPath = join(root, "state.sqlite");
  const database = new NativeDatabase(dbPath);
  database.run(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY,deleted_at TEXT,archived INTEGER DEFAULT 0);
    CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT,deleted_at TEXT);
    CREATE TABLE message_deliveries(delivery_id TEXT PRIMARY KEY,message_id TEXT UNIQUE,session_id TEXT,status TEXT,binding_id TEXT);
    INSERT INTO sessions(id) VALUES('stored:one'),('stored:two');
    INSERT INTO logical_sessions VALUES('logical:one','stored:one',NULL),('logical:two','stored:two',NULL);
    INSERT INTO message_deliveries VALUES('delivery:one','message:one','stored:one','queued','historical-binding');`);
  t.after(async () => { database.close(); await rm(root, { recursive:true,force:true }); });
  return { database, dbPath };
}

test("real receipt Worker resolves logical and stored IDs, scopes ownership and preserves historical admission", async t => {
  const { database, dbPath } = await fixture(t);
  const reader = createSessionMessageReceiptReader({getDatabasePath:() => dbPath});
  try {
    for (const sessionId of ["logical:one", "stored:one"]) {
      assert.deepEqual(await reader.readSessionMessageReceipt(sessionId, "message:one"), {
        accepted:true, queued:true, sessionId, messageId:"message:one", deliveryId:"delivery:one", status:"queued"
      });
    }
    for (const sessionId of ["logical:two", "stored:two"]) {
      await assert.rejects(reader.readSessionMessageReceipt(sessionId, "message:one"), {code:"MESSAGE_NOT_RECEIVED",statusCode:404});
    }
    await assert.rejects(reader.readSessionMessageReceipt("missing", "message:one"), {code:"SESSION_NOT_FOUND",statusCode:404});
    await assert.rejects(reader.readSessionMessageReceipt("logical:one", "missing"), {code:"MESSAGE_NOT_RECEIVED",statusCode:404});
    database.run("UPDATE sessions SET archived=1 WHERE id='stored:one'");
    database.run("UPDATE message_deliveries SET status='failed' WHERE message_id='message:one'");
    const settled = await reader.readSessionMessageReceipt("logical:one", "message:one");
    assert.equal(settled.accepted, true, "accepted means durably received, independent of delivery outcome");
    assert.equal(settled.queued, false);
    assert.equal(settled.status, "failed");
    database.run("UPDATE sessions SET deleted_at='2026-11-21' WHERE id='stored:one'");
    await assert.rejects(reader.readSessionMessageReceipt("logical:one", "message:one"), {code:"SESSION_NOT_FOUND"});
  } finally { await reader.closeMessageReceiptReadPool(); }
});

test("route ownership and receipt are read from one WAL snapshot", async t => {
  const { database, dbPath } = await fixture(t);
  const pool = new MessageReceiptReadPool({ dbPath,
    createWorker: testWorkerAt(new URL("./fixtures/messageReceiptSnapshotWorker.mjs", import.meta.url)) });
  const worker = pool.slots[0].worker;
  const paused = new Promise(resolve => {
    const listen = message => { if (message.type === "snapshotPaused") { worker.off("message",listen); resolve(); } };
    worker.on("message",listen);
  });
  try {
    const first = pool.readSessionMessageReceipt({sessionId:"logical:one",messageId:"message:one",pauseSnapshot:true});
    await paused;
    database.run("UPDATE logical_sessions SET legacy_session_id='stored:two' WHERE logical_session_id='logical:one'");
    worker.postMessage({type:"resumeSnapshot"});
    assert.equal((await first).deliveryId, "delivery:one");
    await assert.rejects(pool.readSessionMessageReceipt({sessionId:"logical:one",messageId:"message:one"}), {code:"MESSAGE_NOT_RECEIVED"});
  } finally { await pool.close(); }
});

test("slow background SQLite work cannot consume receipt capacity or stop HTTP health", async t => {
  const { database, dbPath } = await fixture(t);
  const background = new DatabaseWorkerPool({dbPath,size:1,requestTimeoutMs:3000,
    createWorker: testWorkerAt(new URL("./fixtures/slowReadWorker.mjs",import.meta.url))});
  const reader = createSessionMessageReceiptReader({getDatabasePath:() => dbPath});
  const server = createServer((request,response) => {
    if (request.url === "/health") { response.end("ok"); return; }
    handleSessionInteractionHttpRequest({request,response,url:new URL(request.url,"http://localhost"),
      readSessionMessageReceipt:reader.readSessionMessageReceipt,
      requireSessionReference:() => assert.fail("main-thread reference read"),
      sendJson:(res,status,body) => {res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(body));}});
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await reader.readSessionMessageReceipt("logical:one","message:one");
    await background.readMailboxDispatchPage({});
    let finished = false;
    const slow = background.readMailboxDispatchPage({delay:1200}).then(() => {finished=true;});
    assert.equal(await (await fetch(`${base}/health`)).text(),"ok");
    const response = await fetch(`${base}/sessions/logical%3Aone/messages/message%3Aone/receipt`);
    assert.equal(response.status,200);
    assert.equal((await response.json()).sessionId,"logical:one");
    assert.equal(finished,false,"receipt must complete while the background Worker remains blocked");
    await slow;
    database.run("DROP TABLE message_deliveries");
    const unavailable = await fetch(`${base}/sessions/logical%3Aone/messages/message%3Aone/receipt`);
    assert.equal(unavailable.status,503,"SQLite failure is not evidence that a message was never admitted");
    assert.notEqual((await unavailable.json()).code,"MESSAGE_NOT_RECEIVED");
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await Promise.all([reader.closeMessageReceiptReadPool(),background.close()]);
  }
});

test("a stalled receipt Worker yields a bounded 503 instead of permitting resend", async t => {
  const { dbPath } = await fixture(t);
  const pool = new MessageReceiptReadPool({dbPath,requestTimeoutMs:50,queueTimeoutMs:3000,
    createWorker: testWorkerAt(new URL("./fixtures/slowReadWorker.mjs",import.meta.url))});
  try {
    // Initialize the real Worker before measuring its execution deadline.
    await pool.readSessionMessageReceipt({});
    const result = new Promise(resolve => {
      assert.equal(handleSessionInteractionHttpRequest({request:{method:"GET"},response:{},
        url:new URL("http://localhost/sessions/logical%3Aone/messages/message%3Aone/receipt"),
        readSessionMessageReceipt:(sessionId,messageId) => pool.readSessionMessageReceipt({sessionId,messageId,delay:500}),
        requireSessionReference:() => assert.fail("main-thread reference read"),
        sendJson:(_response,status,body) => resolve({status,body})}),true);
    });
    assert.deepEqual(await result,{status:503,body:{code:"BACKGROUND_READ_TIMEOUT"}});
  } finally { await pool.close(); }
});

test("closed or changed receipt storage fails explicitly and closes before reopening", async t => {
  const { dbPath } = await fixture(t);
  let current = dbPath;
  const reader = createSessionMessageReceiptReader({getDatabasePath:() => current});
  try {
    await reader.readSessionMessageReceipt("logical:one","message:one");
    current = `${dbPath}.changed`;
    await assert.rejects(reader.readSessionMessageReceipt("logical:one","message:one"), {code:"MESSAGE_RECEIPT_UNAVAILABLE",statusCode:503});
    await reader.closeMessageReceiptReadPool();
    current = dbPath;
    assert.equal((await reader.readSessionMessageReceipt("logical:one","message:one")).accepted,true);
  } finally { await reader.closeMessageReceiptReadPool(); }
});

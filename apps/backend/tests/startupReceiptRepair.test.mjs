import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { repairStartupReceiptHashes } from "../src/store/migrations/startupReceiptRepair.mjs";

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]));
}

function sign(body) {
  const { receiptHash, ...unsigned } = body;
  return createHash("sha256").update(JSON.stringify(sortValue(unsigned))).digest("hex");
}

function fixture(t) {
  const connection = new DatabaseSync(":memory:");
  t.after(() => connection.close());
  connection.exec(`
    CREATE TABLE project_session_startup_receipts(
      startup_operation_id TEXT PRIMARY KEY, provider_binding_id TEXT NOT NULL,
      binding_generation INTEGER NOT NULL, receipt_schema_version INTEGER NOT NULL,
      receipt_hash TEXT NOT NULL, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL,
      resource_version INTEGER NOT NULL);
  `);
  return {
    connection,
    db: {
      get: (sql, params = []) => connection.prepare(sql).get(...params),
      all: (sql, params = []) => connection.prepare(sql).all(...params),
      run: (sql, params = []) => params.length ? connection.prepare(sql).run(...params) : connection.exec(sql)
    }
  };
}

function insert(connection, operationId, body) {
  const json = JSON.stringify(body);
  connection.prepare(`INSERT INTO project_session_startup_receipts VALUES (?,?,?,?,?,?,?,?)`)
    .run(operationId, "binding:" + operationId, 1, 2, body.receiptHash, json, "2026-11-27T00:00:00.000Z", 1);
  return json;
}

test("restores the legacy spelling so the stored signature validates again", t => {
  const { connection, db } = fixture(t);
  const legacy = sign({ status: "ready", schemaVersion: 2, workId: "work:one", sessionKind: "workChat", bindingGeneration: 1 });
  const reverted = insert(connection, "startup:renamed", {
    status: "ready", schemaVersion: 2, projectId: "work:one", sessionKind: "projectChat",
    bindingGeneration: 1, receiptHash: legacy
  });

  const result = repairStartupReceiptHashes({ db });
  assert.equal(result.reverted, 1);
  assert.equal(result.unresolved, 0);

  const body = JSON.parse(connection.prepare("SELECT receipt_json FROM project_session_startup_receipts").get().receipt_json);
  assert.equal(body.workId, "work:one");
  assert.equal(body.projectId, undefined);
  assert.equal(body.sessionKind, "workChat");
  assert.equal(sign(body), body.receiptHash, "the repaired body must re-verify against its own hash");
  assert.notEqual(JSON.stringify(body), reverted, "the row must actually be rewritten");
});

test("a receipt that already verifies is left untouched", t => {
  const { connection, db } = fixture(t);
  const body = { status: "ready", schemaVersion: 2, projectId: "work:two", bindingGeneration: 1 };
  const valid = insert(connection, "startup:valid", { ...body, receiptHash: sign(body) });

  const result = repairStartupReceiptHashes({ db });
  assert.equal(result.reverted, 0);
  assert.equal(result.alreadyValid, 1);
  assert.equal(connection.prepare("SELECT receipt_json FROM project_session_startup_receipts").get().receipt_json, valid);
});

test("a body that no spelling can re-sign is reported and never rewritten", t => {
  const { connection, db } = fixture(t);
  const tampered = insert(connection, "startup:tampered", {
    status: "ready", schemaVersion: 2, projectId: "work:three", bindingGeneration: 1,
    receiptHash: "0".repeat(64)
  });

  const result = repairStartupReceiptHashes({ db });
  assert.equal(result.reverted, 0);
  assert.equal(result.unresolved, 1);
  assert.equal(connection.prepare("SELECT receipt_json FROM project_session_startup_receipts").get().receipt_json, tampered);
});

test("the identity upgrade no longer rewrites signed startup receipts", async () => {
  const source = await readFile(new URL("../src/store/migrations/projectIdentityMigration.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /project_session_startup_receipts:\s*\[/,
    "receipt_json is signed evidence; renaming a key inside it invalidates the signature");
});

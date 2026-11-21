import { createHash } from "node:crypto";
import { ARTIFACT_READ_DEFAULT_LIMITS, artifactPageKey } from "../application/artifactReadCoordinator.mjs";
import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createArtifactReadDomain(store, service, authority) {
  const writes = {
    reconcileArtifactReadReservations: () => {
      schema();
      store.db.run("UPDATE artifact_page_reservations SET status='canceled' WHERE status='reserved'");
      return store.reconcileArtifactTurnReadUsage(new Date().toISOString());
    },
    prepareArtifactPage: (context, id, options) => {
      schema();
      const plan = service.prepareReadDatabase(authority(context), id, options);
      const input = plan.input, readReceiptId = `artifact_read_receipt:${hash(artifactPageKey(input))}`;
      const receipt = store.getArtifactReadReceipt(readReceiptId);
      const existing = store.selectOne("SELECT * FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
      if (existing && existing.status === "reserved" && existing.authorization_revision !== input.authorizationRevision) fail("ARTIFACT_READ_CONCURRENT_UPDATE");
      if (!receipt && existing?.status !== "reserved") {
        const limits = readLimits(plan.userRead);
        const usage = store.reserveArtifactTurnRead({ ...input, byteLength: input.anticipatedBytes,
          uniqueBytesLimit: limits.bytes, uniquePagesLimit: limits.pages, updatedAt: new Date().toISOString() });
        if (!usage) fail("ARTIFACT_TURN_READ_BUDGET_EXCEEDED", 429);
        store.db.run(`INSERT INTO artifact_page_reservations VALUES(?,?,?,?,?,?)
          ON CONFLICT(receipt_id) DO UPDATE SET request_json=excluded.request_json,status='reserved',
            authorization_revision=excluded.authorization_revision,bytes=excluded.bytes`,
        [readReceiptId, JSON.stringify({ context, id, options, input, userRead: plan.userRead }), "reserved", input.authorizationRevision, input.anticipatedBytes, new Date().toISOString()]);
      }
      if (receipt && (receipt.authorizationRevision !== input.authorizationRevision || receipt.referenceId !== input.referenceId)) fail("ARTIFACT_READ_RECEIPT_INVALID");
      return { ...plan, readReceiptId, deduplicated: Boolean(receipt) };
    },
    commitArtifactPage: ({ readReceiptId, byteLength, context, id, options }) => {
      const current = service.prepareReadDatabase(authority(context), id, options);
      const input = current.input, expectedId = `artifact_read_receipt:${hash(artifactPageKey(input))}`;
      if (expectedId !== readReceiptId || !Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > input.anticipatedBytes) fail("ARTIFACT_READ_RECEIPT_INVALID");
      const existing = store.getArtifactReadReceipt(readReceiptId);
      let deduplicated = Boolean(existing);
      if (existing) {
        if (existing.authorizationRevision !== input.authorizationRevision || existing.referenceId !== input.referenceId || existing.byteLength !== byteLength) fail("ARTIFACT_READ_CONCURRENT_UPDATE");
      } else {
        const row = store.selectOne("SELECT * FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
        if (!row || row.status !== "reserved" || row.authorization_revision !== input.authorizationRevision) fail("ARTIFACT_READ_CONCURRENT_UPDATE");
        store.adjustArtifactTurnReadReservation({ ...input, byteDelta: byteLength - row.bytes, pageDelta: 0, updatedAt: new Date().toISOString() });
        store.createArtifactReadReceipt({ ...input, readReceiptId, byteOffset: input.offset,
          requestedLimit: input.limit, byteLength, createdAt: new Date().toISOString() });
        service.recordReadDatabase(current, byteLength);
        store.db.run("UPDATE artifact_page_reservations SET status='committed',bytes=? WHERE receipt_id=?", [byteLength, readReceiptId]);
      }
      const usage = store.getArtifactTurnReadUsage(input.logicalSessionId, input.providerBindingId, input.turnExecutionId), limits = readLimits(current.userRead);
      return { deduplicated, pendingUpdate: current.authorized.reference.pendingVersion == null ? null
        : { version: current.authorized.reference.pendingVersion, contentHash: current.authorized.reference.pendingHash },
      turnBudget: { uniqueBytesUsed: usage?.uniqueBytes ?? 0, uniquePagesUsed: usage?.uniquePages ?? 0,
        uniqueBytesLimit: limits.bytes, uniquePagesLimit: limits.pages } };
    },
    cancelArtifactPage: readReceiptId => {
      if (store.getArtifactReadReceipt(readReceiptId)) return false;
      const row = store.selectOne("SELECT * FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
      if (!row || row.status !== "reserved") return false;
      const { input } = JSON.parse(row.request_json);
      store.adjustArtifactTurnReadReservation({ ...input, byteDelta: -row.bytes, pageDelta: -1, updatedAt: new Date().toISOString() });
      store.db.run("UPDATE artifact_page_reservations SET status='canceled' WHERE receipt_id=?", [readReceiptId]); return true;
    },
    commitArtifactEvidence: (context, id, version, contentHash, byteLength) => {
      const plan = service.evidenceDatabase(authority(context), id, { version });
      if (plan.version.contentHash !== contentHash || plan.version.byteLength !== byteLength) fail("ARTIFACT_READ_CONCURRENT_UPDATE");
      const readReceiptId = service.recordReadDatabase(plan, byteLength);
      if (!readReceiptId) fail("ARTIFACT_READ_RECEIPT_UNAVAILABLE");
      return { readReceiptId, approvalStatus: plan.version.approvalStatus, relation: plan.reference?.relation ?? null,
        versionPolicy: plan.reference?.versionPolicy ?? null };
    }
  };
  return Object.fromEntries(Object.entries(writes).map(([method, execute]) => [method,
    request => runKnowledgeCommand(store, method, request, execute)]));
  function schema() {
    store.db.run(`CREATE TABLE IF NOT EXISTS artifact_page_reservations(receipt_id TEXT PRIMARY KEY,request_json TEXT NOT NULL,
      status TEXT NOT NULL,authorization_revision TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL)`);
  }
}
function readLimits(userRead) { return userRead ? { bytes: 2 * 1024 * 1024, pages: 32 }
  : { bytes: ARTIFACT_READ_DEFAULT_LIMITS.maxUniqueBytesPerTurn, pages: ARTIFACT_READ_DEFAULT_LIMITS.maxUniquePagesPerTurn }; }
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function fail(code, statusCode = 409) { throw Object.assign(new Error(code), { code, statusCode }); }

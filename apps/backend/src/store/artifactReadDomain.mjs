import { createHash } from "node:crypto";
import { ARTIFACT_READ_DEFAULT_LIMITS, artifactPageKey, artifactReceiptForGrant } from "../application/artifactReadCoordinator.mjs";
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
      const { receipt, charged } = artifactReceiptForGrant(store, readReceiptId, input);
      const existing = !charged && store.selectOne("SELECT status FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
      if (!charged && existing?.status !== "reserved") {
        const limits = readLimits(plan.userRead);
        const usage = store.reserveArtifactTurnRead({ ...input, byteLength: input.anticipatedBytes,
          uniqueBytesLimit: limits.bytes, uniquePagesLimit: limits.pages, updatedAt: new Date().toISOString() });
        if (!usage) fail("ARTIFACT_TURN_READ_BUDGET_EXCEEDED", 429);
        store.db.run(`INSERT INTO artifact_page_reservations VALUES(?,?,?,?,?,?)
          ON CONFLICT(receipt_id) DO UPDATE SET request_json=excluded.request_json,status='reserved',
            authorization_revision=excluded.authorization_revision,bytes=excluded.bytes`,
        [readReceiptId, JSON.stringify({ context, id, options, input, userRead: plan.userRead }), "reserved", input.authorizationRevision, input.anticipatedBytes, new Date().toISOString()]);
      }
      return { ...plan, readReceiptId, deduplicated: Boolean(receipt) };
    },
    commitArtifactPage: ({ readReceiptId, authorizationRevision, byteLength, context, id, options }) => {
      const current = service.prepareReadDatabase(authority(context), id, options);
      const input = current.input, expectedId = `artifact_read_receipt:${hash(artifactPageKey(input))}`;
      if (expectedId !== readReceiptId || !Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > input.anticipatedBytes) fail("ARTIFACT_READ_RECEIPT_INVALID");
      // Recheck this reader's grant across file I/O, independently of which
      // grant made the shared reservation or finished reading first.
      if (authorizationRevision !== input.authorizationRevision) fail("ARTIFACT_READ_CONCURRENT_UPDATE");
      const grant = artifactReceiptForGrant(store, readReceiptId, input);
      if (!grant.charged) {
        const row = store.selectOne("SELECT * FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
        if (!row || row.status !== "reserved") fail("ARTIFACT_READ_CONCURRENT_UPDATE");
        store.adjustArtifactTurnReadReservation({ ...input, byteDelta: byteLength - row.bytes, pageDelta: 0, updatedAt: new Date().toISOString() });
        store.db.run("UPDATE artifact_page_reservations SET status='committed',bytes=? WHERE receipt_id=?", [byteLength, readReceiptId]);
      }
      if (!grant.receipt) {
        store.createArtifactReadReceipt({ ...input, readReceiptId: grant.readReceiptId, byteOffset: input.offset,
          requestedLimit: input.limit, byteLength, createdAt: new Date().toISOString() });
        service.recordReadDatabase(current, byteLength);
      }
      const usage = store.getArtifactTurnReadUsage(input.logicalSessionId, input.providerBindingId, input.turnExecutionId), limits = readLimits(current.userRead);
      return { readReceiptId: grant.readReceiptId, deduplicated: grant.charged, pendingUpdate: current.authorized.reference.pendingVersion == null ? null
        : { version: current.authorized.reference.pendingVersion },
      turnBudget: { uniqueBytesUsed: usage?.uniqueBytes ?? 0, uniquePagesUsed: usage?.uniquePages ?? 0,
        uniqueBytesLimit: limits.bytes, uniquePagesLimit: limits.pages } };
    },
    cancelArtifactPage: (readReceiptId, authorizationRevision) => {
      if (store.getArtifactReadReceipt(readReceiptId)) return false;
      const row = store.selectOne("SELECT * FROM artifact_page_reservations WHERE receipt_id=?", [readReceiptId]);
      if (!row || row.status !== "reserved" || row.authorization_revision !== authorizationRevision) return false;
      const { input } = JSON.parse(row.request_json);
      store.adjustArtifactTurnReadReservation({ ...input, byteDelta: -row.bytes, pageDelta: -1, updatedAt: new Date().toISOString() });
      store.db.run("UPDATE artifact_page_reservations SET status='canceled' WHERE receipt_id=?", [readReceiptId]); return true;
    },
    commitArtifactEvidence: (context, id, version, byteLength, referenceId, contentHash) => {
      const plan = service.evidenceDatabase(authority(context), id, { version, referenceId, contentHash });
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

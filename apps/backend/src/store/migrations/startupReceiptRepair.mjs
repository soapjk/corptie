import { createHash } from "node:crypto";
import { invertEnvelope } from "./projectIdentityMigration.mjs";

// A startup receipt signs its own body: `receiptHash` is sha256 over every field
// except itself. The project identity upgrade used to rename `workId` to
// `projectId` inside `receipt_json` without re-signing, so every Worker Session
// then failed PROJECT_SESSION_STARTUP_RECEIPT_MISMATCH on its first turn and the
// Session could never start. Rewriting the hash is not an option: toolset
// startup references already point at the original value. Restoring the legacy
// spelling is, and the reader accepts `projectId ?? workId`.
//
// Self-verifying by construction: a row is only written when the reverted body
// hashes back to the hash that was already stored. Anything else is reported and
// left untouched.
export function repairStartupReceiptHashes({ db, onProgress = null } = {}) {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_session_startup_receipts'")) {
    return { scanned: 0, reverted: 0, alreadyValid: 0, unresolved: 0 };
  }
  let after = null;
  let scanned = 0;
  let reverted = 0;
  let alreadyValid = 0;
  let unresolved = 0;
  const startedAt = Date.now();
  for (;;) {
    const rows = db.all("SELECT rowid AS rid, receipt_json AS body FROM project_session_startup_receipts"
      + (after === null ? "" : " WHERE rowid>?") + " ORDER BY rowid LIMIT 200", after === null ? [] : [after]);
    if (!rows.length) break;
    for (const { rid, body } of rows) {
      after = rid;
      scanned++;
      let receipt;
      try { receipt = JSON.parse(body); } catch { unresolved++; continue; }
      if (!receipt || typeof receipt !== "object" || typeof receipt.receiptHash !== "string") { unresolved++; continue; }
      if (receiptHashOf(receipt) === receipt.receiptHash) { alreadyValid++; continue; }
      // Two legitimate pre-upgrade shapes exist: receipts written before the
      // `repositoryId` key existed hold the repository under `projectId`, newer
      // ones already used `repositoryId` and only lost `workId`. The signature
      // decides which one this row had, so a wrong guess is never written.
      const restored = [false, true]
        .map(restoreRepositoryKey => invertEnvelope(receipt, { restoreRepositoryKey }))
        .find(candidate => candidate && receiptHashOf(candidate) === receipt.receiptHash);
      if (restored) {
        db.run("UPDATE project_session_startup_receipts SET receipt_json=? WHERE rowid=?", [JSON.stringify(restored), rid]);
        reverted++;
        continue;
      }
      unresolved++;
      console.warn("[startup-receipt-repair]", JSON.stringify({
        stage: "unresolved", startupOperationId: receipt.startupOperationId ?? null
      }));
    }
    onProgress?.({ scanned, reverted, alreadyValid, unresolved });
  }
  const result = { scanned, reverted, alreadyValid, unresolved, elapsedMs: Date.now() - startedAt };
  console.info("[startup-receipt-repair]", JSON.stringify({ stage: "completed", ...result }));
  return result;
}

function receiptHashOf(receipt) {
  const { receiptHash, ...unsigned } = receipt;
  return createHash("sha256").update(canonicalJson(unsigned)).digest("hex");
}

function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]));
}

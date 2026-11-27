// A persisted Tool materialization row is the Session's intent store: the
// desired set for the next Turn is the union of the row's desired and applied
// Domains. A Domain rename therefore cannot be fixed on the read path — the old
// id would be unioned back in on every Turn and would have to be translated
// forever, which is exactly how a temporary rename becomes a permanent alias in
// the catalog.
//
// So the rename is applied to the stored intent once, at startup, before any
// Turn is dispatched. The row is then closed (`stale`, no applied proof) and
// re-materialized on next use, which rebuilds the exposure plan and the signed
// Provider receipt under the canonical ids. Rewriting those hashed blobs in
// place would invalidate their signatures, so they are dropped, never edited.
//
// This table is the migration's own record of what was retired. It is not a
// lookup table: no runtime path may consult it. A rename adds one entry plus a
// new migration id; once a rename has been applied everywhere both can go.
export const RETIRED_TOOL_DOMAIN_IDS = Object.freeze({
  "work-item-acceptance": "task-acceptance",
  "work-chat": "project-chat"
});

const MIGRATION_ID = "tool-domain-rename-v1";

export function repairRetiredToolDomainIds({ db, runDataMigrationOnce, now = () => new Date().toISOString() }) {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_tool_catalog_materializations'")) {
    return { skipped: true, scanned: 0, rewritten: 0 };
  }
  let scanned = 0;
  let rewritten = 0;
  const applied = runDataMigrationOnce(MIGRATION_ID, () => {
    const rows = db.all(`SELECT logical_session_id, provider_binding_id,
        desired_domains_json, applied_domains_json
      FROM session_tool_catalog_materializations`);
    for (const row of rows) {
      scanned++;
      const desired = renameDomainIds(row.desired_domains_json);
      const appliedDomains = renameDomainIds(row.applied_domains_json);
      if (desired === null && appliedDomains === null) continue;
      db.run(`UPDATE session_tool_catalog_materializations
        SET desired_domains_json = ?, applied_domains_json = ?,
            status = 'stale', applied_version = NULL, provider_receipt_json = NULL,
            updated_at = ?
        WHERE logical_session_id = ? AND provider_binding_id = ?`, [
        desired ?? row.desired_domains_json,
        appliedDomains ?? row.applied_domains_json,
        now(),
        row.logical_session_id,
        row.provider_binding_id
      ]);
      rewritten++;
    }
  });
  if (rewritten > 0) {
    console.info("[tool-domain-rename-repair]", JSON.stringify({ migrationId: MIGRATION_ID, scanned, rewritten }));
  }
  return { skipped: !applied, scanned, rewritten };
}

// Returns the rewritten JSON text, or null when the row holds no retired id.
// Unparseable or non-array payloads are left exactly as they are: guessing at
// corrupt input is how a repair silently rewrites intent it did not understand.
function renameDomainIds(value) {
  let parsed;
  try { parsed = JSON.parse(value ?? "[]"); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  let changed = false;
  const next = parsed.map((domain) => {
    if (!domain || typeof domain !== "object") return domain;
    const canonical = RETIRED_TOOL_DOMAIN_IDS[domain.domainId];
    if (!canonical) return domain;
    changed = true;
    return { ...domain, domainId: canonical };
  });
  return changed ? JSON.stringify(next) : null;
}

// A persisted Tool materialization row is the Session's intent store: the
// desired set for the next Turn is the union of the row's desired and applied
// Domains. A Domain rename therefore cannot be fixed on the read path — the old
// id would be unioned back in on every Turn and would have to be translated
// forever, which is exactly how a temporary rename becomes a permanent alias in
// the catalog.
//
// So the rename is applied to the stored intent once, at startup, before any
// Turn is dispatched. The row is then closed (`stale`, no applied proof) and
// re-materialized on next use. A compatible gateway can keep its exact
// Provider receipt and installed domain records while updating the intent.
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
  // On an empty store there is no legacy intent to repair. Avoid opening a
  // writer transaction merely to record a migration marker during startup.
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_tool_catalog_materializations'")
      || !db.get("SELECT 1 FROM session_tool_catalog_materializations LIMIT 1")) {
    return { skipped: true, scanned: 0, rewritten: 0 };
  }
  let scanned = 0;
  let rewritten = 0;
  const applied = runDataMigrationOnce(MIGRATION_ID, () => {
    const rows = db.all(`SELECT logical_session_id, provider_binding_id,
        desired_domains_json, applied_domains_json, applied_version, applied_catalog_version,
        exposure_plan_json, provider_receipt_json
      FROM session_tool_catalog_materializations`);
    for (const row of rows) {
      scanned++;
      const desired = renameDomainIds(row.desired_domains_json);
      const appliedDomains = renameDomainIds(row.applied_domains_json);
      if (desired === null && appliedDomains === null) continue;
      const previousPlan = parseStoredJSON(row.exposure_plan_json);
      const receipt = parseStoredJSON(row.provider_receipt_json);
      const appliedBefore = parseStoredJSON(row.applied_domains_json);
      const preserve = previousPlan?.surface === "restricted_gateway"
        && receipt?.providerBindingId === row.provider_binding_id
        && Boolean(row.applied_version) && receipt.appliedVersion === row.applied_version
        && receipt.appliedCatalogVersion === row.applied_catalog_version
        && JSON.stringify(receipt.appliedDomains) === JSON.stringify(appliedBefore)
        && typeof receipt.providerContractHash === "string" && receipt.providerContractHash.length > 0
        && typeof receipt.providerDefinitionsHash === "string" && receipt.providerDefinitionsHash.length > 0
        && Number.isSafeInteger(receipt.providerDefinitionsCount)
        && typeof receipt.providerRevision === "string" && typeof receipt.receiptId === "string"
        && Array.isArray(appliedBefore)
        && ["thread_start_accepted", "thread_fork_inherited"].includes(receipt.providerObservationKind);
      if (preserve) {
        const canonicalIntent = new Map([
          ...JSON.parse(appliedDomains ?? row.applied_domains_json),
          ...arrayOrEmpty(parseStoredJSON(desired ?? row.desired_domains_json))
        ].filter(domain => domain?.domainId).map(domain => [domain.domainId, domain]));
        db.run(`UPDATE session_tool_catalog_materializations
          SET desired_domains_json = ?, exposure_plan_json = ?, status = 'stale',
              resource_version = resource_version + 1, updated_at = ?
          WHERE logical_session_id = ? AND provider_binding_id = ?`, [
          JSON.stringify([...canonicalIntent.values()]),
          JSON.stringify({ ...previousPlan, canonicalIntentMigrated: true }),
          now(), row.logical_session_id, row.provider_binding_id
        ]);
        rewritten++;
        continue;
      }
      db.run(`UPDATE session_tool_catalog_materializations
        SET desired_domains_json = ?, applied_domains_json = ?,
            status = 'stale', applied_version = NULL, provider_receipt_json = NULL, resource_version = resource_version + 1,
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

function parseStoredJSON(text) {
  try { return JSON.parse(text ?? "null"); }
  catch { return null; }
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

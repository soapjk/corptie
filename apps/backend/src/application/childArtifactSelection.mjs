import { indexedMessagePins, messageArtifactPins, resolveMessagePins } from "./artifactRetention.mjs";
import { parseJson } from "../store/storedJson.mjs";

// A completed review identifies the exact responses it accepted. Reading every
// assistant turn would turn interim drafts back into final deliverables.
export function childResultArtifactPins(store, task) {
  const review = store.selectOne("SELECT recovery_json FROM coordination_shadow_reclamation WHERE task_id=?", [task.id]);
  const reviewed = parseJson(review?.recovery_json ?? "null", null)?.evidence;
  const eligible = `i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')
    AND COALESCE(i.status,'completed') NOT IN ('failed','cancelled','running','inProgress')`;
  let items;
  if (Array.isArray(reviewed) && reviewed.length) {
    items = store.selectAll(`SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json FROM session_items i JOIN sessions s ON s.id=i.session_id
      WHERE s.task_id=? AND i.id IN (SELECT value FROM json_each(?)) AND ${eligible}`, [task.id, JSON.stringify(reviewed)]);
  } else if (!review) {
    items = store.selectAll(`SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json FROM session_items i
      WHERE i.session_id=? AND ${eligible} ORDER BY i.created_at DESC,i.rowid DESC LIMIT 1`, [task.current_session_id ?? null]);
  } else { items = []; }
  const outputs = new Map();
  for (const item of items) {
    const parsed = messageArtifactPins(item.text, item.presentation_text, parseJson(item.raw_metadata_json, null));
    const previous = parsed.some(pin => pin.version == null) ? indexedMessagePins(store, item.session_id, item.id) : [];
    for (const pin of resolveMessagePins(parsed, previous)) {
      const versions = outputs.get(pin.artifactId) ?? new Map();
      versions.set(JSON.stringify(pin), pin);
      outputs.set(pin.artifactId, versions);
    }
  }
  return outputs;
}

// This inspection is read-only and deliberately treats absence of evidence
// about old files as unknown. Only positively tracked working files may be purged.
export function childArtifactDisposition({ outputs, userKept, externallyReferenced, managedWorkingFile }) {
  if (outputs?.length) return "deliver";
  if (userKept || externallyReferenced) return "retain";
  return managedWorkingFile ? "purge" : "legacy";
}

export function fixedDeliveryVersions(store, artifact, pins) {
  const versions = new Map();
  for (const pin of pins) {
    const number = pin.version ?? artifact.approvedVersion ?? artifact.currentVersion;
    const row = store.getArtifactVersion(artifact.artifactId, number);
    if (!row || (pin.contentHash && row.contentHash !== pin.contentHash)) {
      throw Object.assign(new Error(`交付文件「${artifact.title}」的 v${number} 缺少匹配的固定版本。`),
        { code: "CHILD_ARTIFACT_VERSION_UNAVAILABLE", statusCode: 409 });
    }
    versions.set(number, { version: number, contentHash: row.contentHash });
  }
  return [...versions.values()].sort((a, b) => a.version - b.version);
}

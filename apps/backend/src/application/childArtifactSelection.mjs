import { isMainThread } from "node:worker_threads";
import { hasSurvivingConsumer, indexedMessagePins, messageArtifactPins, resolveMessagePins } from "./artifactRetention.mjs";
import { parseJson } from "../store/storedJson.mjs";

const eligibleResult = `i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')
  AND COALESCE(i.status,'completed') NOT IN ('failed','cancelled','running','inProgress')`;
export const reviewedChildMessageSql = `SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json
  FROM json_each(?) evidence CROSS JOIN session_items i
  ON i.session_id=? AND i.id=evidence.value WHERE ${eligibleResult}`;

// A completed review identifies the exact responses it accepted. Reading every
// assistant turn would turn interim drafts back into final deliverables.
export function childResultArtifactPins(store, task) {
  assertChildArtifactWorker();
  const review = store.selectOne("SELECT recovery_json FROM coordination_shadow_reclamation WHERE task_id=?", [task.id]);
  const reviewed = parseJson(review?.recovery_json ?? "null", null)?.evidence;
  let items;
  if (Array.isArray(reviewed) && reviewed.length) {
    // Fix both components of the message primary key. Starting at session_items
    // made SQLite scan every historical payload for a handful of accepted IDs.
    const sessions = store.selectAll("SELECT id FROM sessions WHERE task_id=?", [task.id]);
    items = [];
    for (const session of sessions) {
      for (let offset = 0; offset < reviewed.length; offset += 200) {
        items.push(...store.selectAll(reviewedChildMessageSql,
          [JSON.stringify(reviewed.slice(offset, offset + 200)), session.id]));
      }
    }
  } else if (!review) {
    items = store.selectAll(`SELECT i.session_id,i.id,i.text,i.presentation_text,i.raw_metadata_json FROM session_items i
      WHERE i.session_id=? AND ${eligibleResult} ORDER BY i.created_at DESC,i.rowid DESC LIMIT 1`, [task.current_session_id ?? null]);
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
  assertChildArtifactWorker();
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

export function ownedChildArtifacts(store, taskId, sessionIds, outputIds = null) {
  assertChildArtifactWorker();
    return store.selectAll(`SELECT a.artifact_id AS artifactId,a.title,a.status,a.resource_version AS resourceVersion,
      a.current_version AS currentVersion,a.approved_version AS approvedVersion,a.bound_task_id AS boundTaskId,
      a.bound_session_id AS boundSessionId,l.source_class AS sourceClass FROM artifacts a
      LEFT JOIN child_artifact_lifecycle l ON l.artifact_id=a.artifact_id
      WHERE (a.bound_task_id=? OR a.bound_session_id IN (SELECT value FROM json_each(?)))
        ${outputIds ? "AND (l.artifact_id IS NULL OR a.artifact_id IN (SELECT value FROM json_each(?)))" : ""}
      ORDER BY a.artifact_id`, [taskId, JSON.stringify(sessionIds), ...(outputIds ? [JSON.stringify(outputIds)] : [])]);
}

export function selectChildArtifacts(store, task, sessionIds, { preview = false } = {}) {
  assertChildArtifactWorker();
    const outputs = childResultArtifactPins(store, task);
    const candidates = ownedChildArtifacts(store, task.id, sessionIds, preview ? null : [...outputs.keys()]).filter(item => item.status === "active");
    const owned = new Set(candidates.map(item => item.artifactId));
    for (const id of outputs.keys()) {
      if (owned.has(id)) continue;
      const existing = store.getArtifact(id);
      if (!existing || existing.projectId !== task.project_id || existing.status !== "active") {
        throw failure("CHILD_ARTIFACT_VERSION_UNAVAILABLE", `成果链接 ${id} 无法在本项目读取，请在最终回复中补齐有效的固定链接。`);
      }
      candidates.push({ ...existing, referenceOnly: true });
    }
    return candidates.map(item => {
      const deliveryVersions = fixedDeliveryVersions(store, item, outputs.get(item.artifactId)?.values() ?? []);
      const original = item.sourceClass === "original";
      const disposition = childArtifactDisposition({ outputs: deliveryVersions, userKept: original,
        externallyReferenced: preview && hasSurvivingConsumer(store, item.artifactId, task.id),
        managedWorkingFile: item.sourceClass === "worker" });
      return { ...item, disposition, referenceOnly: item.referenceOnly || original,
        ...(deliveryVersions.length ? { deliveryVersions } : {}) };
    }).sort((left, right) => left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0);
}

function assertChildArtifactWorker() {
  if (isMainThread) throw Object.assign(new Error("Child artifact queries require a database Worker."),
    { code: "DATABASE_THREAD_BOUNDARY", statusCode: 503 });
}

function failure(code, message) {
  return Object.assign(new Error(message), { code, statusCode: 409 });
}

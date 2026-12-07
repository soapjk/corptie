import { isMainThread } from "node:worker_threads";
import { messageArtifactPins, resolveMessagePins } from "./artifactRetention.mjs";
import { parseJson } from "../store/storedJson.mjs";

// A completed review identifies the exact responses it accepted. Reading every
// assistant turn would turn interim drafts back into final deliverables.
export function childResultArtifactPins(store, task) {
  assertChildArtifactWorker();
  const review = store.records.childArtifactSelection.reviewRecovery(task.id);
  const reviewed = parseJson(review?.recovery_json ?? "null", null)?.evidence;
  let items;
  if (Array.isArray(reviewed) && reviewed.length) {
    // Fix both components of the message primary key. Starting at session_items
    // made SQLite scan every historical payload for a handful of accepted IDs.
    const sessions = store.records.childArtifactSelection.taskSessions(task.id);
    items = [];
    for (const session of sessions) {
      for (let offset = 0; offset < reviewed.length; offset += 200) {
        items.push(...store.records.childArtifactSelection.reviewedMessages(reviewed.slice(offset, offset + 200), session.id));
      }
    }
  } else if (!review) {
    items = store.records.childArtifactSelection.lastResult(task.current_session_id ?? null);
  } else { items = []; }
  const outputs = new Map();
  for (const item of items) {
    const parsed = messageArtifactPins(item.text, item.presentation_text, parseJson(item.raw_metadata_json, null));
    const previous = parsed.some(pin => pin.version == null) ? store.records.artifactRetention.messagePins(item.session_id, item.id) : [];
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
    if (!row) {
      throw Object.assign(new Error(`交付文件「${artifact.title}」的 v${number} 缺少匹配的固定版本。`),
        { code: "CHILD_ARTIFACT_VERSION_UNAVAILABLE", statusCode: 409 });
    }
    versions.set(number, { version: number, contentHash: row.contentHash });
  }
  return [...versions.values()].sort((a, b) => a.version - b.version);
}

export function ownedChildArtifacts(store, taskId, sessionIds, outputIds = null) {
  assertChildArtifactWorker();
    return store.records.childArtifactSelection.ownedArtifacts(taskId, sessionIds, outputIds);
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
        externallyReferenced: preview && store.records.artifactRetention.hasSurvivingConsumer(item.artifactId, task.id),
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

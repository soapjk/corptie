import { isMainThread } from "node:worker_threads";
import { checkedArtifactHash } from "./artifactAuthorization.mjs";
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
    const sessions = store.records.childArtifactSelection.workerSessions(task.id);
    items = [];
    for (const session of sessions) {
      for (let offset = 0; offset < reviewed.length; offset += 200) {
        items.push(...store.records.childArtifactSelection.reviewedMessages(reviewed.slice(offset, offset + 200), session.id));
      }
    }
  } else if (!review) {
    items = store.records.childArtifactSelection.lastResult(task.legacy_session_id ?? null);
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

// Only positively tracked working files may be purged. Keep legacy files intact.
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
    const previous = versions.get(number);
    const contentHash = checkedArtifactHash(row.contentHash, pin.contentHash, previous?.contentHash);
    const referenceIds = previous?.referenceIds ?? [];
    if (pin.referenceId != null && !referenceIds.includes(pin.referenceId)) referenceIds.push(pin.referenceId);
    versions.set(number, { version: number, contentHash, ...(referenceIds.length && { referenceIds }) });
  }
  return [...versions.values()].sort((a, b) => a.version - b.version);
}

export function ownedChildArtifacts(store, workerSessionId, sessionIds, outputIds = null) {
  assertChildArtifactWorker();
  return store.records.childArtifactSelection.ownedArtifacts(workerSessionId, sessionIds, outputIds);
}

export function selectChildArtifacts(store, task, sessionIds, { preview = false, transfer = null } = {}) {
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
  const priorPins = transfer?.pins.length ? new Map(transfer.pins) : null;
  return candidates.map(item => {
    const deliveryVersions = fixedDeliveryVersions(store, item, outputs.get(item.artifactId)?.values() ?? []);
    // On refresh the parent may already own the accepted file. Match the
    // durable ownership receipt, never an unrelated grant for the same bytes.
    const prior = priorPins?.get(item.artifactId);
    const transferred = prior && item.referenceOnly && item.scope === "session" && item.boundSessionId === transfer.parentSessionId
      && prior.length === deliveryVersions.length && deliveryVersions.every((pin, index) =>
        prior[index].version === pin.version && prior[index].contentHash === pin.contentHash)
      && store.records.childArtifactSelection.transferReceipt(transfer, item);
    if ((item.referenceOnly && item.scope !== "project" && !transferred) || deliveryVersions.some(pin => pin.referenceIds)) {
      const grants = store.listArtifactReferences({ artifactId: item.artifactId, sessionId: task.legacy_session_id });
      assertDeliveryGrants(task, item, deliveryVersions, grants);
    }
    const original = item.sourceClass === "original";
    const disposition = childArtifactDisposition({ outputs: deliveryVersions, userKept: original,
      externallyReferenced: preview && store.records.artifactRetention.hasSurvivingConsumer(item.artifactId, task.id),
      managedWorkingFile: item.sourceClass === "worker" });
    return { ...item, disposition, referenceOnly: item.referenceOnly || original,
      ...(deliveryVersions.length ? { deliveryVersions } : {}) };
  }).sort((left, right) => left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0);
}

// Keep the exact grant named by each fixed link through staging and commit.
// An alternate grant for the same bytes cannot resurrect a revoked link.
export function assertDeliveryGrants(worker, artifact, versions, grants) {
  if (!worker?.legacy_session_id || worker.deletion_status || worker.deleted_at)
    throw failure("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "子会话无法读取交付文件。");
  for (const pin of versions) {
    const matches = ref => !ref.revokedAt && ref.artifactId === artifact.artifactId
      && ref.projectId === worker.project_id && ref.sessionId === worker.legacy_session_id
      && ref.pinnedVersion === pin.version;
    if (pin.referenceIds?.length
      ? !pin.referenceIds.every(id => grants.some(ref => ref.referenceId === id && matches(ref)))
      : artifact.scope !== "project" && artifact.boundSessionId !== worker.legacy_session_id && !grants.some(matches)) {
      throw failure("CHILD_ARTIFACT_VERSION_UNAVAILABLE", "子会话没有该私有成果固定版本的有效引用。");
    }
  }
}

function assertChildArtifactWorker() {
  if (isMainThread) throw Object.assign(new Error("Child artifact queries require a database Worker."),
    { code: "DATABASE_THREAD_BOUNDARY", statusCode: 503 });
}

function failure(code, message) {
  return Object.assign(new Error(message), { code, statusCode: 409 });
}

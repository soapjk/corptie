import {
  ARTIFACT_CONTEXT_POLICY_REVISION,
  boundArtifactSummary, estimateArtifactTokens, serializedUtf8Bytes
} from "./artifactContextMetadata.mjs";

const RELATION_ORDER = new Map([
  "implementation_spec", "security_requirement", "test_plan", "research_evidence",
  "handoff", "acceptance_evidence"
].map((value, index) => [value, index]));
const CONTEXT_RELATION_ORDER = Object.freeze({
  session_reference: 1,
  session_owned_unreferenced: 3,
  work_unreferenced: 4
});

export function buildArtifactContextIndex({ store, session } = {}) {
  const projectId = session?.projectId ?? session?.project_id ?? null;
  const sessionKind = session?.sessionKind ?? session?.session_kind ?? null;
  const sessionId = session?.id ?? null;
  if (!store || !projectId || !sessionId || !["worker", "projectChat"].includes(sessionKind)
      || session.deletedAt || session.shadowOwnerSessionId || session.sessionPurpose === "coordinationShadow"
      || sessionKind === "worker" && (!session.workerSessionId
        || session.logicalSessionId && session.workerSessionId !== session.logicalSessionId)) {
    return emptyIndex(sessionKind);
  }
  const references = store.listArtifactReferences({ sessionId }).filter(ref =>
    ref.sessionId === sessionId && !ref.revokedAt && ref.projectId === projectId);
  const byArtifact = new Map();
  for (const reference of references) {
    const group = byArtifact.get(reference.artifactId) ?? [];
    group.push(reference);
    byArtifact.set(reference.artifactId, group);
  }
  const candidates = [];
  const artifacts = store.listArtifactContextCandidates(projectId, sessionId, sessionKind === "projectChat", [...byArtifact.keys()]);
  const pinned = [];
  for (const artifact of artifacts) {
    const activeReferences = byArtifact.get(artifact.artifactId) ?? [];
    const pin = activeReferences.length ? canonicalPin(activeReferences)
      : { pinnedVersion: artifact.approvedVersion ?? artifact.currentVersion, pinnedHash: null };
    if (pin?.pinnedVersion) pinned.push({ artifact, activeReferences, pin });
  }
  const versions = new Map(store.listArtifactContextVersions(pinned.map(({artifact,pin}) =>
    [artifact.artifactId,pin.pinnedVersion])).map(version => [version.artifactId,version]));
  for (const { artifact, activeReferences, pin } of pinned) {
    const artifactId = artifact.artifactId;
    const version = versions.get(artifactId);
    if (!version) continue;
    const summary = boundArtifactSummary(artifact.summary);
    const pending = canonicalPending(activeReferences);
    const manageable = !session.archived && (artifact.scope === "project"
      || sessionKind === "worker" && artifact.boundSessionId === sessionId);
    candidates.push({
      artifactId,
      title: artifact.title,
      ...summary,
      scope: artifact.scope,
      kind: artifact.kind,
      categoryPath: artifact.categoryPath,
      tags: artifact.tags,
      visibility: artifact.visibility,
      pinnedVersion: pin.pinnedVersion,
      contentHash: version.contentHash,
      byteLength: version.byteLength,
      mimeType: version.mimeType,
      required: activeReferences.some((reference) => reference.required),
      contextRelation: activeReferences.length ? "session_reference"
        : artifact.scope === "session" ? "session_owned_unreferenced" : "work_unreferenced",
      relations: [...new Set(activeReferences.map((reference) => reference.relation))]
        .sort((left, right) => relationRank(left) - relationRank(right) || left.localeCompare(right)),
      referenceIds: activeReferences.map((reference) => reference.referenceId).sort(),
      access: { read: true, write: manageable, delete: manageable },
      pendingUpdate: pending,
      authorizedAt: activeReferences.reduce((latest, reference) =>
        reference.authorizedAt > latest ? reference.authorizedAt : latest, "")
    });
  }
  candidates.sort(artifactIndexOrder);
  const items = candidates.map(({ authorizedAt: _authorizedAt, ...item }) => item);
  const serialized = JSON.stringify(items);
  const packed = { items: Object.freeze(items),
    usage: Object.freeze({ itemCount: items.length, serializedUtf8Bytes: serializedUtf8Bytes(items), estimatedTokens: estimateArtifactTokens(serialized) }),
    omittedCount: 0, omissionReasons: Object.freeze({}), estimatorRevision: "unicode-scalars-or-utf8-div3-v1" };
  const requiredCandidateCount = candidates.filter((item) => item.required === true).length;
  const requiredIncludedCount = packed.items.filter((item) => item.required === true).length;
  return Object.freeze({
    policyRevision: ARTIFACT_CONTEXT_POLICY_REVISION,
    items: packed.items,
    usage: packed.usage,
    omittedArtifactCount: packed.omittedCount,
    omittedCount: packed.omittedCount,
    requiredOmittedCount: requiredCandidateCount - requiredIncludedCount,
    omissionReasons: packed.omissionReasons,
    estimatorRevision: packed.estimatorRevision
  });
}

export function artifactIndexOrder(left, right) {
  if (left.required !== right.required) return left.required ? -1 : 1;
  const leftPriority = CONTEXT_RELATION_ORDER[left.contextRelation] ?? 4;
  const rightPriority = CONTEXT_RELATION_ORDER[right.contextRelation] ?? 4;
  if (leftPriority !== rightPriority) return leftPriority - rightPriority;
  if (Boolean(left.pendingUpdate) !== Boolean(right.pendingUpdate)) return left.pendingUpdate ? -1 : 1;
  const leftRelation = Math.min(...left.relations.map(relationRank));
  const rightRelation = Math.min(...right.relations.map(relationRank));
  if (leftRelation !== rightRelation) return leftRelation - rightRelation;
  if (left.authorizedAt !== right.authorizedAt) return right.authorizedAt.localeCompare(left.authorizedAt);
  return left.artifactId.localeCompare(right.artifactId);
}

function canonicalPin(references) {
  const pins = new Map(references.map((reference) => [
    `${reference.pinnedVersion}`,
    { pinnedVersion: reference.pinnedVersion, pinnedHash: reference.pinnedHash }
  ]));
  if (pins.size !== 1) return null;
  return pins.values().next().value;
}

function canonicalPending(references) {
  const pending = references
    .filter((reference) => reference.pendingVersion != null)
    .sort((left, right) => right.pendingVersion - left.pendingVersion)[0];
  return pending ? { version: pending.pendingVersion, contentHash: pending.pendingHash } : null;
}

function relationRank(value) { return RELATION_ORDER.get(value) ?? Number.MAX_SAFE_INTEGER; }

function emptyIndex(sessionKind) {
  return Object.freeze({
    policyRevision: ARTIFACT_CONTEXT_POLICY_REVISION,
    items: Object.freeze([]),
    usage: Object.freeze({ estimatedTokens: 0, serializedUtf8Bytes: 0, itemCount: 0 }),
    omittedArtifactCount: 0,
    omittedCount: 0,
    requiredOmittedCount: 0,
    omissionReasons: Object.freeze({}),
    estimatorRevision: "unicode-scalars-or-utf8-div3-v1"
  });
}

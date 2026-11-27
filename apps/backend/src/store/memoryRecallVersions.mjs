// One stored copy of a memory's injected text, keyed by what the model saw.
//
// A recall must be able to answer "what exactly was injected at that moment",
// but memories are edited in place and there is no version history in the
// `memories` table. Rather than copying every selected memory's text into every
// recall audit (191,540 copies of 660 distinct texts on one production store),
// a snapshot is created only when the text really changes. Recall audits then
// carry just a reference to it.
import { createHash } from "node:crypto";

const FIELDS = ["id", "content", "kind", "ownerType", "ownerId", "primaryTopic"];

// Fingerprint covers every field a reader can display. `snapshotAtRecall` is a
// marker, not content, so it never participates in the identity.
export function memorySnapshotFingerprint(entry) {
  return createHash("sha256")
    .update(JSON.stringify(FIELDS.map(field => entry?.[field] ?? null)))
    .digest("hex")
    .slice(0, 32);
}

export function memoryVersionRow(entry, createdAt) {
  return {
    memory_id: entry?.id ?? null,
    fingerprint: memorySnapshotFingerprint(entry),
    content: entry?.content ?? null,
    kind: entry?.kind ?? null,
    owner_type: entry?.ownerType ?? null,
    owner_id: entry?.ownerId ?? null,
    primary_topic: entry?.primaryTopic ?? null,
    created_at: createdAt
  };
}

export function memoryVersionEntry(row) {
  return {
    id: row.memory_id,
    kind: row.kind ?? null,
    content: row.content ?? null,
    ownerType: row.owner_type ?? null,
    ownerId: row.owner_id ?? null,
    primaryTopic: row.primary_topic ?? null,
    snapshotAtRecall: true
  };
}

// A memory row from the `memories` table uses snake_case columns. Normalising
// it here keeps the version writer and the recall writer on the same shape.
export function memoryVersionEntryFromMemory(memory) {
  return {
    id: memory.id,
    kind: memory.kind ?? null,
    content: memory.content ?? null,
    ownerType: memory.owner_type ?? null,
    ownerId: memory.owner_id ?? null,
    primaryTopic: memory.primary_topic ?? null
  };
}

export function memoryVersionRef(entry, auditId, position, role) {
  return {
    audit_id: auditId,
    memory_id: entry?.id ?? null,
    position,
    role,
    fingerprint: memorySnapshotFingerprint(entry)
  };
}

const databaseContent = Symbol("Artifact content descriptor");

// Created only inside a named Worker handler after validating a data-only DTO.
// Bytes remain on the host; hashing and link parsing happen
// there before the file is atomically published.
export function databaseArtifactContent(input) {
  if (!input || !/^[a-f0-9]{64}$/.test(input.contentHash) || !Number.isSafeInteger(input.byteLength)
    || input.byteLength < 0
    || !Array.isArray(input.documentPins) || input.documentPins.length > 1024) {
    throw Object.assign(new Error("Invalid Artifact content descriptor."), { code: "ARTIFACT_CONTENT_INVALID" });
  }
  return Object.freeze({ [databaseContent]: true, contentHash: input.contentHash, byteLength: input.byteLength,
    documentPins: input.documentPins });
}
export function isDatabaseArtifactContent(value) { return Boolean(value?.[databaseContent]); }

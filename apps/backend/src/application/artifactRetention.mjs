import { linkedArtifactVersions } from "./messageResources.mjs";

export function messageArtifactPins(text, presentationText, metadata) {
  const pins = [...linkedArtifactVersions(text), ...linkedArtifactVersions(presentationText)];
  for (const file of [metadata?.artifacts, metadata?.attachments, metadata?.images].flatMap(value => Array.isArray(value) ? value : [])) {
    if (typeof file?.artifactId !== "string" || !file.artifactId.startsWith("artifact:")) continue;
    if (Number.isSafeInteger(file.version) && file.version > 0) {
      pins.push({ artifactId: file.artifactId, version: file.version, contentHash: file.contentHash,
        ...(file.referenceId != null && { referenceId: file.referenceId }) });
    }
  }
  return pins;
}

export function resolveMessagePins(parsed, previous) {
  const results = new Map();
  for (const pin of parsed) {
    const indexed = pin.version == null ? previous.filter(row => row.artifactId === pin.artifactId) : [];
    for (const fixed of indexed.length ? indexed : [pin]) results.set(JSON.stringify(fixed), fixed);
  }
  return [...results.values()];
}


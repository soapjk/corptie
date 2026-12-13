// The four wire fields identify bytes, never authority. Only an authenticated
// session and an active database reference can authorize the image.
const fields = ["artifactId", "referenceId", "version", "contentHash"];
export function invalidPin() {
  return Object.assign(new Error("Invalid attachment reference."), { code: "INVALID_MESSAGE", statusCode: 400 });
}

export function attachmentPin(value, { strict = false } = {}) {
  if (!value || !fields.some(key => value[key] != null)) return null;
  const { artifactId, referenceId, version, contentHash } = value;
  if (typeof artifactId !== "string" || !/^artifact:[a-zA-Z0-9:_-]{1,200}$/.test(artifactId)
      || typeof referenceId !== "string" || !/^artifact_reference:[a-zA-Z0-9:_-]{1,240}$/.test(referenceId)
      || !Number.isSafeInteger(version) || version <= 0
      || typeof contentHash !== "string" || !/^[a-f0-9]{64}$/.test(contentHash)) {
    if (strict) throw invalidPin();
    return null;
  }
  return { artifactId, referenceId, version, contentHash };
}

// Query fields are expectations only. No caller-supplied project or audience.
export function expectedImagePin(query) {
  if (!fields.some(key => query.has(key))) return null;
  if (!fields.every(key => query.getAll(key).length === 1) || !/^[1-9][0-9]*$/.test(query.get("version"))) throw invalidPin();
  return attachmentPin({ artifactId: query.get("artifactId"), referenceId: query.get("referenceId"),
    version: Number(query.get("version")), contentHash: query.get("contentHash") }, { strict: true });
}

export function uploadPins(value, count) {
  if (value === undefined) return null;
  if (!count || !Array.isArray(value) || value.length !== count) throw invalidPin();
  const pins = value.map(entry => {
    if (entry === null) return null;
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(key => !fields.includes(key))) throw invalidPin();
    const pin = attachmentPin(entry, { strict: true });
    if (!pin) throw invalidPin();
    return pin;
  });
  return pins.some(Boolean) ? pins : null;
}

// A virtual managed path keeps older image clients on the authenticated image
// endpoint. Never copy protected bytes to a second, unrevocable upload path.
export function pinnedImagePath(directory, input) {
  const pin = attachmentPin(input, { strict: true });
  if (!pin) throw invalidPin();
  return directory + "/references/" + Buffer.from(JSON.stringify(pin)).toString("base64url");
}

export function managedImagePin(path) {
  if (typeof path !== "string") return null;
  const index = path.lastIndexOf("/references/");
  if (index < 0) return null;
  if (path.length > 1024) throw invalidPin();
  let value;
  try { value = JSON.parse(Buffer.from(path.slice(index + "/references/".length), "base64url")); }
  catch { throw invalidPin(); }
  if (pinnedImagePath(path.slice(0, index), value) !== path) throw invalidPin();
  return attachmentPin(value, { strict: true });
}

// Project only the known Artifact response containers. Binary and text page
// content, export destinations and reference identities pass through unchanged.
export function publicArtifactResult(value) {
  if (Array.isArray(value)) return value.map(publicArtifactResult);
  if (!value || typeof value !== "object") return value;
  const { storageKey, permissionSnapshotJson, providerBindingId, ...safe } = value;
  for (const key of ["artifact", "artifacts", "version", "versions", "reference", "references", "results"]) {
    if (safe[key] && typeof safe[key] === "object") safe[key] = publicArtifactResult(safe[key]);
  }
  if (Array.isArray(safe.audit)) safe.audit = safe.audit.map(({ details, metadata, ...event }) => event);
  return safe;
}

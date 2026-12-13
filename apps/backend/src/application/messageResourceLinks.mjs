/** Only explicit Markdown destinations in this exact message grant a reference.
 * No text substring matching and no caller-supplied directory authority.
 */
export function messageResourceLinks(text, { limit = 64 } = {}) {
  const links = [];
  let fence = null;
  for (const line of String(text ?? "").split("\n")) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})(.*)$/u);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
      fence = fence ? null : marker[1];
      continue;
    }
    if (fence) continue;
    const prose = line.includes("`") ? line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/gu, "") : line;
    for (const match of prose.matchAll(/!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
      links.push(match[1] ?? match[2]);
      if (links.length >= limit) return links;
    }
  }
  return links;
}

/** Parse the same immutable destination for the message reader and the
 * delivery service. Unversioned links are valid for reading legacy messages. */
export function parseArtifactDestination(destination) {
  if (typeof destination !== "string" || !destination.startsWith("artifact:")) return null;
  let url;
  try { url = new URL(destination); } catch { return null; }
  if (url.protocol !== "artifact:" || url.host || url.hash || !/^[A-Za-z0-9:_-]+$/u.test(url.pathname)
      || [...url.searchParams.keys()].some(key => !["version", "hash", "referenceId"].includes(key) || url.searchParams.getAll(key).length !== 1)) return null;
  const version = url.searchParams.get("version"), contentHash = url.searchParams.get("hash");
  const referenceId = url.searchParams.get("referenceId");
  if (referenceId !== null && (version === null || !/^artifact_reference:[A-Za-z0-9:_-]{1,240}$/.test(referenceId))) return null;
  if ((version === null) !== (contentHash === null)
      || (version !== null && (!/^[1-9][0-9]*$/u.test(version) || !Number.isSafeInteger(Number(version))
        || !/^[a-f0-9]{64}$/u.test(contentHash)))) return null;
  return { artifactId: `artifact:${url.pathname}`, version: version === null ? null : Number(version), contentHash, ...(referenceId && { referenceId }) };
}

export function linkedArtifactVersions(text) {
  if (typeof text !== "string" || !text.includes("artifact:")) return [];
  const pins = new Map();
  for (const destination of messageResourceLinks(text, { limit: Infinity })) {
    const pin = parseArtifactDestination(destination);
    if (pin) pins.set(JSON.stringify(pin), pin);
  }
  return [...pins.values()];
}


export function messageResourceReference(reference={}) {
  return Object.fromEntries(Object.entries({sessionId:reference.sessionId,logicalSessionId:reference.logicalSessionId,
    bindingId:reference.bindingId??reference.providerBindingId,routingVersion:reference.routingVersion}).filter(([,value])=>value!=null));
}

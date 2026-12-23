/** Only explicit Markdown destinations in this exact message grant a reference.
 * No text substring matching and no caller-supplied directory authority.
 */
export function messageResourceLinks(text, { limit = 64 } = {}) {
  return scanResourceLines(String(text ?? "").split("\n"), { limit });
}

function scanResourceLines(lines, { limit, state = {} }) {
  const links = [];
  let fence = state.fence ?? null;
  for (const line of lines) {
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
  state.fence = fence;
  return links;
}

// Keep fence state across I/O boundaries without retaining embedded media.
export function documentPinScanner() {
  const state = {}, pins = new Map();
  let tail = "";
  const consume = line => {
    if (!line.includes("artifact:") && !/^\s*(?:`{3}|~{3})/.test(line)) return;
    for (const destination of scanResourceLines([line], { state, limit: Infinity })) {
      const pin = parseArtifactDestination(destination);
      if (pin) pins.set(JSON.stringify(pin), pin);
      if (pins.size > 1024) throw Object.assign(new Error("Too many document links."), { code: "ARTIFACT_LINK_LIMIT" });
    }
  };
  return {
    push(text) {
      const lines = text.split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop();
      for (const line of lines) consume(line);
      if (tail.length > 524288) {
        // Long base64 runs cannot contain Markdown delimiters or URI schemes.
        tail = tail.replace(/[a-zA-Z0-9+/]{8192,}/g, run => run.slice(0, 32) + "..." + run.slice(-32));
      }
      if (tail.length > 8388608) throw Object.assign(new Error("Document line too long to validate links."), { code: "ARTIFACT_LINK_LIMIT" });
    },
    finish() { consume(tail); return [...pins.values()]; }
  };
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

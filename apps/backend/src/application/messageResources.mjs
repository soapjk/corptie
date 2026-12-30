import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep, parse } from "node:path";
import {messageResourceReference} from "./messageResourceLinks.mjs";

export const MESSAGE_RESOURCE_MAX_BYTES = 20 * 1024 * 1024;
const types = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic",
  ".pdf": "application/pdf", ".csv": "text/csv", ".txt": "text/plain",
  ".json": "application/json", ".md": "text/plain" };
const unavailable = () => Object.assign(new Error("Message resource is unavailable or not permitted."),
  { code: "MESSAGE_RESOURCE_UNAVAILABLE", statusCode: 404 });

export {messageResourceLinks,parseArtifactDestination,linkedArtifactVersions} from "./messageResourceLinks.mjs";

/** Read-only, Session-scoped legacy resource resolution. Never expose arbitrary host paths. */
export async function resolveMessageResource({ store, environmentRoot, ownedImageRoot, reference, itemId, path }) {
  if (typeof itemId !== "string" || !itemId || itemId.length > 512
      || typeof path !== "string" || !path || path.length > 4096) throw unavailable();
  if(typeof store?.readMessageFileAuthority!=="function")throw new TypeError("Message resources require the asynchronous database port.");
  const authority=await store.readMessageFileAuthority(messageResourceReference(reference),itemId,path);
  const requested=authority.requested;
  const mimeType = types[extname(requested).toLowerCase()];
  if (!mimeType) throw unavailable();
  const roots = [environmentRoot && resolve(environmentRoot, "tmp"), authority.cwd, ownedImageRoot].filter(Boolean);
  const candidate = await realpath(requested).catch(() => { throw unavailable(); });
  let permitted = false;
  for (const root of roots) {
    const canonical = await realpath(root).catch(() => null);
    if (!canonical || canonical === parse(canonical).root) continue;
    // Both lexical and canonical containment are required: symlink escapes fail.
    const lexical = relative(resolve(root), resolve(requested));
    const actual = relative(canonical, candidate);
    if ([lexical, actual].every(part => part && !isAbsolute(part)
      && part.split(sep).every(component => component !== ".." && !component.startsWith(".")))) {
      permitted = true; break;
    }
  }
  if (!permitted) throw unavailable();
  return { candidate, mimeType, authority };
}

export async function readMessageResource(options) {
  const { candidate, mimeType, authority } = await resolveMessageResource(options);
  const handle = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw unavailable(); });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MESSAGE_RESOURCE_MAX_BYTES) throw unavailable();
    // Bounded read even if the file grows concurrently.
    const data = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < data.length) {
      const { bytesRead } = await handle.read(data, count, data.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== info.size) throw unavailable();
    await options.store.readMessageFileAuthority(messageResourceReference(options.reference),options.itemId,options.path,authority.fingerprint);
    return { data: data.subarray(0, count), mimeType, byteLength: count, fileName: basename(candidate) };
  } finally { await handle.close(); }
}

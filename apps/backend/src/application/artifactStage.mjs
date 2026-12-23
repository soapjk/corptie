import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { extname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { artifactError } from "./artifactAuthorization.mjs";
import { ensureArtifactStorageParent, safeArtifactStoragePath } from "./artifactStorageLayout.mjs";
import { documentPinScanner } from "./messageResourceLinks.mjs";

const invalid = () => artifactError("ARTIFACT_STAGE_FORBIDDEN", "Use a regular staged file belonging to this Session.", 403);
const missing = () => artifactError("ARTIFACT_STAGE_MISSING", "The staged file is unavailable in this Session.", 404);
function location(owner, id) {
  if (!owner.sessionId || !/^staging:[a-f0-9-]{36}(\.[a-z0-9]{1,16})?$/.test(id)) throw invalid();
  const key = createHash("sha256").update(JSON.stringify([owner.projectId, owner.logicalSessionId ?? owner.sessionId, id])).digest("hex");
  return { key, relative: `tmp/incoming-${key}${extname(id)}` };
}

export async function reserveArtifactFile(root, owner, filename) {
  if (typeof filename !== "string" || filename.length > 200 || !filename.trim() || /[\x00-\x1f/\\]/.test(filename)) throw invalid();
  const suffix = extname(filename).toLowerCase();
  const file_id = "staging:" + randomUUID() + (/^\.[a-z0-9]{1,16}$/.test(suffix) ? suffix : "");
  const path = await ensureArtifactStorageParent(root, location(owner, file_id).relative);
  const handle = await open(path, "wx", 0o600);
  await handle.close();
  return { file_id, path };
}

function unchanged(before, after) {
  return after.isFile() && before.nlink === after.nlink && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

// Always copy from an open descriptor. A writer retaining its original file
// handle must never gain write access to an immutable version.
export async function snapshotArtifactFile(root, owner, id, mimeType) {
  const { key, relative } = location(owner, id);
  return snapshotFile(root, safeArtifactStoragePath(root, relative), mimeType, { key, relative });
}

// Only the local import service accepts a user-selected path. Never consume it.
export function snapshotLocalImport(root, path, mimeType) {
  return snapshotFile(root, path, mimeType);
}

async function snapshotFile(root, path, mimeType, reservation = null) {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (!reservation) throw error;
    if (error.code === "ENOENT") return null; // Check for a committed receipt before reporting a missing file.
    if (["ELOOP", "EACCES", "EPERM"].includes(error.code)) throw invalid();
    throw error;
  });
  if (!source) return { key: reservation.key, missing: true };
  let temp, writer;
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || (reservation && before.nlink !== 1n)) throw invalid();
    if (reservation && !before.size) throw missing();
    const hash = createHash("sha256");
    const scan = /^(text\/|application\/(markdown|x-markdown))/i.test(mimeType) ? documentPinScanner() : null;
    const decoder = new StringDecoder("utf8");
    const target = safeArtifactStoragePath(root, "tmp/" + randomUUID() + ".snapshot");
    writer = await open(target, "wx", 0o600);
    temp = target;
    let byteLength = 0;
    for await (const chunk of source.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 })) {
      byteLength += chunk.length;
      if (BigInt(byteLength) > before.size) throw invalid();
      hash.update(chunk);
      if (scan) scan.push(decoder.write(chunk));
      await writer.writeFile(chunk);
    }
    if (scan) scan.push(decoder.end());
    if (BigInt(byteLength) !== before.size || !unchanged(before, await source.stat({ bigint: true }))) throw invalid();
    await writer.sync();
    const descriptor = { byteLength, contentHash: hash.digest("hex"), documentPins: scan?.finish() ?? [] };
    if (!reservation) return { temp, descriptor };
    return { key: reservation.key, temp, descriptor, async consume() {
      const current = await lstat(safeArtifactStoragePath(root, reservation.relative), { bigint: true });
      if (unchanged(before, current)) await unlink(path);
    } };
  } catch (error) {
    if (temp) await unlink(temp).catch(() => {});
    throw error;
  } finally {
    await Promise.all([source.close(), writer?.close()]);
  }
}

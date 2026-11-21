import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { resolveAgentAvatarsRoot } from "../runtime/agentAvatar.mjs";

const AVATAR_CONTENT_TYPES = {
  ".gif": "image/gif", ".png": "image/png", ".jpeg": "image/jpeg", ".jpg": "image/jpeg",
  ".heic": "image/heic", ".tiff": "image/tiff", ".webp": "image/webp", ".svg": "image/svg+xml",
};

/** Device-safe reads use the same central Worker snapshot as their revision. */
export class ClientReadAPI {
  constructor(store, options = {}) {
    this.store = store;
    this.avatarsRoot = options.avatarsRoot ?? resolveAgentAvatarsRoot(options).avatarsRoot;
  }
  async list(kind, parameters) {
    try { return await this.store.readClientInventoryPage(kind, parameters.toString()); }
    catch (error) { if (error.status == null && error.statusCode != null) error.status = error.statusCode; throw error; }
  }
  async realtimeSnapshot() { return this.store.readClientInventorySnapshot(); }

  /**
   * Resolves the managed avatar file of an active Work for streaming by the gateway.
   * Only files beneath `<avatarsRoot>/works/` qualify; anything else is reported as absent so a
   * stale or hand-edited `avatar_path` can never turn the device API into a file reader.
   */
  async workAvatar(workId) {
    if (typeof workId !== "string" || !workId || workId.length > 512) throw deviceError("INVALID_WORK_ID", 400);
    const work = await this.store.getWork(workId);
    if (!work || work.status !== "active") throw deviceError("WORK_NOT_FOUND", 404);
    const path = typeof work.avatarPath === "string" ? resolve(work.avatarPath) : "";
    const managedRoot = resolve(this.avatarsRoot, "works") + sep;
    if (!path.startsWith(managedRoot)) throw deviceError("AVATAR_NOT_FOUND", 404);
    const contentType = AVATAR_CONTENT_TYPES[extname(path).toLowerCase()];
    if (!contentType) throw deviceError("AVATAR_NOT_FOUND", 404);
    let info;
    try { info = await stat(path); } catch { throw deviceError("AVATAR_NOT_FOUND", 404); }
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw deviceError("AVATAR_NOT_FOUND", 404);
    return { path, contentType, size: info.size, etag: `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"` };
  }
}

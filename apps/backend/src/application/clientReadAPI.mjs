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
   * Resolves the managed avatar file of an active Project for streaming by the gateway.
   * Current and historical managed project avatar directories qualify; anything else is reported as absent so a
   * stale or hand-edited `avatar_path` can never turn the device API into a file reader.
   */
  async projectAvatar(projectId) {
    if (typeof projectId !== "string" || !projectId || projectId.length > 512) throw deviceError("INVALID_PROJECT_ID", 400);
    const project = await this.store.getProject(projectId);
    if (!project || project.status !== "active") throw deviceError("PROJECT_NOT_FOUND", 404);
    const path = typeof project.avatarPath === "string" ? resolve(project.avatarPath) : "";
    const managedRoots = ["projects", "works"].map(kind => resolve(this.avatarsRoot, kind) + sep);
    if (!managedRoots.some(root => path.startsWith(root))) throw deviceError("AVATAR_NOT_FOUND", 404);
    const contentType = AVATAR_CONTENT_TYPES[extname(path).toLowerCase()];
    if (!contentType) throw deviceError("AVATAR_NOT_FOUND", 404);
    let info;
    try { info = await stat(path); } catch { throw deviceError("AVATAR_NOT_FOUND", 404); }
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw deviceError("AVATAR_NOT_FOUND", 404);
    return { path, contentType, size: info.size, etag: `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"` };
  }
}

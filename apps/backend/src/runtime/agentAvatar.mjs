import { randomUUID } from "node:crypto";
import { builtinRoleAvatarId, validateRoleAvatarReference } from "../domain/builtinRoleAvatar.mjs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import os from "node:os";
import { basename, extname, join, resolve } from "node:path";

// Agent 头像落盘约定（头像只属于 Agent，会话统一继承其头像）。
//
// 头像文件统一复制到 Corptie 数据目录下的 avatars/<agentId>.<ext>：
//   - development: ~/.corptie/development/avatars/
//   - production:  ~/.corptie/avatars/
// 路径作为元数据落库（agents.avatar_path），前端直接读该文件渲染。
// 与 session 头像不同：会话不再单独持有头像，所有入口都走 Agent 头像。

const AVATAR_EXTENSIONS = [".gif", ".png", ".jpeg", ".jpg", ".heic", ".tiff", ".webp", ".svg"];

export function resolveAgentAvatarsRoot(options = {}) {
  const home = resolve(options.homeDir ?? os.homedir());
  const corptieHome = resolve(options.corptieHome ?? process.env.CORPTIE_HOME ?? join(home, ".corptie"));
  const environmentName = options.environmentName === "development" ? "development" : "production";
  const avatarsRoot = environmentName === "development"
    ? join(corptieHome, "development", "avatars")
    : join(corptieHome, "avatars");
  return { home, corptieHome, environmentName, avatarsRoot };
}

// 将一个已存在的头像源文件复制到托管目录，返回规范化后的目标绝对路径。
// 会先清理该 Agent 名下旧的托管头像文件，避免残留。
export async function saveAgentAvatar(agentId, sourcePath, options = {}) {
  const reference = validateRoleAvatarReference(sourcePath);
  if (builtinRoleAvatarId(reference)) {
    await clearAgentAvatarFiles(agentId, options);
    return reference;
  }
  const { avatarsRoot } = resolveAgentAvatarsRoot(options);
  const source = resolve(String(sourcePath ?? ""));
  if (!source) {
    throw new Error("Avatar source path is required.");
  }
  const ext = (extname(source) || ".png").toLowerCase();
  const safeExt = AVATAR_EXTENSIONS.includes(ext) ? ext : ".png";
  const targetDir = join(avatarsRoot, "agents", String(agentId));
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const target = join(targetDir, `avatar-${randomUUID()}${safeExt}`);
  // Import before replacing the old reference. A failed copy keeps the current
  // upload intact; a new path also invalidates every client's static image cache.
  await copyFile(source, target);
  for (const entry of await readdir(targetDir)) {
    const previous = join(targetDir, entry);
    if (previous !== target) await rm(previous, { force: true });
  }
  return target;
}

// 删除某个 Agent 的所有托管头像文件，返回是否确曾存在。
export async function clearAgentAvatar(agentId, options = {}) {
  const existed = await clearAgentAvatarFiles(agentId, options);
  return existed;
}

export async function saveProjectAvatar(projectId, sourcePath, options = {}) {
  requireAvatarDirectoryId(projectId);
  const path = await saveManagedAvatar("projects", projectId, sourcePath, options);
  await clearManagedAvatarFiles("works", projectId, options);
  return path;
}

export async function clearProjectAvatar(projectId, options = {}) {
  requireAvatarDirectoryId(projectId);
  const current = await clearManagedAvatarFiles("projects", projectId, options);
  const legacy = await clearManagedAvatarFiles("works", projectId, options);
  return current || legacy;
}

function requireAvatarDirectoryId(id) {
  if (typeof id !== "string" || !id || id === "." || id === ".." || basename(id) !== id) {
    throw Object.assign(new Error("Invalid project avatar directory."), { code: "INVALID_PROJECT_ID", statusCode: 400 });
  }
}

async function clearAgentAvatarFiles(agentId, options = {}) {
  return clearManagedAvatarFiles("agents", agentId, options);
}

async function saveManagedAvatar(kind, entityId, sourcePath, options = {}) {
  const { avatarsRoot } = resolveAgentAvatarsRoot(options);
  const source = resolve(String(sourcePath ?? ""));
  if (!source) throw new Error("Avatar source path is required.");
  const ext = (extname(source) || ".png").toLowerCase();
  const safeExt = AVATAR_EXTENSIONS.includes(ext) ? ext : ".png";
  const targetDir = join(avatarsRoot, kind, String(entityId));
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await clearManagedAvatarFiles(kind, entityId, options);
  const target = join(targetDir, `avatar${safeExt}`);
  await copyFile(source, target);
  return target;
}

async function clearManagedAvatarFiles(kind, entityId, options = {}) {
  const { avatarsRoot } = resolveAgentAvatarsRoot(options);
  const targetDir = join(avatarsRoot, kind, String(entityId));
  const entries = await readdir(targetDir).catch(() => []);
  for (const entry of entries) {
    await rm(join(targetDir, entry), { force: true });
  }
  return entries.length > 0;
}

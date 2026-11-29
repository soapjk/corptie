import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, rmdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import os from "node:os";

// Adapter-owned provider state. Thread IDs remain resources, not actors.
// Existing/unindexed threads always route to the legacy isolated Home.
export class CodexEnvironmentRegistry {
  constructor({ path, isolatedHome, nativeHome = join(os.homedir(), ".codex"), hasExistingSessions = () => false }) {
    Object.assign(this, { path, isolatedHome: resolve(isolatedHome), nativeHome: resolve(nativeHome), hasExistingSessions });
    if (this.nativeHome === this.isolatedHome) this.nativeHome = join(os.homedir(), ".codex");
    this.legacy = this.profile("isolated", this.isolatedHome);
    this.state = { version: 1, legacyProfileId: this.legacy.profileId, defaultProfileId: this.legacy.profileId,
      profiles: { [this.legacy.profileId]: this.legacy }, threads: {} };
    this.newThreadRoutes = new Map();
    this.pending = Promise.resolve();
  }

  profile(mode, home) {
    return { profileId: `codex-home:${createHash("sha256").update(`${mode}:${home}`).digest("hex").slice(0, 24)}`,
      mode, home, revision: 1 };
  }

  async initialize() {
    try {
      const saved = JSON.parse(await readFile(this.path(), "utf8"));
      if (saved.version !== 1 || !saved.profiles?.[saved.defaultProfileId] || !saved.threads) {
        throw new Error("Codex 环境记录损坏，请恢复本地配置。");
      }
      this.state = saved;
      if (saved.nativeHome) this.nativeHome = saved.nativeHome;
      const legacy = saved.profiles[saved.legacyProfileId]
        ?? Object.values(saved.profiles).find(profile => profile.mode === "isolated" && profile.home === this.isolatedHome);
      if (legacy) this.legacy = legacy;
      this.state.legacyProfileId = this.legacy.profileId;
      this.state.profiles[this.legacy.profileId] ??= this.legacy;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const directory = this.path() + ".pending";
    const markers = await readdir(directory).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const marker of markers) {
      const [profileId, threadId] = marker.split(" ").map(decodeURIComponent);
      if (!this.state.threads[threadId]) {
        const profile = this.state.profiles[profileId];
        if (!profile || !threadId) throw new Error("Cannot restore pending Codex thread route.");
        await this.register(profile, { threadId });
      }
      await rmdir(join(directory, marker));
    }
    // Corptie's managed Home is authoritative until the user explicitly selects
    // another environment. Restarting must preserve that selection and every
    // existing thread binding; never infer a switch from a native installation.
  }

  get current() { return this.state.profiles[this.state.defaultProfileId]; }

  selection(input) {
    if (!input) return this.current;
    if (!["native", "isolated"].includes(input.mode)) throw new Error("请选择有效的运行环境。");
    const home = input.mode === "isolated" ? this.isolatedHome : input.home?.trim() || this.nativeHome;
    if (!isAbsolute(home)) throw new Error("Codex Home 必须是绝对目录路径。");
    if (input.mode === "native" && resolve(home) === this.isolatedHome) throw new Error("请选择本机 Codex Home，而不是 Corptie 独立目录。");
    return this.profile(input.mode, resolve(home));
  }

  async validate(profile) {
    if (profile.mode === "isolated") return profile;
    try {
      if (!(await stat(profile.home)).isDirectory()) throw new Error();
      await access(profile.home, constants.R_OK | constants.W_OK);
      const home = await realpath(profile.home);
      if (home === await realpath(this.isolatedHome).catch(() => this.isolatedHome)) throw new Error();
      return this.profile("native", home);
    } catch (error) {
      // A first official login can create its own Home. Do not create config or
      // import credentials ourselves; custom/legacy missing directories still fail.
      if (error.code === "ENOENT" && profile.home === this.nativeHome) return profile;
      throw Object.assign(new Error("Codex Home 不存在或无法访问，请选择现有目录。"), { code: "PROVIDER_HOME_UNAVAILABLE" });
    }
  }

  async fingerprint(profile) {
    const info = await stat(join(profile.home, "config.toml")).catch(() => null);
    return `${profile.profileId}:${profile.revision}:${info?.mtimeMs ?? 0}:${info?.size ?? 0}`;
  }

  descriptor(profile = this.current) {
    return { ...profile, options: [
      { mode: "native", title: "使用现有 Codex 环境", home: this.nativeHome },
      { mode: "isolated", title: "使用独立 Corptie 环境", home: this.isolatedHome }
    ], canImportAuthentication: profile.mode === "isolated" };
  }

  forThread(threadId) {
    const profileId = this.state.threads[threadId] ?? this.newThreadRoutes.get(threadId) ?? this.legacy.profileId;
    const profile = this.state.profiles[profileId];
    if (!profile) throw new Error("会话原有的 Codex 环境不可用，不能切换 Home 恢复。");
    return profile;
  }

  async registerCreatedThread(profile, threadId, measure) {
    // Unindexed legacy threads already resolve to this same Home after restart.
    // For other Homes preserve a recoverable route before exposing the thread.
    let marker;
    if (profile.profileId !== this.legacy.profileId) {
      marker = join(this.path() + ".pending", encodeURIComponent(profile.profileId) + " " + encodeURIComponent(threadId));
      await measure("codex.route-recovery-marker", () => mkdir(marker, { recursive: true, mode: 0o700 }));
    }
    this.newThreadRoutes.set(threadId, profile.profileId);
    void measure("codex.route-index-background", async () => {
      await this.register(profile, { threadId });
      this.newThreadRoutes.delete(threadId);
      if (marker) await rmdir(marker);
    }).catch(error => console.error("[codex-route-index]", error.code ?? error.name));
  }

  register(profile, { makeDefault = false, threadId } = {}) {
    const operation = this.pending.then(async () => {
      const previous = structuredClone(this.state);
      this.state.profiles[profile.profileId] = profile;
      if (makeDefault) this.state.defaultProfileId = profile.profileId;
      if (makeDefault && profile.mode === "native") this.state.nativeHome = profile.home;
      if (threadId) this.state.threads[threadId] = profile.profileId;
      try { await this.save(); }
      catch (error) { this.state = previous; throw error; }
      if (makeDefault && profile.mode === "native") this.nativeHome = profile.home;
      return profile;
    });
    this.pending = operation.catch(() => {});
    return operation;
  }

  async save() {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.tmp-${process.pid}`;
    await writeFile(temporary, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }
}

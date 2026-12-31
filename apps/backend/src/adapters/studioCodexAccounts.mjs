import { watch } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { CodexAccountManager } from "./codexAccountManager.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";

const unavailable = (code = "CODEX_ACCOUNT_NOT_READY") => Object.assign(
  new Error("Studio 仅跟随正式版当前的 Codex 账号。请在正式版中检查该账号的登录状态。"),
  { code, statusCode: 409, dispatchState: "not_dispatched" }
);

// Only the explicitly configured Studio launcher opts in. Account selection
// belongs to the other app. Thread routes and every writable Home stay local.
export class StudioCodexAccounts extends CodexAccountManager {
  #root;
  #source;
  #watchers = [];

  constructor(options) {
    super(options);
    this.#root = options.sourceRoot;
  }

  async initialize() {
    const root = this.#root;
    if (await realpath(root) !== root || this.registry.isolatedHome.startsWith(root + sep)) {
      throw unavailable();
    }
    for (const profile of Object.values(this.registry.state.profiles)) {
      if (profile.mode !== "isolated" || (profile.home !== this.registry.isolatedHome &&
          (dirname(profile.home) !== this.accountRoot || !/^[a-f0-9]{24}$/.test(basename(profile.home))))) {
        throw unavailable();
      }
    }
    for (const [dir, names] of [
      [root, ["codex-environments.json", "first-run-setup.json"]],
      [join(root, "state"), ["codex-accounts.json"]]
    ]) {
      const watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (!file || names.includes(file)) void this.synchronize().catch(() => {});
      });
      watcher.on("error", () => watcher.close());
      this.#watchers.push(watcher);
    }
    await this.synchronize(false);
  }

  async #selection() {
    const files = ["codex-environments.json", "state/codex-accounts.json", "first-run-setup.json"]
      .map(file => join(this.#root, file));
    const revision = (await Promise.all(files.map(async file => {
      const info = await stat(file, { bigint: true });
      return [info.ino, info.mtimeNs, info.size].join(":");
    }))).join("/");
    if (this.#source?.revision === revision) return this.#source;
    const [environments, accounts, setup] = await Promise.all(files.map(async file => {
      if (await realpath(file) !== file) throw unavailable();
      return JSON.parse(await readFile(file, "utf8"));
    }));
    const id = environments.defaultProfileId;
    const account = accounts.accounts?.[id];
    const profile = environments.profiles?.[id];
    const provider = setup.providers?.["codex-app-server"];
    if (!id || provider?.enabled !== true || provider.userDisabled || account?.id !== id || account?.profileId !== id
        || account.kind !== "chatgpt" || !account.identity || account.deletedAt || account.removedFromListAt
        || (account.state && account.state !== "ready") || profile?.mode !== "isolated"
        || profile.profileId !== id) throw unavailable();
    const home = profile.home;
    const managed = join(this.#root, "runtimes");
    const original = home === join(managed, "codex");
    if ((!original && (dirname(home) !== join(managed, "codex-accounts") ||
          !/^[a-f0-9-]{36}$/i.test(basename(home)))) || await realpath(home) !== home
        || this.registry.profile("isolated", home).profileId !== id) throw unavailable();
    const key = id.slice("codex-home:".length);
    // The model picker can run before the first conversation or quota tick.
    // Give it an isolated, existing CODEX_HOME before publishing the switch.
    const local = join(this.accountRoot, key);
    if (this.#source?.key !== key) {
      await mkdir(this.accountRoot, { recursive: true, mode: 0o700 });
      if (await realpath(this.accountRoot) !== this.accountRoot) throw unavailable();
      await mkdir(local, { recursive: true, mode: 0o700 });
      if (await realpath(local) !== local) throw unavailable();
    }
    return { home, identity: account.identity, revision, key, local };
  }

  // Watch parent directories because the owner atomically replaces its files.
  // Recheck at dispatch too: a delayed/missed notification cannot authorize use
  // of a former account. No production profile ever enters the local registry.
  synchronize(notify = true) {
    return this.serial(async () => {
      const source = await this.#selection().catch(() => null);
      if (source === this.#source) return;
      const previous = this.#source;
      this.#source = source;
      if (previous?.key === source?.key && previous?.identity === source?.identity && previous) return;
      const profile = source ? this.registry.profile("isolated", source.local) : this.registry.legacy;
      this.registry.state.profiles[profile.profileId] = profile;
      this.registry.state.defaultProfileId = profile.profileId;
      this.state.accounts = source ? {
        [profile.profileId]: { id: profile.profileId, profileId: profile.profileId,
          name: "跟随正式版", kind: "chatgpt", identity: source.identity }
      } : {};
      this.quotaChecks.clear();
      // A settings operation may be waiting for this read. Do not wait on
      // that same settings queue to invalidate its previous connection test.
      if (notify) void Promise.resolve(this.onSelected(profile))
        .catch(error => logError("studio.codex-selection", error));
    });
  }

  async credential(profile) {
    const selected = this.#source;
    if (!selected || profile.profileId !== this.registry.current.profileId
        || await realpath(selected.home) !== selected.home) return null;
    const value = await super.credential(selected);
    if (this.#source?.key !== selected.key || this.#source?.identity !== selected.identity || value?.kind !== "chatgpt"
        || value.identity !== selected.identity) return null;
    return { ...value, label: "正式版当前账号" };
  }

  async assertProfileReady(profile = this.registry.current) {
    await this.synchronize();
    if (!this.#source || profile.profileId !== this.registry.current.profileId) throw unavailable();
    await super.assertProfileReady(profile);
  }

  async executionAuthentication(profile, refresh) {
    await this.synchronize();
    if (!this.#source || profile.profileId !== this.registry.current.profileId) throw unavailable();
    // The production app alone rotates refresh tokens. Read its current login
    // again on a refresh request. Never invoke a refresh against its Home.
    const value = await super.executionAuthentication(profile, null);
    if (value.type !== "chatgptAuthTokens" || profile.profileId !== this.registry.current.profileId
        || (refresh?.previousAccountId && refresh.previousAccountId !== value.chatgptAccountId)) {
      throw unavailable("CODEX_ACCOUNT_MISMATCH");
    }
    return value;
  }

  // Codex only exposes the quota to the login owner. Ask the local app for
  // its cached reading, without sending it a token, prompt or Session ID.
  async observeQuota(profile) {
    const identity = this.#source?.identity;
    if (!identity || profile.profileId !== this.registry.current.profileId) throw unavailable();
    const response = await fetch("http://127.0.0.1:47321/provider-model-usage?provider=codex-app-server", {
      redirect: "error", signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw unavailable("STUDIO_QUOTA_UNAVAILABLE");
    const { account, accountFresh } = await response.json();
    if (!accountFresh || !account?.available || account.accountScope !== identity ||
        this.#source?.identity !== identity || profile.profileId !== this.registry.current.profileId) {
      throw unavailable("STUDIO_QUOTA_UNAVAILABLE");
    }
    return { available: true, rateLimits: account.rateLimits, rateLimitsByLimitId: account.rateLimitsByLimitId };
  }

  async list() {
    await this.synchronize();
    const view = await super.list();
    return { ...view, candidates: [], sourceKinds: [],
      capabilities: { login: false, import: false, rename: false, update: false, delete: false },
      accounts: view.accounts.map(item => ({ ...item, canReauthorize: false, canDelete: false,
        credentialPath: "", deletionReason: "请在正式版管理账号。" })) };
  }

  async operation() { throw unavailable("STUDIO_ACCOUNT_MANAGED"); }
  async select() { throw unavailable("STUDIO_ACCOUNT_MANAGED"); }
  async close() {
    for (const watcher of this.#watchers) watcher.close();
    await this.pending;
  }
}

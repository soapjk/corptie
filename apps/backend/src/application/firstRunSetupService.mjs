import { logError } from "../utils/errorDiagnostics.mjs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { executableFingerprint } from "../utils/externalCommand.mjs";

// Provider-independent setup state. Reply tests are optional diagnostics:
// entering the client requires configured, enabled executables, not reply proof.
export class FirstRunSetupService {
  constructor({ path, providers, hasProjects, hasProviderUsage = () => false, runtimeSettings = null, firstProjectSession = () => null, findAssistantSession, createAssistantSession, ensureAssistantGreeting = async () => {}, onDefaultChanged = () => {} }) {
    Object.assign(this, { path, providers, hasProjects, hasProviderUsage, runtimeSettings, firstProjectSession, findAssistantSession, createAssistantSession, ensureAssistantGreeting, onDefaultChanged });
    this.state = { providers: {}, completed: false };
    this.pending = Promise.resolve();
    this.settingsPending = Promise.resolve();
    this.checks = new Map();
    this.discoveryScan = null;
  }

  // Executable discovery shells out to `<program> --version` for every
  // candidate (codex budget 8s, claude 12s). It only populates each provider's
  // version-candidate inventory for the setup/settings panel; it is NOT a
  // precondition for serving sessions. Defer it off the startup readiness path
  // and coalesce callers into one scan. The launch view of an existing install
  // never reads these candidates, so steady-state restarts skip it entirely.
  ensureDiscoveryScanned() {
    if (!this.discoveryScan) {
      this.discoveryScan = Promise.all(this.providers.filter(p => p.programDiscovery).map(p =>
        p.programDiscovery.scan({ additionalPaths: [this.state.providers[p.id]?.configuredPath,
          this.state.providers[p.id]?.path].filter(Boolean) })))
        .catch(error => { logError("firstRun.discovery", error, { stage: "scan" }); this.discoveryScan = null; });
    }
    return this.discoveryScan;
  }

  async initialize() {
    try { this.state = JSON.parse(await readFile(this.path(), "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = { providers: {}, completed: false };
    }
    // Existing installations must never re-enter onboarding on restart, even
    // if an older build left an incomplete first-run marker behind.
    if (!this.state.completed && await this.hasProjects()) await this.save({ ...this.state, completed: true });
    // Older installations already execute sessions without an onboarding row.
    // Carry that existing use forward as intent, without fabricating reply proof.
    if (this.state.completed) {
      const providers = { ...this.state.providers };
      let changed = false;
      for (const provider of this.providers) {
        const saved = providers[provider.id];
        if (typeof saved?.enabled === "boolean" || saved?.userDisabled === true
          || !await this.hasProviderUsage(provider.id)) continue;
        providers[provider.id] = { ...saved, enabled: true };
        changed = true;
      }
      if (changed) await this.save({ ...this.state, providers });
    }
    if (!this.state.completed) await this.ensureDiscoveryScanned();
  }

  command(id, fallback) {
    const saved = this.state.providers?.[id];
    const discovery = this.providers.find(p => p.id === id)?.programDiscovery;
    const pinned = saved?.selectionMode === "manual" || discovery?.describe(saved).mode === "manual";
    return discovery?.controlledPath() || (discovery && !pinned
      ? discovery.describe().recommendedPath : null) || saved?.configuredPath || (saved?.confirmed ? saved.path : null)
      || discovery?.describe().recommendedPath || fallback();
  }

  async row(provider, compact = false) {
    const saved = this.state.providers?.[provider.id];
    const check = this.checks.get(provider.id);
    const program = provider.programDiscovery?.describe(saved);
    const path = check?.path ?? (["controlled", "auto"].includes(program?.mode) && program.recommendedPath ? program.recommendedPath :
      saved?.configuredPath ?? saved?.path ?? program?.recommendedPath ?? provider.discover());
    const fingerprint = await executableFingerprint(path);
    if (compact) {
      return { id: provider.id, path, executable: Boolean(fingerprint), enabled: this.isEnabled(provider.id),
        program, checkState: check ? "checking" : (fingerprint ? "unchecked" : "missing"),
        accounts: provider.accounts ? { selectedAccountId: provider.accounts.settingsAccounts().find(row => row.current)?.id } : null,
        runtime: { source: this.runtimeSettings?.sources?.[provider.id] ?? null } };
    }
    const environment = provider.environmentDescriptor?.();
    const environmentFingerprint = environment ? await provider.environmentFingerprint(environment) : null;
    const environmentMatches = !environment || saved?.probe?.environmentFingerprint === environmentFingerprint;
    const accounts = await provider.accounts?.list();
    const runtime = !accounts && this.runtimeSettings ? await this.runtimeSettings.describe(provider.id) : null;
    const sourceUnchanged = !runtime || (!runtime.sourceChanged && !["account_changed", "unavailable", "missing"].includes(runtime.state));
    const available = Boolean(sourceUnchanged && fingerprint && environmentMatches && saved?.probe?.state === "available" && saved.probe.fingerprint === fingerprint);
    const checkState = check ? "checking" : (!fingerprint ? "missing" : (available ? "available"
      : (sourceUnchanged && environmentMatches && saved?.probe?.fingerprint === fingerprint && saved.probe.state === "failed" ? "failed" : "unchecked")));
    return { id: provider.id, name: provider.name, path: fingerprint || saved || check ? path : "",
      executable: Boolean(fingerprint), enabled: saved?.enabled === true && saved?.userDisabled !== true,
      checkState, message: checkState === "failed" ? saved.probe.message : null,
      ...(runtime ? { runtime } : {}),
      ...(accounts ? { accounts } : {}),
      lastCheckedAt: saved?.probe?.checkedAt ?? null,
      ...(environment ? { environment } : {}),
      ...(program ? { program: { ...program, running: provider.runningPrograms?.() ?? [] } } : {}),
      ...(saved?.probe?.code ? { errorCode: saved.probe.code } : {}) };
  }

  async status() {
    await this.ensureDiscoveryScanned();
    return { providers: await Promise.all(this.providers.map((p) => this.row(p))),
      completed: this.state.completed === true, hasProjects: await this.hasProjects(),
      defaultProviderId: this.state.defaultProviderId ?? null,
      assistantSessionId: (await this.findAssistantSession())?.id ?? null,
      projectSessionId: (await this.firstProjectSession())?.id ?? null };
  }

  serialize(operation) {
    const task = this.pending.then(operation);
    this.pending = task.catch(() => {});
    return task;
  }

  provider(id) {
    const provider = this.providers.find((p) => p.id === id);
    if (!provider) throw new Error("请选择支持的 Provider。");
    return provider;
  }

  check(input) {
    const provider = this.provider(input.providerId);
    let path = typeof input.path === "string" ? input.path.trim() : "";
    const selectionMode = input.selectionMode ?? "manual";
    if (!["auto", "manual", "legacyPinned", "controlled"].includes(selectionMode)) throw new Error("程序选择模式无效。");
    if (provider.programDiscovery) {
      const controlled = provider.programDiscovery.controlledPath();
      if (controlled && path !== controlled) throw new Error("程序路径由运行环境指定，不能在此覆盖。");
      if (selectionMode === "auto") {
        const recommended = provider.programDiscovery.describe().recommendedPath;
        if (!recommended || (path && path !== recommended)) throw new Error("推荐程序已变更，请重新扫描后检测。");
        path = recommended;
      }
    }
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (model.length > 200 || /[\r\n\0]/.test(model)) throw new Error("检测模型无效。");
    let environment;
    try { environment = provider.resolveEnvironment?.(input.environment); }
    catch (error) { return Promise.reject(error); }
    const running = this.checks.get(provider.id);
    if (running?.committing) throw new Error("正在应用程序配置，请稍后重试。");
    if (running?.path === path && running?.environment?.profileId === environment?.profileId
      && running?.model === model && running?.selectionMode === selectionMode
      && running?.checkId === input.checkId) return running.promise;
    running?.controller.abort();
    const check = { path, environment, model, selectionMode, checkId: input.checkId, controller: new AbortController() };
    this.checks.set(provider.id, check);
    check.promise = this.runCheck(provider, check).finally(() => {
      if (this.checks.get(provider.id) === check) this.checks.delete(provider.id);
    });
    return check.promise;
  }

  async runCheck(provider, check) {
    const previous = this.state.providers?.[provider.id];
    const configuredPath = previous?.configuredPath ?? (previous?.confirmed ? previous.path : null);
    const userDisabled = previous?.userDisabled === true && (provider.programDiscovery || previous?.path === check.path);
    const fingerprint = await executableFingerprint(check.path);
    let message = null, code = null;
    let environmentFingerprint = null;
    let environment = check.environment;
    let available = false;
    let effectiveModel = null;
    const preserveWorking = Boolean(provider.programDiscovery && previous?.probe?.state === "available");
    await this.serialize(async () => {
      if (this.checks.get(provider.id) !== check) return;
      if (!environment && !preserveWorking) await this.saveRow(provider.id, { path: check.path, enabled: previous?.enabled === true, userDisabled, configuredPath });
    });
    try {
      if (!fingerprint) throw new Error("请选择可执行文件。");
      if (!provider.accounts) await this.runtimeSettings?.sync(provider.id);
      const release = this.runtimeSettings?.acquire(provider.id);
      let result;
      try { result = await provider.probe(check.path, { signal: check.controller.signal, environment, model: check.model }); }
      finally { release?.(); }
      if (result?.ok !== true) throw new Error("未收到有效回复，请重试。");
      effectiveModel = result.effectiveModel ?? null;
      if (await executableFingerprint(check.path) !== fingerprint) throw new Error("程序已变更，请重新检测。");
      environment = result.environment ?? environment;
      if (environment) {
        environmentFingerprint = await provider.environmentFingerprint(environment);
        if (result.environmentFingerprint && result.environmentFingerprint !== environmentFingerprint) {
          throw new Error("运行环境配置已变更，请重新检测。");
        }
      }
      available = true;
    } catch (error) { logError("provider-setup.probe", error, { providerId: provider.id, stage: "probe" }); message = error.message; code = error.code ?? null; }
    return this.serialize(async () => {
      // A slow response from a replaced path must never enable the new path.
      if (this.checks.get(provider.id) !== check) return this.row(provider);
      const commit = async () => {
        // Do not supersede a partially committed program/Home selection.
        check.committing = true;
        try {
          if (available && (!userDisabled || provider.programDiscovery)) await provider.configure(check.path, { fingerprint, model: check.model });
          if (available && environment) await provider.configureEnvironment(environment);
        } catch (error) { logError("provider-setup.configure", error, { providerId: provider.id, stage: "configure" }); available = false; message = error.message; code = error.code ?? "PROVIDER_BUSY"; }
        this.checks.delete(provider.id);
        // A failed candidate never replaces the working default environment.
        if ((environment || preserveWorking) && !available) return { ...(await this.row(provider)), path: check.path,
          executable: Boolean(fingerprint), checkState: "failed", message, errorCode: code,
          ...(environment ? { environment: provider.environmentDescriptor(environment) } : {}) };
        await this.saveRow(provider.id, { path: check.path, enabled: !userDisabled && (available || previous?.enabled === true), userDisabled,
          configuredPath: available && (!userDisabled || provider.programDiscovery) ? check.path : configuredPath,
          ...(provider.programDiscovery ? { selectionMode: provider.programDiscovery.controlledPath() ? "controlled" : check.selectionMode } : {}),
          probe: { state: available ? "available" : "failed", fingerprint, environmentFingerprint, model: check.model, effectiveModel, message, code, checkedAt: new Date().toISOString() } });
        return this.row(provider);
      };
      if (available && provider.withProgramTransition) {
        try { return await provider.withProgramTransition(check.path, { fingerprint }, commit); }
        catch (error) {
          logError("provider-setup.transition", error, { providerId: provider.id, stage: "program-transition" });
          this.checks.delete(provider.id);
          return { ...(await this.row(provider)), path: check.path,
            checkState: "failed", message: error.message, errorCode: error.code ?? "PROVIDER_BUSY" };
        }
      }
      return commit();
    });
  }

  async scanPrograms(input) {
    const provider = this.provider(input.providerId);
    if (!provider.programDiscovery) throw new Error("此 Provider 不支持多版本程序发现。");
    const saved = this.state.providers[provider.id];
    // Arbitrary files are probed only by the explicit check action; scans
    // enumerate adapter-owned locations and already adopted paths.
    await provider.programDiscovery.scan({ additionalPaths: [saved?.configuredPath, saved?.path].filter(Boolean) });
    return this.row(provider);
  }

  cancelCheck(input) {
    const provider = this.provider(input.providerId);
    const check = this.checks.get(provider.id);
    if (check && !check.committing && input.checkId && check.checkId === input.checkId) {
      check.controller.abort();
      this.checks.delete(provider.id);
    }
    return this.row(provider);
  }

  invalidateConnectionTest(id) {
    return this.serialize(async () => {
      const saved = this.state.providers[id];
      if (!saved?.probe || saved.probe.state !== "available") return;
      // Keep the selected Provider and explicit enable/disable intent. An
      // account notification invalidates proof, not the user's configuration.
      await this.save({ ...this.state, providers: { ...this.state.providers,
        [id]: { ...saved, probe: { ...saved.probe, state: "unchecked", code: "PROVIDER_ACCOUNT_CHANGED" } } } });
    });
  }

  saveSettings(input, { prepare, revalidate } = {}) {
    const operation = this.settingsPending.then(async () => {
      const compact = Boolean(prepare);
      if (prepare) input = await prepare();
      if (!Array.isArray(input.providers) || input.providers.length > this.providers.length) throw new Error("执行引擎设置无效。");
      const seen = new Set(), changes = [];
      // Validate the entire submitted form locally before applying any configuration.
      for (const value of input.providers) {
        const provider = this.provider(value.providerId);
        if (seen.has(provider.id) || typeof value.enabled !== "boolean") throw new Error("执行引擎设置无效。");
        seen.add(provider.id);
        const before = await this.row(provider, compact);
        const path = typeof value.path === "string" ? value.path.trim() : (compact ? before.path : "");
        const programChanged = path !== (compact ? before.path : before.program?.adoptedPath || before.path);
        if ((value.enabled || programChanged) && (!isAbsolute(path) || !await executableFingerprint(path))) throw new Error(`${provider.name}：请选择可执行的程序。`);
        const controlled = provider.programDiscovery?.controlledPath();
        if (programChanged && controlled && controlled !== path) throw new Error("程序路径由运行环境指定，不能覆盖。");
        const accountChanged = value.accountId != null && value.accountId !== before.accounts?.selectedAccountId;
        if (accountChanged) {
          if (!provider.accounts) throw new Error("此执行引擎不支持账号管理。");
          if (this.checks.has(provider.id)) throw new Error("请等待连接检测结束后再切换账号。");
          await provider.accounts.validateSelection(value.accountId);
        }
        const connection = value.connection == null ? null : await this.runtimeSettings?.validateConnection(provider.id, value.connection);
        if (value.connection != null && !connection) throw new Error("此执行引擎不支持手动模型来源。");
        if (connection && provider.accounts) throw new Error("此执行引擎使用账号列表。");
        const oldSource = before.runtime?.source ?? null;
        const source = value.source ?? (compact ? oldSource : null);
        const sourceChanged = JSON.stringify(source && { kind: source.kind, path: source.path })
          !== JSON.stringify(oldSource && { kind: oldSource.kind, path: oldSource.path });
        const applySource = !connection && (sourceChanged || value.confirmSource === true);
        if (applySource) {
          if (provider.accounts) throw new Error("此执行引擎使用账号列表：请在账号列表中指定账号，无需导入凭证来源。");
          if (!this.runtimeSettings || !source || !isAbsolute(source.path ?? "")) throw new Error(`${provider.name}：请选择有效的凭证来源路径。`);
          await this.runtimeSettings.validateSource(provider.id, source);
        }
        if ((programChanged || applySource || connection) && (await this.runtimeSettings?.isBusy(provider.id) || this.checks.has(provider.id))) {
          throw new Error(`${provider.name} 正在执行，请结束当前请求后再保存程序或凭证来源。`);
        }
        changes.push({ provider, value, before, path, programChanged, source, applySource, accountChanged, connection });
      }
      revalidate?.();
      for (const change of changes) {
        const { provider, value, before, path, programChanged, source, applySource, accountChanged } = change;
        if (change.connection) await this.runtimeSettings.saveConnection(provider.id, change.connection);
        if (applySource) {
          revalidate?.();
          await this.saveCredentialSource({ providerId: provider.id, ...source }, compact);
        }
        if (programChanged) await this.setProgram({ providerId: provider.id, path }, compact, revalidate, value.expectedFile);
        if (accountChanged) {
          revalidate?.();
          await provider.accounts.select(value.accountId);
        }
        if (value.enabled !== before.enabled) await this.setEnabled({ providerId: provider.id, path, enabled: value.enabled }, compact, revalidate);
      }
      if (!compact) return this.status();
    });
    this.settingsPending = operation.catch(() => {});
    return operation;
  }

  setProgram(input, compact = false, revalidate, expectedFile) {
    return this.serialize(async () => {
      const provider = this.provider(input.providerId);
      const path = typeof input.path === "string" ? input.path.trim() : "";
      const fingerprint = await executableFingerprint(path);
      if (!fingerprint) throw new Error("请选择可执行的程序。");
      const controlled = provider.programDiscovery?.controlledPath();
      if (controlled && path !== controlled) throw new Error("程序路径由运行环境指定，不能覆盖。");
      if (await this.runtimeSettings?.isBusy(provider.id) || this.checks.has(provider.id)) throw new Error("请等待此引擎的当前请求结束。");
      if (expectedFile && expectedFile !== fingerprint) throw new Error("程序文件已更改，请重新选择。");
      revalidate?.();
      await provider.configure(path, { fingerprint });
      const saved = this.state.providers[provider.id] ?? {};
      await this.saveRow(provider.id, { ...saved, path, configuredPath: path,
        selectionMode: controlled ? "controlled" : "manual", probe: { ...saved.probe, state: "unchecked" } });
      if (!compact) return this.row(provider);
    });
  }

  setEnabled(input, compact = false, revalidate) {
    return this.serialize(async () => {
      const provider = this.provider(input.providerId);
      const row = await this.row(provider, compact);
      if (typeof input.enabled !== "boolean") throw new Error("启用状态无效。");
      if (input.path !== row.path || row.checkState === "checking") throw new Error("路径已变更，请等待检测完成。");
      if (input.enabled && !row.executable) throw new Error("请选择可执行的程序。");
      revalidate?.();
      if (input.enabled) await provider.configure(row.path, this.state.providers[provider.id]?.probe);
      await this.saveRow(provider.id, { ...this.state.providers[provider.id], enabled: input.enabled, userDisabled: !input.enabled,
        ...(row.program ? { selectionMode: row.program.mode } : {}),
        configuredPath: input.enabled ? row.path : this.state.providers[provider.id]?.configuredPath });
      if (!compact) return this.row(provider);
    });
  }

  isEnabled(id) {
    const saved = this.state.providers[id];
    return saved?.enabled === true && saved?.userDisabled !== true;
  }

  assertExecutionAllowed(id) {
    if (!this.isEnabled(id)) throw Object.assign(new Error("此执行引擎已关闭，请在设置中启用后重试。"),
      { code: "PROVIDER_DISABLED", dispatchState: "not_dispatched", statusCode: 409 });
  }

  async saveCredentialSource(input, compact = false) {
    if (this.provider(input.providerId).accounts) throw new Error("此执行引擎使用账号列表：请在账号列表中指定账号，无需导入凭证来源。");
    if (!this.runtimeSettings) throw new Error("此环境不支持凭证来源设置。");
    await this.runtimeSettings.saveSource(input.providerId, input);
    if (!compact) return this.row(this.provider(input.providerId));
  }

  async accountOperation(id, input) {
    const accounts = this.provider(id).accounts;
    if (!accounts) throw new Error("此执行引擎不支持账号管理。");
    return input == null ? accounts.list() : accounts.operation(input);
  }

  async authentication(input) {
    const provider = this.provider(input.providerId);
    if (!provider.authentication) throw new Error("此 Provider 不支持该认证操作。");
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (!await executableFingerprint(path)) throw new Error("请选择可执行文件。");
    return provider.authentication({ ...input, path });
  }

  async saveRow(id, row) {
    const previousDefault = this.state.defaultProviderId;
    const providers = { ...this.state.providers, [id]: row };
    // Explicit defaults remain selected when disabled; execution reports the blocker instead of switching accounts/providers.
    const defaultProviderId = this.state.defaultProviderId ?? this.providers.find(p => providers[p.id]?.enabled)?.id ?? null;
    await this.save({ ...this.state, providers, defaultProviderId });
    if (previousDefault !== defaultProviderId || id === defaultProviderId) this.onDefaultChanged(defaultProviderId);
  }

  prepareAssistant() {
    return this.serialize(() => this.prepareAssistantWithinOperation());
  }

  // Caller owns the serialization lock. Completion and the legacy preparation
  // route share this operation without nesting queue promises.
  async prepareAssistantWithinOperation(language, { afterSetup = false } = {}) {
    let session = await this.findAssistantSession();
    if (afterSetup && session) return { sessionId: session.id };
    const status = await this.status();
    const selected = status.providers.find((p) => p.id === status.defaultProviderId && p.enabled && p.executable)
      ?? status.providers.find((p) => p.enabled && p.executable);
    if (!selected) throw new Error("请先启用至少一个可用 Provider。");
    if (selected.id !== this.state.defaultProviderId) {
      await this.save({ ...this.state, defaultProviderId: selected.id });
      this.onDefaultChanged(selected.id);
    }
    if (!session) {
      await this.provider(selected.id).prepare?.();
      session = await this.createAssistantSession(selected.id);
    }
    if (afterSetup || !this.state.completed) await this.ensureAssistantGreeting(session.id, language);
    return { sessionId: session.id };
  }

  complete({ prepareAssistant = false, language } = {}) {
    return this.serialize(async () => {
      const started = Date.now();
      if (!this.state.completed) {
        const configured = this.providers.some(provider => {
          const saved = this.state.providers[provider.id];
          return this.isEnabled(provider.id) && Boolean(saved?.configuredPath || saved?.path);
        });
        if (!configured) throw new Error("请先启用至少一个已配置的 Provider。");
        await this.save({ ...this.state, completed: true });
        // Enter the workbench immediately. Only the fresh setup path can
        // request this one background preparation, and it sends no prompt.
        if (prepareAssistant === true) {
          const greetingLanguage = language === "en" ? "en" : "zh-Hans";
          void this.serialize(() => this.prepareAssistantWithinOperation(greetingLanguage, { afterSetup: true }))
            .catch(error => logError("firstRun.assistant", error, { stage: "prepare_default_assistant" }));
        }
      }
      console.info("[first-run.complete]", JSON.stringify({ durationMs: Date.now() - started }));
      return { completed: true, providers: [], hasProjects: false };
    });
  }

  async save(state) {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.tmp`;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, path);
    this.state = state;
  }
}

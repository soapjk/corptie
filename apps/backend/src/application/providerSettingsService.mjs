import { randomUUID } from "node:crypto";
import { executableFingerprint } from "../utils/externalCommand.mjs";
import { AGENT_PROVIDER_CAPABILITIES as capabilities } from "../agent-provider/contracts.mjs";
import { clientAccountUsage } from "./clientQuotaProjection.mjs";

const failure = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const conflict = () => failure("ENGINE_CHANGED", "目标设备的配置已更改，请重新载入后核对。");
const invalid = () => failure("ENGINE_SELECTION_INVALID", "所选项目无效，请重新选择。", 400);
const fields = ["enabled", "programId", "accountId", "sourceId"];
const isObject = value => value && typeof value === "object" && !Array.isArray(value);
const sameSource = (a, b) => a && b && a.kind === b.kind && a.path === b.path;

// IDs live only as long as this host's inventory. A client can select a known
// program or source but cannot send a command, credential file or environment.
export class ProviderSettingsService {
  constructor({ setup, registry, readOnly = false }) {
    this.setup = setup;
    this.registry = registry;
    this.readOnly = readOnly;
    this.references = new Map();
    this.manual = new Map();
  }

  async addProgram(serverId, input, revalidate) {
    if (this.readOnly) throw failure("PREVIEW_READ_ONLY", "预览环境不允许修改设置。", 403);
    if (input?.serverId !== serverId) throw conflict();
    const provider = this.setup.providers.find(item => item.id === input.providerId);
    const path = input.path;
    if (!provider?.programDiscovery || provider.programDiscovery.controlledPath()
        || typeof path !== "string" || path.length > 4096 || path.trim() !== path) throw invalid();
    await this.setup.ensureDiscoveryScanned();
    // Resolve on the selected host. Adding a path must neither execute the file
    // nor make it a recommended binary before the user explicitly saves.
    const fingerprint = await executableFingerprint(path);
    if (!fingerprint) throw failure("PROGRAM_NOT_EXECUTABLE", "目标设备上的文件不存在或不可执行。", 400);
    revalidate();
    const resolvedPath = JSON.parse(fingerprint)[0];
    const known = provider.programDiscovery.inventory.find(item => item.resolvedPath === resolvedPath);
    if (!known) {
      const entries = this.manual.get(provider.id) ?? new Map();
      entries.set(resolvedPath, { path, resolvedPath, fingerprint, sources: ["manual"], state: "discovered" });
      if (entries.size > 16) entries.delete(entries.keys().next().value);
      this.manual.set(provider.id, entries);
    }
    const result = await this.readEngines(serverId);
    return { ...result, pickedProgramId: result.engines.find(row => row.id === provider.id)?.programs
      .find(item => item.path === (known?.path ?? path))?.id };
  }

  choices(provider) {
    const id = provider.id;
    const saved = this.setup.state.providers[id] ?? {};
    const discovery = provider.programDiscovery;
    const inventory = discovery?.inventory ?? [];
    const program = discovery?.describe(saved);
    const selected = this.setup.command(id, provider.discover ?? (() => ""));
    const running = provider.runningPrograms?.().filter(item => item.initialized) ?? [];
    const previous = this.references.get(id);
    const current = new Map();
    const reference = key => {
      const token = previous?.get(key) ?? randomUUID();
      current.set(key, token);
      return token;
    };
    const candidates = inventory.slice();
    for (const item of this.manual.get(id)?.values() ?? []) {
      if (!inventory.some(value => value.resolvedPath === item.resolvedPath)) candidates.push(item);
    }
    if (selected && !candidates.some(candidate => candidate.path === selected || candidate.resolvedPath === selected)) {
      candidates.push({ path: selected, sources: ["saved"], state: "missing" });
    }
    const programs = candidates.map(item => ({
      id: reference("program:" + (item.fingerprint ?? item.path)), path: item.path,
      version: item.version ?? null, state: item.state, sources: item.sources,
      recommended: item.path === program?.recommendedPath && item.state === "discovered",
      selected: item.path === selected || item.resolvedPath === selected,
      effective: running.some(p => p.path === item.path || p.path === item.resolvedPath),
      file: item.fingerprint
    }));
    if (!running.length) for (const item of programs) item.effective = item.selected && item.state !== "missing";
    const accounts = provider.accounts?.settingsAccounts() ?? [];
    const sources = [];
    if (!provider.accounts) {
      const runtime = this.setup.runtimeSettings;
      const source = runtime?.sources?.[id];
      const adapter = runtime?.adapters?.[id];
      const entries = adapter?.read ? [...(adapter.candidates ?? [])] : [];
      if (source && !entries.some(value => sameSource(source, value))) entries.unshift(source);
      for (const value of entries) {
        if (sources.some(item => sameSource(item.value, value))) continue;
        const label = value.kind === "connection" ? "自定义模型来源" : value.label || value.name || value.kind;
        sources.push({ id: reference("source:" + value.kind + ":" + value.path), name: label,
          selected: sameSource(source, value) === true, value: { kind: value.kind, path: value.path } });
      }
    }
    this.references.set(id, current);
    return { id, name: provider.name, controlled: program?.mode === "controlled",
      enabled: this.setup.isEnabled(id), programs, sources, accounts,
      programId: programs.find(item => item.selected)?.id ?? null,
      accountId: accounts.find(item => item.current)?.id ?? null,
      sourceId: sources.find(item => item.selected)?.id ?? null };
  }

  async readEngines(serverId) {
    await this.setup.ensureDiscoveryScanned();
    const engines = await Promise.all(this.setup.providers.map(async provider => {
      const row = this.choices(provider);
      const sources = await Promise.all(row.sources.map(async ({ value, ...source }) => {
        const { state } = await this.setup.runtimeSettings.inspect(provider.id, value);
        return { ...source, available: state === "found" };
      }));
      return { ...row, sources, programs: row.programs.map(({ file, ...program }) => program) };
    }));
    return { serverId, defaultProviderId: this.setup.state.defaultProviderId ?? null, engines };
  }

  async quotas(serverId, refresh = false, filter = {}) {
    const enabled = this.setup.providers.filter(provider => this.setup.isEnabled(provider.id));
    const groups = await Promise.all(enabled.map(async ({ id, name }) => {
      try {
        const supports = capability => this.registry.supports(id, capability);
        if (!supports(capabilities.ACCOUNT_QUOTA_OVERVIEW_READ)) {
          return { id, name, state: supports(capabilities.ACCOUNT_USAGE_READ) ? "unavailable" : "unsupported", accounts: [] };
        }
        const rows = await this.registry.invoke(id, capabilities.ACCOUNT_QUOTA_OVERVIEW_READ, {
          refresh: refresh && (!filter.providerId || id === filter.providerId), accountId: filter.accountId
        });
        const accounts = rows.map(({ id, name, current, state, account, observedAt, plan, period }) => ({
          id, name, current, state, observedAt, plan, usage: clientAccountUsage(account),
          ...(period ? { period: { start: period.start, end: period.end, remaining: period.remaining, total: period.total } } : {})
        }));
        return { id, name, state: accounts.length ? "available" : "noAccounts", accounts };
      } catch {
        return { id, name, state: "failed", accounts: [] };
      }
    }));
    return { serverId, groups: groups.filter(group => this.setup.isEnabled(group.id))
      .sort((a, b) => Number(b.state === "available") - Number(a.state === "available")) };
  }

  prepareChange(change) {
    if (!isObject(change) || !isObject(change.before) || !isObject(change.values)) throw invalid();
    const provider = this.setup.providers.find(item => item.id === change.providerId);
    if (!provider) throw invalid();
    const row = this.choices(provider);
    const keys = Object.keys(change.values);
    if (!keys.length || keys.some(key => !fields.includes(key))) throw invalid();
    for (const key of keys) {
      if ((change.before[key] ?? null) !== row[key]) throw conflict();
    }
    const { enabled, programId, accountId, sourceId } = change.values;
    if ("enabled" in change.values && typeof enabled !== "boolean") throw invalid();
    const selection = row.programs.find(item => item.id === (programId ?? row.programId));
    if ("programId" in change.values && (!programId || row.controlled || !selection?.file || selection.state !== "discovered")) throw invalid();
    if ("accountId" in change.values && !row.accounts.some(item => item.id === accountId && item.selectable)) throw invalid();
    const source = row.sources.find(item => item.id === (sourceId ?? row.sourceId));
    if ("sourceId" in change.values && (!sourceId || !source)) throw invalid();
    return { providerId: row.id, enabled: enabled ?? row.enabled,
      ...(programId ? { path: selection.path, expectedFile: selection.file } : {}),
      ...(sourceId ? { source: source.value } : {}), accountId: accountId ?? null };
  }

  async saveChanges(serverId, input, revalidate) {
    if (this.readOnly) throw failure("PREVIEW_READ_ONLY", "预览环境不允许修改设置。", 403);
    if (input?.serverId !== serverId) throw conflict();
    if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > this.setup.providers.length
        || new Set(input.changes.map(change => change?.providerId)).size !== input.changes.length) throw invalid();
    await this.setup.ensureDiscoveryScanned();
    let failed;
    try {
      await this.setup.saveSettings(null, { revalidate, prepare: () => {
        revalidate();
        return { providers: input.changes.map(change => this.prepareChange(change)) };
      } });
    } catch (error) {
      revalidate();
      if (error.code === "ENGINE_CHANGED" || error.code === "ENGINE_SELECTION_INVALID") throw error;
      failed = error.code === "PROVIDER_BUSY" || /正在执行|运行中|当前请求/.test(error.message)
        ? "引擎正在运行，请稍后重试。" : "配置未全部保存，请核对程序、账号或来源。";
    }
    for (const change of input.changes) {
      if (!change.values?.programId) continue;
      const provider = this.setup.provider(change.providerId);
      const path = this.setup.state.providers[provider.id]?.configuredPath;
      if (path && [...(this.manual.get(provider.id)?.values() ?? [])].some(item => item.path === path)) {
        await provider.programDiscovery.scan({ additionalPaths: [path] });
      }
    }
    const result = await this.readEngines(serverId);
    const outcomes = input.changes.flatMap(change => {
      const saved = result.engines.find(row => row.id === change.providerId);
      return Object.entries(change.values).map(([field, value]) => {
        const matches = saved?.[field] === value;
        const waiting = matches && field === "programId" && !saved.programs.some(p => p.id === value && p.effective);
        return { providerId: change.providerId, field, state: matches ? (waiting ? "waiting" : "applied") : "notApplied" };
      });
    });
    return { ...result, outcomes, ...(failed ? { message: failed } : {}) };
  }
}

import { measureCurrentStartup } from "../utils/startupTiming.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import { hasCodexSessionPermissions, withCodexSessionPermissions } from "../utils/codexPermissions.mjs";
import { hasCodexSessionRuntimeConfig, withCodexSessionRuntimeConfig } from "../utils/codexRuntimeConfig.mjs";
import { normalizeNewSessionDefaults, resolveNewCodexRuntimeConfig } from "../utils/newSessionDefaults.mjs";

export function codexAppServerSessionCapabilities(overrides = {}) {
  return {
    canSend: true,
    canSwitchModel: true,
    canSwitchReasoning: true,
    canInterrupt: true,
    canReconnect: false,
    canPrepareExecution: true,
    ...overrides
  };
}

export async function readCodexDefaultConfig(home = join(os.homedir(), ".codex")) {
  const config = await readFile(join(home, "config.toml"), "utf8").catch(() => "");
  const modelMatch = config.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
  const reasoningMatch = config.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
  return {
    model: modelMatch?.[1] ?? null,
    reasoningLevel: reasoningMatch?.[1] ?? null
  };
}

export function createCodexSessionConfiguration({ store, upsertManagedCodexSession, readDefaultConfig = readCodexDefaultConfig }) {
  async function ensureCodexSessionPermissions(session) {
    if (!session) return session;
    const needsPermissions = !hasCodexSessionPermissions(session);
    const needsRuntimeConfig = !hasCodexSessionRuntimeConfig(session);
    if (!needsPermissions && !needsRuntimeConfig) return session;

    // Complete missing product configuration from Corptie defaults only.
    const defaults = normalizeNewSessionDefaults(store.settings().newSessionDefaults);
    const withPermissions = needsPermissions
      ? withCodexSessionPermissions(session, defaults)
      : session;
    const next = needsRuntimeConfig
      ? withCodexSessionRuntimeConfig(withPermissions, {
          model: defaults.codexModel,
          reasoningLevel: defaults.codexReasoningLevel
        })
      : withPermissions;
    if (session.id) await upsertManagedCodexSession(next);
    return next;
  }

  async function resolvedNewCodexRuntimeConfig(input = {}) {
    const defaults = store.settings().newSessionDefaults;
    const configured = resolveNewCodexRuntimeConfig({ request: input, defaults });
    if (configured.model && configured.reasoningLevel) return configured;
    const currentConfig = await measureCurrentStartup("codex.read-config", () => readDefaultConfig());
    return resolveNewCodexRuntimeConfig({ request: input, defaults, currentConfig });
  }

  return { ensureCodexSessionPermissions, resolvedNewCodexRuntimeConfig };
}

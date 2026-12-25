import { logError } from "../utils/errorDiagnostics.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../agent-provider/contracts.mjs";
import { validateFoundationSettings } from "./foundationModelSettings.mjs";

function reject(code, status = 400) {
  throw Object.assign(new Error(code), { status, code });
}

export class FoundationSettingsService {
  constructor({ settings, registry, sessions, backgroundAgentService, taskSummaryService, memoryExtractionScheduler }) {
    Object.assign(this, { settings, registry, sessions, backgroundAgentService, taskSummaryService, memoryExtractionScheduler });
  }

  read(canEditAPI) {
    return { revision: this.settings.revision, value: this.settings.publicValue(), canEditAPI };
  }

  async save(input, canEditAPI, revalidate) {
    const { value, revision, apiKey } = input;
    const fields = ["mode", "providerId", "model", "reasoning", "baseURL"];
    if (Object.keys(input).some(k => !["value", "revision", "apiKey"].includes(k)) ||
        typeof revision !== "string" || !value || fields.some(k => typeof value[k] !== "string") ||
        Object.keys(value).length !== fields.length || (apiKey !== undefined && typeof apiKey !== "string")) {
      reject("INVALID_FOUNDATION_SETTINGS");
    }
    if (revision !== this.settings.revision) reject("SETTINGS_CHANGED", 409);
    if (!canEditAPI && (value.mode === "api" || value.baseURL !== this.settings.value.baseURL || apiKey !== undefined)) {
      reject("API_SETTINGS_FORBIDDEN", 403);
    }
    let next;
    try { next = validateFoundationSettings({ ...value, apiKey }, this.settings.value); }
    catch { reject("INVALID_FOUNDATION_SETTINGS"); }
    if (next.mode !== value.mode) reject("INVALID_FOUNDATION_SETTINGS");
    if (next.mode === "provider" && !this.registry.supports(next.providerId, C.BACKGROUND_PROMPT)) {
      reject("PROVIDER_CAPABILITY_UNAVAILABLE");
    }
    if (next.mode === "provider" && (next.model || next.reasoning) &&
        ["mode", "providerId", "model", "reasoning"].some(k => this.settings.value[k] !== next[k])) {
      if (!next.model || !this.registry.supports(next.providerId, C.MODEL_LIST)) reject("MODEL_UNAVAILABLE");
      let listing;
      try { listing = await this.sessions.listModels(next.providerId); }
      catch { reject("MODEL_CATALOG_UNAVAILABLE"); }
      const model = listing.models?.find(item => item.id === next.model);
      if (!model) reject("MODEL_UNAVAILABLE");
      if (next.reasoning && (!this.registry.supports(next.providerId, C.REASONING_SWITCH) ||
          !model.reasoningLevels?.includes(next.reasoning))) reject("REASONING_UNAVAILABLE");
    }
    revalidate();
    if (revision !== this.settings.revision) reject("SETTINGS_CHANGED", 409);
    try { this.settings.save(next); }
    catch (error) {
      logError("model-settings.update", error, { stage: "update" });
      reject("FOUNDATION_WRITE_FAILED", 500);
    }
    const saved = this.read(canEditAPI);
    try {
      this.backgroundAgentService.cancelCapabilityOperations();
      for (const taskID of [...this.taskSummaryService.running.keys()]) await this.taskSummaryService.request(taskID);
      await this.taskSummaryService.onProviderChanged();
      this.memoryExtractionScheduler?.onModelChanged();
    } catch {
      return { ...saved, refreshFailed: true };
    }
    return saved;
  }
}

export function handleChoiceParserTestHttpRequest({
  request, response, url, store,
  parseChoiceStageWithConfiguredParser, readJson, sendJson
}) {
  if (request.method === "POST" && url.pathname === "/settings/choice-parser/test") {
    readJson(request)
      .then(async (input) => {
        const choiceParser = {
          ...(store.settings().choiceParser ?? {}),
          ...(input?.choiceParser ?? {}),
          agentProxy: input?.agentProxy ?? store.settings().agentProxy
        };
        const sample = [
          "The agent is waiting for your choice:",
          "",
          "1. Open the README and summarize it",
          "2. Run the test suite",
          "3. Cancel and wait for more instructions",
          "",
          "Please choose one option."
        ].join("\n");
        const startedAt = Date.now();
        const parsed = await parseChoiceStageWithConfiguredParser(sample, choiceParser, {
          id: "settings-test",
          provider: "settings"
        });
        const durationMs = Date.now() - startedAt;
        if (!parsed || !Array.isArray(parsed.options) || parsed.options.length < 2) {
          return {
            ok: false,
            error: "Parser did not return enough options for the sample choice prompt.",
            options: parsed?.options ?? [],
            durationMs
          };
        }
        return {
          ok: true,
          options: parsed.options,
          confidence: parsed.confidence ?? 0,
          source: parsed.source ?? choiceParser?.provider ?? "",
          durationMs
        };
      })
      .then((result) => {
        sendJson(response, result.ok ? 200 : 422, result);
      })
      .catch((error) => {
        logError("model-settings.choice-test", error, { stage: "choice-parser-test" });
        sendJson(response, 400, { ok: false, error: error.message });
      });
    return true;
  }

  return false;
}

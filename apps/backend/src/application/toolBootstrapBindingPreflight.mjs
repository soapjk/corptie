const REPLACEMENT_ERROR = "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
const RECOVERY_REQUIRED_CODE = "PROVIDER_TOOL_RECOVERY_REQUIRED";
const RECOVERY_REQUIRED_SUMMARY = "The existing Provider Thread was preserved, but its Tool schema must be upgraded. Start Session Recovery to replace it safely.";

export class ToolBootstrapBindingPreflight {
  constructor(options = {}) {
    this.readCandidates = options.readCandidates;
    this.coordinator = options.coordinator;
    this.maxCandidates = positiveInteger(options.maxCandidates ?? 32, "maxCandidates");
    this.concurrency = positiveInteger(options.concurrency ?? 2, "concurrency");
    if (typeof this.readCandidates !== "function") throw new TypeError("Tool Bootstrap preflight requires a candidate reader.");
    if (typeof this.coordinator?.ensureApplied !== "function") {
      throw new TypeError("Tool Bootstrap preflight requires a materialization coordinator.");
    }
  }

  async run() {
    const candidates = await this.readCandidates(this.maxCandidates);
    const results = new Array(candidates.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await this.#preflight(candidates[index]);
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(this.concurrency, candidates.length) },
      () => worker()
    ));
    return Object.freeze({
      scanned: candidates.length,
      hotApplied: results.filter((result) => result.status === "hot_applied").length,
      recoveryRequired: results.filter((result) => result.status === "recovery_required").length,
      failed: results.filter((result) => result.status === "failed").length,
      results: Object.freeze(results)
    });
  }

  async #preflight(candidate) {
    const input = {
      logicalSessionId: candidate.logical.logicalSessionId,
      providerBindingId: candidate.binding.bindingId,
      desiredDomains: (candidate.record?.desiredDomains ?? []).map((domain) => domain.domainId),
      activeTurn: false,
      phase: "refresh"
    };
    // Startup preparation may verify or reconnect the existing binding, but
    // only an explicit Restart/Recovery operation may replace its Thread.
    if (candidate.untrustedAppliedProof) {
      return this.#markRecoveryRequired(input, candidate.record?.resourceVersion);
    }
    try {
      const result = await this.coordinator.ensureApplied(input);
      return Object.freeze({
        logicalSessionId: input.logicalSessionId,
        sourceBindingId: input.providerBindingId,
        status: result.status === "applied" ? "hot_applied" : "failed",
        code: result.status === "applied" ? null : `PREFLIGHT_${String(result.status).toUpperCase()}`
      });
    } catch (error) {
      if (!safeToReplace(error)) {
        return Object.freeze({
          logicalSessionId: input.logicalSessionId,
          sourceBindingId: input.providerBindingId,
          status: "failed",
          code: error?.code ?? "TOOL_BOOTSTRAP_PREFLIGHT_FAILED"
        });
      }
      // ensureApplied records the low-level Provider rejection first. Replace
      // that implementation detail with the product-level recovery state so
      // an intentional bootstrap ABI upgrade does not surface as a fleet of
      // apparently broken Codex threads after an App update.
      return this.#markRecoveryRequired(input, error.failedResourceVersion ?? candidate.record?.resourceVersion);
    }
  }

  async #markRecoveryRequired(input, expectedVersion) {
    // A tools/list on a resumed Session can win while this candidate is queued.
    const marker = this.coordinator.markBindingRecoveryRequired ?? this.coordinator.invalidateAppliedProof;
    const result = Number.isSafeInteger(expectedVersion) && await marker.call(this.coordinator,
      input.logicalSessionId, input.providerBindingId, RECOVERY_REQUIRED_CODE, RECOVERY_REQUIRED_SUMMARY, expectedVersion);
    if (result?.status === "error" && result.lastErrorCode === RECOVERY_REQUIRED_CODE) return recoveryRequired(input);
    return Object.freeze({
      logicalSessionId: input.logicalSessionId,
      sourceBindingId: input.providerBindingId,
      status: "superseded",
      code: null
    });
  }
}

function recoveryRequired(input) {
  return Object.freeze({
    logicalSessionId: input.logicalSessionId,
    sourceBindingId: input.providerBindingId,
    status: "recovery_required",
    code: RECOVERY_REQUIRED_CODE
  });
}

export function safeToReplace(error) {
  return ["SESSION_TOOL_CATALOG_REFRESH_FAILED", RECOVERY_REQUIRED_CODE].includes(error?.code)
    && error?.dispatchState === "not_sent"
    && error?.recoveryAction === "replace_provider_binding"
    && error?.replacementReason === REPLACEMENT_ERROR;
}

function positiveInteger(value, name) {
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return normalized;
}

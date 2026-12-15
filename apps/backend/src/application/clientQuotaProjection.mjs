// Keep the same field allowlist for a session and the device overview.
export function clientAccountUsage(account, includeScope = false) {
  if (!account || typeof account !== "object") return null;
  const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;
  const window = value => value && typeof value === "object"
    ? { usedPercent: number(value.usedPercent), windowDurationMins: number(value.windowDurationMins), resetsAt: number(value.resetsAt) }
    : null;
  const limit = value => value && typeof value === "object"
    ? { limitId: value.limitId == null ? null : String(value.limitId), limitName: value.limitName == null ? null : String(value.limitName),
      primary: window(value.primary), secondary: window(value.secondary) }
    : null;
  const resetCredits = value => value && Number.isSafeInteger(value.availableCount) && value.availableCount >= 0
    ? { availableCount: value.availableCount,
      credits: Array.isArray(value.credits) ? value.credits.filter(credit => credit && typeof credit === "object").map(credit => ({
        id: typeof credit.id === "string" ? credit.id : null,
        resetType: typeof credit.resetType === "string" ? credit.resetType : null,
        status: typeof credit.status === "string" ? credit.status : null,
        grantedAt: number(credit.grantedAt), expiresAt: number(credit.expiresAt),
        title: typeof credit.title === "string" ? credit.title : null,
        description: typeof credit.description === "string" ? credit.description : null
      })) : null }
    : null;
  return { available: account.available === true, ...(includeScope && typeof account.accountScope === "string" ? { accountScope: account.accountScope } : {}), provider: account.provider == null ? null : String(account.provider),
    model: account.model == null ? null : String(account.model), rateLimits: limit(account.rateLimits),
    rateLimitResetCredits: resetCredits(account.rateLimitResetCredits),
    rateLimitsByLimitId: account.rateLimitsByLimitId && typeof account.rateLimitsByLimitId === "object"
      ? Object.fromEntries(Object.entries(account.rateLimitsByLimitId).map(([key, value]) => [key, limit(value)]).filter(([, value]) => value))
      : null };
}

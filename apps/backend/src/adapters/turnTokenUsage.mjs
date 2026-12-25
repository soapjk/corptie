// ACP session/prompt is per execution. usage_update is a context gauge and
// _meta.quota.model_usage can include different work. Neither is additive.
// Allow a full range of readings to sum without exceeding JS integer precision.
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;

export function acpTurnUsage(usage) {
  if (!usage) return {};
  const fresh = count(usage.inputTokens);
  const read = count(usage.cachedReadTokens);
  const write = count(usage.cachedWriteTokens);
  const output = count(usage.outputTokens);
  const parts = fresh != null && read != null && write != null && output != null
    ? count(fresh + read + write + output) : null;
  const total = count(usage.totalTokens) ?? (usage.totalTokens == null ? parts : null);
  if (total == null) return {};
  if (output == null || output > total || (parts != null && total !== parts)) return { total };
  const input = total - output;
  if ((fresh ?? 0) + (read ?? 0) + (write ?? 0) > input) return { total };
  const thought = count(usage.thoughtTokens);
  return { total, input, output, read, write, thought: thought != null && thought <= output ? thought : null };
}

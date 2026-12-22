import { createHash } from "node:crypto";

export const QUICK_MESSAGE_DEFAULTS = ["继续", "开始开发", "给我一个完整方案"];
export const QUICK_MESSAGE_LIMIT = 8;
const DEFAULTS = new Set(QUICK_MESSAGE_DEFAULTS);
export const QUICK_MESSAGE_COMMON = [...QUICK_MESSAGE_DEFAULTS, "检查并运行测试", "继续开发", "开始实现", "总结一下", "修复这个问题", "提交更改", "Continue", "Run tests"];
const COMMON = new Set(QUICK_MESSAGE_COMMON);

export function eligibleQuickMessage(text) {
  if (typeof text !== "string" || /[\r\n\t]/u.test(text)) return null;
  const value = text.trim().replace(/ +/gu, " ");
  if (!value || [...value].length > 40 || /[\/@\\`:<>{}=]|\d{3,}|password|secret|token|api.?key|sk-|密码|口令|密钥|验证码|www\./iu.test(value)) return null;
  return value;
}

// Only eligibility/text changes affect statistics. Status/echo churn for the
// same accepted user message and streaming Agent output do not wake readers.
export function quickMessageContribution(row) {
  if (!row || row.queue_visibility || row.type !== "userMessage" || !["", "user"].includes(row.presentation_role ?? "")
      || ["failed", "cancelled"].includes(row.status)) return null;
  try { if (JSON.parse(row.raw_metadata_json ?? "{}").images?.length) return null; } catch { return null; }
  return eligibleQuickMessage(row.text);
}

function recommendationKey(text) {
  return text.replaceAll("？", "?").toLocaleLowerCase("en-US");
}

export function rankQuickMessages(workerSessionRows, commonRows, workerSessionId) {
  function frequencies(rows) {
    const counts = new Map();
    for (const row of rows) {
      const text = eligibleQuickMessage(row.text);
      if (!text) continue;
      try { if (JSON.parse(row.raw_metadata_json ?? "{}").images?.length) continue; } catch { continue; }
      const key = recommendationKey(text);
      const item = counts.get(key) ?? { text, count: 0, last: row.created_at ?? "", workers: new Set(), workerCount: 0 };
      item.count += row.count ?? 1;
      item.workerCount = Math.max(item.workerCount, row.worker_count ?? 0);
      if ((row.created_at ?? "") > item.last) { item.last = row.created_at; item.text = text; }
      if (row.worker_session_id) item.workers.add(row.worker_session_id);
      counts.set(key, item);
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last) || a.text.localeCompare(b.text));
  }
  const items = [], seen = new Set();
  function add(value, scope) {
    const key = recommendationKey(value.text);
    if (seen.has(key) || items.length >= QUICK_MESSAGE_LIMIT) return;
    seen.add(key);
    items.push({ id: DEFAULTS.has(value.text) ? `default:${value.text}` : createHash("sha256").update(key).digest("hex").slice(0, 20), text: value.text, scope, count: value.count });
  }
  for (const item of frequencies(workerSessionRows).filter(item => item.count >= 2)) add(item, workerSessionId ? "workerSession" : "session");
  for (const item of frequencies(commonRows).filter(item => COMMON.has(item.text) && item.count >= 3 && Math.max(item.workers.size, item.workerCount) >= 2)) add(item, "common");
  // Defaults only fill spare slots; learned versions keep their real usage.
  for (const text of QUICK_MESSAGE_DEFAULTS) add({ text, count: 0 }, "default");
  return { schemaVersion: 1, workerSessionId: workerSessionId ?? null, items };
}

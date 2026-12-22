// Derived at write time. Keep the original evidence, delivery mode and owner intact.
import { normalizeMemoryLexicalText } from "./memoryLexicalNormalization.mjs";

export const preferenceLimits = Object.freeze({ count: 16, bytes: 12 * 1024 });
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const ignored = new Set("why how what should please 为什么 怎么 如何 是否 使用 开发 项目 任务 所有 必须 时候 进行 还是 需要 应该 之前 之后".split(" "));
const platforms = {
  ios: /\bios\b|iphone/iu, ipados: /ipados|ipad/iu, macos: /macos|mac os/iu,
  android: /android|安卓/iu, windows: /windows/iu, linux: /linux/iu,
  backend: /\bbackend\b|后端|服务端/iu
};
const dimensions = ["application", "platform", "module", "workflow"];
const continuation = /这个|那个|这里|那里|继续|刚才|上面|\b(?:this|that|continue|same)\b/iu;
const switching = /切换|改看|现在看|转到|\b(?:switch|instead)\b/iu;

function words(text) {
  const tokens = new Set();
  for (const { segment, isWordLike } of segmenter.segment(normalizeMemoryLexicalText(text).replace(/验证|校验|检验/g, "测试"))) {
    if (isWordLike && segment.length > 1 && !ignored.has(segment)) tokens.add(segment);
  }
  return [...tokens];
}
function parse(raw, fallback) {
  try { return JSON.parse(raw) ?? fallback; } catch { return fallback; }
}
function platformNames(text) {
  return Object.keys(platforms).filter(key => platforms[key].test(text));
}
export function validatedPreferenceScope(scope, evidence) {
  if (scope == null) return null;
  if (typeof scope !== "object" || Array.isArray(scope)) throw Object.assign(new Error("Invalid preference scope"), {code:"INVALID_MEMORY_CLASSIFICATION", statusCode:400});
  const result = {};
  for (const [key, values] of Object.entries(scope)) {
    if (!dimensions.includes(key) || !Array.isArray(values) || values.length > 8
      || values.some(v => typeof v !== "string" || v.trim().length < 2 || v.length > 64
        || !evidence.toLowerCase().includes(v.toLowerCase()))) throw Object.assign(new Error("Unsupported preference scope evidence"), {code:"INVALID_MEMORY_CLASSIFICATION", statusCode:400});
    if (values.length) result[key] = [...new Set(values.map(v => v.trim().toLowerCase()))];
  }
  return result;
}

export function preferenceRule(content, source, autoApplied, mode, structured, keywords) {
  const data = parse(structured, {});
  const proof = data.extractionRevision ?? data.extraction ?? {};
  const declared = Object.hasOwn(data, "preferenceScope") ? data.preferenceScope : proof.preferenceScope;
  const limits = declared ?? {};
  const facets = Object.fromEntries(dimensions.filter(key => Array.isArray(limits[key]) && limits[key].length)
    .map(key => [key, limits[key].filter(value => typeof value === "string" && value.length >= 2 && value.length <= 64).slice(0, 8)]));
  // Older records have no structured scope. Recognize explicit platform names
  // conservatively and require lexical evidence for an automatic legacy entry.
  if (!facets.platform && declared == null) {
    const named = platformNames(content).filter(platform => platform !== "backend");
    if (named.length) facets.platform = named;
  }
  const manual = source !== "extracted" || !autoApplied;
  const standingEvidence = proof.role === "user" && /所有.{0,6}(开发任务|项目|任务)|每次开发|所有开发|\b(?:every|all) (?:development tasks?|projects?|tasks?)\b/iu.test(proof.evidence ?? "");
  const terms = words(content).slice(0, 96);
  const classifiedGeneral = proof.role === "user" && proof.preferenceScope != null && !Object.keys(limits).length;
  const standing = mode === "applicable_preference" && (manual || standingEvidence || classifiedGeneral);
  const keywordsArray = parse(keywords, []);
  const anchors = Array.isArray(keywordsArray) ? keywordsArray.filter(v => typeof v === "string" && v.trim()).map(v => v.trim().toLowerCase()) : [];
  const keys = standing && !Object.keys(facets).length ? ["*"] :
    [...new Set([...terms, ...anchors.flatMap(words), ...Object.values(facets).flat().flatMap(words)])];
  return { facets, explicitScope: Object.keys(limits).length > 0, standing, terms, anchors, keys };
}

export function preferenceQuery(intent = "", profile = {}) {
  const text = String(intent).slice(0, 8192).toLowerCase();
  const hint = continuation.test(text) && !switching.test(text)
    ? [profile?.taskTitle, ...(profile?.keywords ?? [])].filter(Boolean).join(" ").toLowerCase() : "";
  const terms = words(text);
  let platform = platformNames(text);
  if (!platform.length && hint && profile?.taskTitle) platform = platformNames(profile.taskTitle);
  return { text, hint, terms, platform, contexts: profile?.contexts ?? [],
    keys: [...new Set(["*", ...terms, ...platform, ...words(hint)])] };
}

function matchesFacet(key, value, query) {
  if (key === "platform") {
    const canonical = platformNames(value);
    return canonical.length ? canonical.some(name => query.platform.includes(name)) : query.text.includes(value);
  }
  return query.text.includes(value) || query.hint.includes(value);
}

export function preferenceMatch(rule, contexts, query) {
  if (contexts.length && !contexts.some(value => value === "all" || query.contexts.includes(value))) return 0;
  const facets = Object.entries(rule.facets);
  if (facets.some(([key, values]) => !values.some(value => matchesFacet(key, value, query)))) return 0;
  const hits = query.terms.filter(term => rule.terms.includes(term)).length;
  const anchor = rule.anchors.some(word => query.text.includes(word));
  if (rule.explicitScope || rule.standing) return 4 + facets.length + Math.min(2, hits);
  if (anchor || hits >= 2 || hits === 1 && query.terms.length === 1) return 1 + Math.min(2, hits);
  return 0;
}

export function preferencePrompt(memory, section) {
  return `<corptie_applicable_preferences section="${section}">Apply in context. More specific preferences and current user instructions take precedence.\n- [${memory.owner_type ?? "global"}] ${memory.content}\n</corptie_applicable_preferences>`;
}

export function selectPreferences(rows, query, isEligible) {
  const priority = { agent: 0, global: 1, project: 2, workerSession: 3 };
  const ranked = [];
  const diagnostics = { ruleVersion: 1, candidatesRead: rows.length, inapplicable: 0, duplicate: 0, overBudget: 0, selectedBytes: 0 };
  for (const memory of rows) {
    if (!(memory.owner_type in priority) || memory.kind !== "preference" || !isEligible(memory)) continue;
    const rule = JSON.parse(memory.rule_json);
    const contexts = parse(memory.applies_to_json, []);
    const score = preferenceMatch(rule, contexts, query);
    if (!score) { diagnostics.inapplicable++; continue; }
    ranked.push({ memory, score, reason: Object.keys(rule.facets).length ? "scope" : rule.standing ? "standing" : "lexical" });
  }
  ranked.sort((a,b) => priority[b.memory.owner_type] - priority[a.memory.owner_type] || b.score - a.score
    || String(a.memory.created_at).localeCompare(String(b.memory.created_at)) || a.memory.id.localeCompare(b.memory.id));
  const selected = [], seen = new Set();
  diagnostics.reasons = {};
  for (const {memory, reason} of ranked) {
    const key = memory.content.trim().replace(/\s+/g, " ");
    if (seen.has(key)) { diagnostics.duplicate++; continue; }
    const bytes = Buffer.byteLength(preferencePrompt(memory, "preference-" + "0".repeat(64))) + (selected.length ? 2 : 0);
    if (selected.length >= preferenceLimits.count || diagnostics.selectedBytes + bytes > preferenceLimits.bytes) {
      diagnostics.overBudget++; continue;
    }
    seen.add(key);
    diagnostics.selectedBytes += bytes;
    diagnostics.reasons[memory.id] = reason;
    selected.push(memory);
  }
  // Present the most specific exceptions last, consistently with existing instructions.
  selected.sort((a,b) => priority[a.owner_type] - priority[b.owner_type]);
  return { selected, diagnostics };
}

// 统一检索 hub（12）：记忆检索 + 工具/技能发现 + 去抖缓存 + none 三岔路。
//
// - retrieveMemory：按 owner 作用域（workerSession > project > agent）收集记忆，
//   优先 embedding 语义召回（embedder 注入），回退关键词匹配；confidence 加权排序。
// - search：发现工具/技能，先查去抖缓存（命中/否定结果都缓存），未命中则 discover 并缓存。
// - discover 命中否定的 none 三岔路（proposeSkill 起草技能 / justDoIt 自干 / 用户门禁）由调用方裁决。
// - proposeSkill：创建技能 = 持久副作用，走 guard 分级（至少 moderate），默认落 draft 待用户裁决。

import { randomUUID } from "node:crypto";
import { assertWorkerMemoryScope } from "./memorySourceSession.mjs";
import { isTrustedMemory } from "./memoryRecallService.mjs";
import { normalizeMemoryLexicalText } from "./memoryLexicalNormalization.mjs";

function safeArray(value) {
  try { const result = typeof value === "string" ? JSON.parse(value) : value; return Array.isArray(result) ? result : []; }
  catch { return []; }
}

function defaultHashIntent(text) {
  let hash = 0;
  const value = String(text ?? "");
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return String(hash);
}

function tokenize(text) {
  return normalizeMemoryLexicalText(text)
    .split(/[^\w\u4e00-\u9fff]+/)
    .filter(Boolean);
}

function matchScore(content, terms) {
  if (!terms.length) return 0;
  const lower = normalizeMemoryLexicalText(content);
  const hit = terms.filter((t) => lower.includes(t)).length;
  return hit / terms.length;
}

function matchesMemoryKeyword(intent, value) {
  const keyword = normalizeMemoryLexicalText(value);
  if (keyword.length < 2 || !/[\p{L}\p{N}]/u.test(keyword)) return false;
  // Identifiers may sit next to Chinese words. "Go" inside "Google" is not a hit.
  for (let i = intent.indexOf(keyword); i >= 0; i = intent.indexOf(keyword, i + 1)) {
    if (/^\w/.test(keyword) && /\w/.test(intent.charAt(i - 1))) continue;
    if (/\w$/.test(keyword) && /\w/.test(intent.charAt(i + keyword.length))) continue;
    return true;
  }
  return false;
}

function chineseMatchScore(content, intent) {
  const normalize = (value) => normalizeMemoryLexicalText(value)
    .replace(/验证|校验|检验|检查/g, "测试")
    .replace(/事先|提前|之前/g, "预先")
    .replace(/怎样|怎么/g, "如何");
  const grams = (value) => {
    const result = new Set();
    for (const run of normalize(value).match(/[\u4e00-\u9fff]+/g) ?? []) {
      for (let i = 0; i + 2 <= run.length; i += 1) result.add(run.slice(i, i + 2));
    }
    return result;
  };
  const query = grams(intent);
  if (query.size === 0) return 0;
  const target = grams(content);
  const hits = [...query].filter((gram) => target.has(gram)).length;
  if (!hits) return 0;
  // A long Turn almost always shares a generic bigram with a short Memory.
  // Discount that accidental overlap, while allowing a long Turn that actually
  // contains most of the Memory's wording to remain retrievable.
  const coverage = hits / Math.min(query.size, Math.max(target.size, 1));
  const lengthBalance = Math.min(1, Math.sqrt(4 * Math.max(target.size, 1) / query.size));
  return coverage * lengthBalance;
}

// 字符 n-gram 词袋向量（零依赖离线回退，非真语义，但保证 embedding 路径可用、可离线排序）。
export function localBagOfWordsEmbedder(text, dim = 128) {
  const grams = new Set();
  const raw = String(text ?? "").toLowerCase();
  for (let n = 2; n <= 3; n += 1) {
    for (let i = 0; i + n <= raw.length; i += 1) {
      grams.add(raw.slice(i, i + n));
    }
  }
  const vec = new Array(dim).fill(0);
  for (const g of grams) {
    let h = 0;
    for (let i = 0; i < g.length; i += 1) h = (h * 31 + g.charCodeAt(i)) | 0;
    vec[Math.abs(h) % dim] += 1;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

// OpenAI 兼容 embedding 注入（12.7 语义召回）；无 API key 时返回 null，调用方回退本地词袋。
export function createOpenAiEmbedder(choiceParser = {}) {
  const apiKey = choiceParser.openaiApiKey || process.env.OPENAI_API_KEY || process.env.CORPTIE_OPENAI_API_KEY;
  if (!apiKey) return null;
  const model = choiceParser.embeddingModel || "text-embedding-3-small";
  const raw = typeof choiceParser.openaiBaseURL === "string" && choiceParser.openaiBaseURL.trim()
    ? choiceParser.openaiBaseURL.trim()
    : "https://api.openai.com/v1";
  const base = raw.replace(/\/+$/, "");
  const endpoint = /\/embeddings$/i.test(base) ? base : `${base}/embeddings`;

  return async (text) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ model, input: String(text ?? "") })
    });
    if (!response.ok) throw new Error(`embedding failed: HTTP ${response.status}`);
    const data = await response.json();
    const vec = data?.data?.[0]?.embedding;
    if (!Array.isArray(vec)) return null;
    return vec;
  };
}

export class HubService {
  // embedder：embed(text) → number[]（可注入 OpenAI 或本地 ONNX）；缺失时回退 localBagOfWordsEmbedder。
  constructor({ store, hashIntent = defaultHashIntent, embedder = null }) {
    this.store = store;
    this.hashIntent = hashIntent;
    this.embedder = embedder;
    this.fallbackEmbedder = localBagOfWordsEmbedder;
  }

  // 记忆检索（12）：作用域聚合 → embedding 召回（回退关键词）→ confidence 加权排序。
  async retrieveMemory(intent, scope = {}, options = {}) {
    const { projectId, workerSessionId, agentId } = scope;
    assertWorkerMemoryScope(this.store, scope);
    const memories = [];
    if (workerSessionId) memories.push(...this.store.listMemoriesByOwner("workerSession", workerSessionId));
    if (projectId) memories.push(...this.store.listMemoriesByOwner("project", projectId));
    memories.push(...this.store.listMemoriesByOwner("global", "user:local"));
    if (agentId) memories.push(...this.store.listMemoriesByOwner("agent", agentId));

    const active = memories.filter((m) => m.promotion_status === "active"
      && !m.revoked_at && isTrustedMemory(m));
    const normalizedIntent = String(intent ?? "").trim();
    const scored = await this.rankMemory(normalizedIntent, active, {
      allowEmbedding: options.allowEmbedding !== false
    });
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    const selected = scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.memory);
    if (options.touch !== false) {
      for (const memory of selected) this.store.touchMemory(memory.id);
      return selected.map((memory) => this.store.getMemory(memory.id) ?? memory);
    }
    return selected;
  }

  async rankMemory(intent, memories, options = {}) {
    const scopePriority = { workerSession: 4, project: 3, global: 2, agent: 1 };
    const scored = await this.scoreMemories(intent, memories, options);
    return scored.sort((left, right) => right.score - left.score
      || (scopePriority[right.memory.owner_type] ?? 0) - (scopePriority[left.memory.owner_type] ?? 0)
      || Number(right.memory.confidence ?? 0) - Number(left.memory.confidence ?? 0)
      || String(right.memory.updated_at ?? "").localeCompare(String(left.memory.updated_at ?? "")));
  }

  // 语义 + 关键词混合打分：有 embedder 则用余弦相似度，否则回退关键词；confidence 加权。
  async scoreMemories(intent, memories, options = {}) {
    // Agent 没有活跃记忆时无需计算 intent embedding。远程 embedder 的一次
    // 网络往返可能比整个本地上下文组装更慢，而空集合的结果恒为 []。
    if (memories.length === 0) return [];

    const terms = tokenize(intent);
    const lexicalIntent = normalizeMemoryLexicalText(intent);
    const profileTopics = new Set(options.profile?.topics ?? []);
    let intentVec = null;
    if (terms.length && options.allowEmbedding !== false && this.embedder) {
      try {
        intentVec = await this.embedder(intent);
      } catch {
        intentVec = null;
      }
    }
    if (!intentVec) {
      intentVec = null;
    }

    const embeddings = new Map();
    if (intentVec) {
      const missing = [];
      for (const memory of memories) {
        const cached = await this.readEmbedding(memory);
        if (cached) embeddings.set(memory.id, cached);
        else missing.push(memory);
      }
      // 每条记忆的 embedding 彼此独立。并发发起可把 N 次串行网络往返
      // 收敛为一次并发等待；持久化仍按原顺序执行，保持数据库行为确定。
      const generated = [];
      for (let offset = 0; offset < missing.length; offset += 4) {
        generated.push(...await Promise.all(missing.slice(offset, offset + 4).map(async memory => {
          try { return await this.embedder(memory.content); } catch { return null; }
        })));
      }
      for (let index = 0; index < missing.length; index += 1) {
        const vector = generated[index];
        if (!vector) continue;
        if (!await this.commitEmbedding(missing[index], vector)) continue;
        embeddings.set(missing[index].id, vector);
      }
    }

    const results = [];
    for (const m of memories) {
      let semantic = 0;
      if (intentVec) {
        const memVec = embeddings.get(m.id) ?? null;
        semantic = memVec ? cosineSimilarity(intentVec, memVec) : 0;
      }
      const lexical = Math.max(matchScore(m.content, terms), chineseMatchScore(m.content, intent));
      // 语义优先；无语义时纯关键词；两者取高者再乘置信度。
      const topics = [m.primary_topic, ...safeArray(m.secondary_topics_json)];
      const sameTopic = topics.some((topic) => profileTopics.has(topic));
      const topicFactor = profileTopics.size && topics.some(Boolean) ? (sameTopic ? 1.1 : 0.4) : 1;
      // A saved keyword can be an alias absent from the prose. Multiplying a
      // zero text score would lose it even on an exact match.
      const keywordHit = safeArray(m.keywords_json).some(word => matchesMemoryKeyword(lexicalIntent, word));
      const raw = Math.max(semantic, lexical, keywordHit ? 0.4 : 0);
      results.push({ memory: m, score: raw * topicFactor * (keywordHit ? 1.1 : 1) * Number(m.confidence ?? 0.5) });
    }
    return results;
  }


  readEmbedding(memory) { return this.store.getMemoryEmbedding(memory.id); }
  commitEmbedding(memory, vector) { this.store.setMemoryEmbedding(memory.id, vector); return true; }

  // 工具/技能发现 + 去抖缓存
  search(intent, scope = {}, _options = {}) {
    const { projectId, workerSessionId, sessionId, agentId } = scope;
    // Version the cache namespace so historical Role-scoped Registry entries
    // cannot survive the move to dedicated Session-authorized Skill discovery.
    const intentHash = `memory-discovery-v2:${this.hashIntent(intent)}`;
    const cached = this.store.getHubIntentCache(intentHash, { agentId });
    if (cached) {
      return { ...JSON.parse(cached.result_json || "{}"), cached: true };
    }
    const result = this.discover(intent, scope);
    this.store.cacheHubIntent({ sessionId, workerSessionId, projectId, agentId, intentHash, result });
    return { ...result, cached: false };
  }

  // 发现（12.5）：从 Agent 进化记忆里的 procedure/skill 类 + 已发布 skills 表提取候选。
  discover(intent, scope = {}) {
    const candidates = [];
    if (scope.agentId) {
      for (const m of this.store.listMemoriesByOwner("agent", scope.agentId)) {
        if (!m.revoked_at && m.promotion_status === "active" && (m.kind === "procedure" || m.kind === "skill")) {
          candidates.push({ toolName: m.id, description: m.content, kind: m.kind });
        }
      }
      // Installed Registry Skills are intentionally excluded. Discover and
      // load them through the dedicated Session-authorized dynamic Skill tools.
    }
    for (const s of this.store.listDiscoverableSkills()) {
      candidates.push({
        toolName: s.name,
        description: s.scenario || s.name,
        kind: "skill",
        riskLevel: s.risk_level
      });
    }
    if (candidates.length === 0) {
      return { found: false, candidates: [], decision: "none" };
    }
    return { found: true, candidates, decision: "found" };
  }

  // none 三岔路（12.6）：起草新技能草稿。创建技能是持久副作用，默认落 draft 待用户裁决
  // （guard 分级见 01；此处 status='draft' 即「未经批准不落 discoverable」）。
  proposeSkill(draft, { agentId = null, sourceSessionId = null } = {}) {
    if (!draft || !draft.name || !draft.scenario) {
      return { accepted: false, reason: "INVALID_DRAFT" };
    }
    const id = `skill:${randomUUID()}`;
    const skill = this.store.createSkill({
      id,
      name: draft.name,
      scenario: draft.scenario,
      trigger: draft.trigger ?? "",
      steps: draft.steps ?? [],
      riskLevel: draft.riskLevel ?? "moderate",
      sourceAgentId: agentId,
      status: "draft"
    });
    return { accepted: true, skill };
  }

  // 注册活跃工具（命中后缓存在 Session 活跃工具集，用后不重查）
  registerActiveTool(sessionId, toolName, toolDef = {}) {
    return this.store.registerActiveTool(sessionId, toolName, toolDef);
  }

  listActiveTools(sessionId) {
    return this.store.listActiveTools(sessionId);
  }
}

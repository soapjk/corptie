import { assertWorkerMemoryScope } from "./memorySourceSession.mjs";
import { preferenceQuery, selectPreferences } from "./preferenceSelection.mjs";
import { parseMemoryClassification } from "./memoryTaxonomy.mjs";
const TRUSTED_SOURCE_TYPES = new Set(["user", "system", "consolidated", "pre_compaction"]);
const DEFAULT_STARTUP_LIMIT = 8;
const DEFAULT_TURN_LIMIT = 5;
const AUDIT_CANDIDATE_PREVIEW_LIMIT = 20;
const PERSONAL_FACT_LIMIT = 3;
const PERSONAL_FACT_BYTES = 3 * 1024;

function matchesPersonalFact(memory, profile) {
  if (memory.kind !== "fact" || !["global", "agent"].includes(memory.owner_type)) return false;
  const { primaryTopic, secondaryTopics, appliesTo } = parseMemoryClassification(memory);
  if (!Array.isArray(appliesTo) || !Array.isArray(secondaryTopics)) return false;
  const contextMatch = appliesTo.some(context => context !== "all" && profile.contexts.includes(context));
  if (appliesTo.length && !contextMatch && !appliesTo.includes("all")) return false;
  // A manually saved fact can specify applicability without a topic.
  if (!primaryTopic && !secondaryTopics.length) return contextMatch;
  return primaryTopic === profile.personalTopic || secondaryTopics.includes(profile.personalTopic);
}

// Exact matches keep their slots. Only fill otherwise empty slots with a few
// active facts for a personal request, never with rules or a whole profile.
function selectRecall(ranked, limit, { personalChat, profile }) {
  const selected = ranked.filter(entry => entry.score >= 0.18).slice(0, limit).map(entry => entry.memory);
  const topicFactIds = [];
  if (personalChat && profile?.personalTopic && selected.length < limit) {
    const seen = new Set(selected.map(memory => memory.content.trim()));
    let remaining = PERSONAL_FACT_BYTES;
    for (const { memory } of ranked) {
      if (selected.length >= limit || topicFactIds.length >= PERSONAL_FACT_LIMIT) break;
      if (!matchesPersonalFact(memory, profile)) continue;
      const text = memory.content.trim(), bytes = Buffer.byteLength(memory.content);
      if (!text || seen.has(text) || bytes > remaining) continue;
      remaining -= bytes;
      seen.add(text);
      topicFactIds.push(memory.id);
      selected.push(memory);
    }
  }
  return { selected, topicFactIds };
}

export class MemoryRecallService {
  constructor({ store, hubService, clock = () => new Date().toISOString() } = {}) {
    if (!store) throw new TypeError("MemoryRecallService requires a store.");
    if (!hubService) throw new TypeError("MemoryRecallService requires a hubService.");
    this.store = store;
    this.hubService = hubService;
    this.clock = clock;
  }

  async startup(scope = {}, options = {}) {
    const limit = boundedLimit(options.limit, DEFAULT_STARTUP_LIMIT, 12);
    const intent = String(options.intent ?? "").trim();
    const snapshot = await this.visibleSnapshot(scope, options.preferencesHandled === true);
    const visible = snapshot.memories.filter((memory) => !options.excludeIds?.has(memory.id));
    const candidates = visible.filter(memory => isRecallableMemory(memory)
      && !(options.preferencesHandled && memory.kind === "preference"));
    const ranked = intent && !isGreeting(intent) ? await this.hubService.rankMemory(intent, candidates,
      { allowEmbedding: options.deepRecall === true, profile: options.profile }) : [];
    const { selected, topicFactIds } = selectRecall(ranked, limit, options);
    return this.recordDecision({
      sessionId: scope.sessionId,
      phase: "startup",
      mode: "bounded_trusted",
      reason: selected.length ? "relevant_startup_memory" : "no_relevant_startup_memory",
      candidates,
      selected,
      scope,
      diagnostics: { pendingReviewCount: pendingReviewCount(visible), profile: options.profile ?? null, topicFactIds },
      touch: false
    });
  }

  async turn(message, scope = {}, options = {}) {
    const intent = String(message ?? "").trim();
    const trigger = options.explicit === true
      ? { triggered: true, reason: "explicit_memory_search", score: 1, termCount: intent.length ? 1 : 0 }
      : lightweightTrigger(intent);
    if (!trigger.triggered) {
      return this.recordDecision({
        sessionId: scope.sessionId,
        phase: "turn",
        mode: "skipped",
        reason: trigger.reason,
        candidates: [],
        selected: [],
        scope,
        diagnostics: trigger,
        touch: false
      });
    }

    const deepRequested = options.deepRecall === true;
    const allowEmbedding = deepRequested && typeof this.hubService.embedder === "function";
    const snapshot = await this.visibleSnapshot(scope, options.preferencesHandled === true);
    const visible = snapshot.memories.filter((memory) => !options.excludeIds?.has(memory.id));
    const candidates = visible.filter(memory => isRecallableMemory(memory)
      && !(options.preferencesHandled && memory.kind === "preference"));
    const ranked = await this.hubService.rankMemory(intent, candidates,
      { allowEmbedding, profile: options.profile });
    const { selected, topicFactIds } = selectRecall(ranked, boundedLimit(options.limit, DEFAULT_TURN_LIMIT, 12), options);
    const degraded = deepRequested && !allowEmbedding;
    return this.recordDecision({
      sessionId: scope.sessionId,
      phase: "turn",
      mode: allowEmbedding ? "deep" : "lightweight",
      reason: degraded ? "deep_recall_unavailable_fell_back_to_lexical"
        : selected.length ? trigger.reason : "triggered_but_no_relevant_memory",
      candidates,
      selected,
      scope,
      diagnostics: { ...trigger, deepRequested, degraded, pendingReviewCount: pendingReviewCount(visible),
        profile: options.profile ?? null, topicFactIds },
      touch: false
    });
  }

  async explicitSearch(intent, scope = {}, options = {}) {
    return this.turn(intent, scope, {
      limit: options.limit ?? 20,
      deepRecall: options.deepRecall === true,
      profile: null,
      explicit: true
    });
  }

  applicablePreferences(scope = {}, profile = {}, intent = "") {
    const { selected, diagnostics } = this.selectPreferences(scope, profile, intent);
    if (!selected.length) return null;
    return this.preferenceDecision(scope, selected, diagnostics);
  }

  selectPreferences(scope, profile, intent) {
    const query = preferenceQuery(intent, profile);
    const candidates = this.store.readPreferenceCandidates(scope, query);
    return selectPreferences(candidates, query, isRecallableMemory);
  }

  preferenceDecision(scope, selected, diagnostics) {
    return this.recordDecision({
      sessionId: scope.sessionId, phase: "applicable_preference", mode: "scoped",
      reason: "applicable_preference", candidates: selected, selected, diagnostics, scope, touch: false
    });
  }

  globalPreferences(scope = {}, profile = {}) {
    return this.applicablePreferences(scope, profile);
  }

  markInjection(recall, status) {
    if (!recall?.id) return false;
    const updated = this.store.updateMemoryRecallAuditInjection(recall.id, status);
    if (updated && status === "provider_accepted") {
      for (const id of recall.selectedIds ?? []) this.store.touchMemory(id);
    }
    return updated;
  }

  hasStartupRecall(sessionId) {
    return this.store.hasMemoryStartupRecall(sessionId);
  }

  visibleSnapshot(scope) { return { memories: this.#visible(scope) }; }

  #visible(scope) {
    const now = Date.parse(this.clock());
    const memories = [];
    // Order is intentional and is retained as a stable tie-breaker by rankMemory.
    if (scope.workerSessionId) {
      assertWorkerMemoryScope(this.store, scope);
      memories.push(...this.store.listMemoriesByOwner("workerSession", scope.workerSessionId));
    }
    if (scope.projectId) memories.push(...this.store.listMemoriesByOwner("project", scope.projectId));
    memories.push(...this.store.listMemoriesByOwner("global", "user:local"));
    if (scope.agentId) memories.push(...this.store.listMemoriesByOwner("agent", scope.agentId));
    return memories.filter((memory) => !memory.revoked_at)
      .filter((memory) => !memory.expires_at || Date.parse(memory.expires_at) > now);
  }

  recordDecision({ sessionId, phase, mode, reason, candidates, selected, scope, diagnostics = {}, touch }) {
    void touch;
    const selectedEntries = selected.map((memory) => memoryRecallEntry(memory, true));
    const candidateEntries = candidates.slice(0, AUDIT_CANDIDATE_PREVIEW_LIMIT)
      .map((memory) => memoryRecallEntry(memory, true));
    const record = this.store.createMemoryRecallAudit({
      sessionId: sessionId ?? null,
      phase,
      mode,
      reason,
      scope,
      candidateIds: candidates.map((memory) => memory.id),
      selectedIds: selected.map((memory) => memory.id),
      revisions: {
        selected: selected.map(memory => memory.snapshot_revision),
        candidate: candidates.slice(0, AUDIT_CANDIDATE_PREVIEW_LIMIT).map(memory => memory.snapshot_revision)
      },
      diagnostics: { ...diagnostics, selectedEntries, candidateEntries }
    });
    return { ...record, memories: selected };
  }
}

export function presentMemoryRecallAudit(store, audit) {
  const snapshots = Array.isArray(audit.diagnostics?.selectedEntries)
    ? new Map(audit.diagnostics.selectedEntries.map((entry) => [entry.id, entry]))
    : new Map();
  return {
    ...audit,
    injectionStatus: audit.diagnostics?.injection?.status ?? "not_recorded",
    pendingReviewCount: Number(audit.diagnostics?.pendingReviewCount ?? 0),
    candidateEntries: Array.isArray(audit.diagnostics?.candidateEntries)
      ? audit.diagnostics.candidateEntries
      : audit.candidateIds.slice(0, AUDIT_CANDIDATE_PREVIEW_LIMIT).map((id) => {
        const current = store.getMemory(id);
        return current ? memoryRecallEntry(current, false)
          : { id, kind: null, content: null, ownerType: null, ownerId: null, snapshotAtRecall: false };
      }),
    selectedEntries: audit.selectedIds.map((id) => {
      const snapshot = snapshots.get(id);
      if (snapshot) return snapshot;
      const current = store.getMemory(id);
      return current ? memoryRecallEntry(current, false)
        : { id, kind: null, content: null, ownerType: null, ownerId: null, snapshotAtRecall: false };
    })
  };
}

export function presentSessionMemoryHits(store, sessionId) {
  return store.listSessionMemoryHits(sessionId).map(hit => ({ ...presentSessionMemoryHit(store, hit),
    lastHitAt: hit.lastHitAt, hitReason: hit.reason ?? null }));
}

export function presentSessionMemoryHit(store, hit) {
    const snapshot = Array.isArray(hit.diagnostics?.selectedEntries)
      ? hit.diagnostics.selectedEntries.find((entry) => entry.id === hit.memoryId)
      : null;
    if (snapshot) return snapshot;
    const current = store.getMemory(hit.memoryId);
    return current ? memoryRecallEntry(current, false)
      : { id: hit.memoryId, kind: null, content: null,
        ownerType: null, ownerId: null, snapshotAtRecall: false };
}

export function presentSessionMemoryHitsPage(store, sessionId, options) {
  const page = store.listSessionMemoryHitsPage(sessionId, options);
  return { ...page, items: page.items.map(hit => {
    const entry = presentSessionMemoryHit(store, hit), current = store.getMemory(hit.memoryId);
    const unavailable = !current || Boolean(current.revoked_at);
    return { ...entry, content: unavailable ? null : entry.content, unavailable,
      lastHitAt: hit.lastHitAt, hitReason: hit.reason ?? null };
  }) };
}

function isRecallableMemory(memory) {
  return memory.promotion_status === "active" && isTrustedMemory(memory);
}

function pendingReviewCount(memories) {
  return memories.filter((memory) => memory.source_type === "extracted"
    && memory.promotion_status === "candidate").length;
}

function memoryRecallEntry(memory, snapshotAtRecall) {
  return {
    id: memory.id,
    kind: memory.kind,
    content: memory.content,
    ownerType: memory.owner_type,
    ownerId: memory.owner_id,
    primaryTopic: memory.primary_topic ?? null,
    snapshotAtRecall
  };
}

export function isTrustedMemory(memory) {
  const trust = String(memory?.trust_level ?? "").trim();
  if (trust) return trust === "trusted";
  return TRUSTED_SOURCE_TYPES.has(String(memory?.source_type ?? ""));
}

function isGreeting(text) {
  return /^(?:hi|hello|hey|你好|您好|嗨|哈喽)[\s.!！。?？]*$/iu.test(text);
}

export function lightweightTrigger(message) {
  const text = String(message ?? "").trim();
  if (!text) return { triggered: false, reason: "empty_message", score: 0 };
  if (isGreeting(text)) return { triggered: false, reason: "greeting", score: 0 };
  const terms = text.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  const recallCue = /\b(remember|recall|again|previous|preference|convention|before)\b|记得|回忆|之前|上次|偏好|惯例|约定/u.test(text);
  const taskCue = /\b(how|why|fix|implement|build|test|debug|continue|resume)\b|如何|为什么|修复|实现|测试|调试|继续|恢复/u.test(text);
  const routine = true;
  const score = Math.min(1, (recallCue ? 0.65 : 0) + (taskCue ? 0.25 : 0) + (routine ? 0.15 : 0));
  return {
    triggered: routine || recallCue,
    reason: recallCue ? "explicit_recall_cue" : taskCue ? "task_context_cue" : routine ? "routine_context" : "no_recall_cue",
    score,
    termCount: terms.length
  };
}

function boundedLimit(value, fallback, ceiling) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(ceiling, Math.floor(parsed))) : fallback;
}

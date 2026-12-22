import { isWorkerMemorySource } from "./memorySourceSession.mjs";
// A model decides which conversational statements deserve durable memory.
import { validatedPreferenceScope } from "./preferenceSelection.mjs";
import { normalizeMemoryLexicalText } from "./memoryLexicalNormalization.mjs";
import { validateMemoryClassification } from "./memoryTaxonomy.mjs";
import { admittedClaim, readIndependentChoice, retentionBasis, supportsLegacyPreference } from "./memoryRetention.mjs";
// The application validates provenance, scope and lifecycle before writing.
const MEMORY_KINDS = new Set([
  "skill", "procedure", "dev_experience", "fact", "lesson", "preference", "feedback", "episodic"
]);
const GLOBAL_OWNER_ID = "user:local";
const MAX_WINDOW_EVENTS = 500;
const MAX_CONVERSATION_ITEMS = 60;
const MAX_CONVERSATION_CHARS = 20_000;
const MESSAGE_SEGMENT_CHARS = 4_000;
const MESSAGE_SEGMENT_OVERLAP = 400;
const NEARBY_MESSAGES = 3;
const NEARBY_EVENT_RANGE = 500;
const SUPPRESSED_STATUSES = new Set(["archived", "rejected", "rolled_back", "superseded"]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function parse(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

export function ownerForKind(_kind, scope, requestedScope = "workerSession") {
  switch (requestedScope) {
    case "global": return { ownerType: "global", ownerId: GLOBAL_OWNER_ID };
    case "project": return scope.projectId ? { ownerType: "project", ownerId: scope.projectId } : null;
    case "workerSession": return scope.workerSessionId ? { ownerType: "workerSession", ownerId: scope.workerSessionId } : null;
    default: return null;
  }
}

export class MemoryExtractor {
  constructor({ store, readWindow = input => store.readMemoryMessageWindow(input),
    readCandidates = input => store.readExtractionCandidates(input), classifyMany = null, clock = () => new Date().toISOString() }) {
    if (!store) throw new TypeError("MemoryExtractor requires a store.");
    this.store = store;
    this.readWindow = readWindow;
    this.readCandidates = readCandidates;
    this.classifyMany = classifyMany;
    this.clock = clock;
  }

  async classifyLegacyPage() {
    if (typeof this.classifyLegacyMany !== "function") return false;
    const rows = await this.readLegacyClassificationPage();
    if (!rows.length) return false;
    const proposals = await this.classifyLegacyMany(rows);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const validated = proposals.map((proposal) => {
      const row = byId.get(proposal.id);
      if (!row) throw failure("MEMORY_MODEL_INVALID_OUTPUT", "Unknown legacy Memory id.");
      const confidence = Number(proposal.confidence);
      if (!proposal.primaryTopic) throw failure("MEMORY_MODEL_INVALID_OUTPUT", "Legacy Memory topic is required.");
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        throw failure("MEMORY_MODEL_INVALID_OUTPUT", "Invalid legacy topic confidence.");
      }
      const extracted = row.source_type === "extracted";
      const metadata = parse(row.structured_json).extraction;
      const classification = validateMemoryClassification({ ...proposal, kind: row.kind,
        ownerType: row.owner_type,
        userEvidence: row.source_type === "user" || (extracted && metadata?.role === "user") },
      { extracted: true });
      if (classification.deliveryMode === "applicable_preference"
        && (confidence < 0.95 || (extracted && !supportsLegacyPreference(metadata, proposal.preferenceEvidence)))) {
        classification.deliveryMode = "on_demand";
      }
      return { row, classification };
    });
    await this.commitLegacyClassifications(validated);
    return true;
  }

  readLegacyClassificationPage() { return this.store.listUnclassifiedMemories(20); }

  commitLegacyClassifications(validated) {
    return this.store.runInTransaction(() => {
      for (const { row, classification } of validated) {
        const current = this.store.getMemory(row.id);
        if (!current || current.primary_topic != null || current.revoked_at
          || current.version !== row.version || current.content !== row.content
          || current.owner_type !== row.owner_type || current.owner_id !== row.owner_id) continue;
        const updated = this.store.updateMemory(row.id, { ...classification,
          version: Number(row.version ?? 1) + 1 });
        this.store.createMemoryAudit({ memoryId: row.id, action: "classify_legacy",
          actorType: "system", reason: "Model classified existing Memory without changing content.",
          before: row, after: updated });
      }
    });
  }

  extractionProgress(sessionId, backfill = false) {
    return backfill ? this.store.getMemoryBackfillProgress(sessionId) : this.store.getMemoryExtractionProgress(sessionId);
  }

  async extractFromSession(sessionId, claimedScope = {}, options = {}) {
    const result = await this.extractPageFromSession(sessionId, claimedScope, options);
    return result.memories;
  }

  async extractPageFromSession(sessionId, claimedScope = {}, {
    afterSequence, throughSequence, history = false, reprocess = false
  } = {}) {
    afterSequence ??= history || reprocess ? 0 : await this.extractionProgress(sessionId);
    return this.#extract(sessionId, claimedScope, {
      afterSequence, throughSequence, maxEvents: MAX_WINDOW_EVENTS, history, reprocess
    });
  }

  async backfillSession(sessionId, claimedScope = {}, { afterSequence = null, maxEvents = MAX_WINDOW_EVENTS } = {}) {
    afterSequence ??= await this.extractionProgress(sessionId, true);
    return this.#extract(sessionId, claimedScope, { afterSequence, maxEvents, reprocess: true, backfill: true });
  }

  async #extract(sessionId, claimedScope, {
    afterSequence, throughSequence, maxEvents, history, reprocess, backfill
  }) {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0
      || (throughSequence != null && (!Number.isSafeInteger(throughSequence) || throughSequence < afterSequence))
      || !Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 1000) {
      throw failure("INVALID_INPUT", "Invalid Memory extraction page.");
    }
    const scope = await this.resolveExecutionScope(sessionId, claimedScope);
    const page = await this.readWindow({ sessionId, afterSequence, throughSequence, limit: maxEvents });
    const conversational = [];
    const seenItems = new Set();
    let totalChars = 0;
    let endSequence = page.scannedThrough;
    let hasMore = page.hasMore;
    for (const event of page.events) {
      const item = conversationItem(event);
      if (!item) continue;
      const itemKey = conversationKey(item);
      if (seenItems.has(itemKey)) continue;
      if (conversational.length && (conversational.length >= MAX_CONVERSATION_ITEMS
        || totalChars + item.text.length > MAX_CONVERSATION_CHARS)) {
        endSequence = event.sequence - 1;
        hasMore = true;
        break;
      }
      conversational.push(item);
      seenItems.add(itemKey);
      totalChars += item.text.length;
    }

    if (!conversational.length && endSequence === afterSequence) {
      return { memories: [], scannedEvents: 0, nextSequence: endSequence, hasMore };
    }
    const existing = conversational.length ? await this.#existing(sessionId, scope, conversational) : [];
    const byId = new Map(existing.map((memory) => [memory.id, memory]));
    const validated = [];
    if (conversational.length) {
      if (typeof this.classifyMany !== "function") {
        throw failure("MEMORY_MODEL_UNAVAILABLE", "A background Memory model is required for extraction.");
      }
      let context;
      for (const segments of conversationBatches(conversational)) {
        const primary = segments.filter(item => !item.contextOnly);
        let batch = primary;
        let raw = await this.classifyMany(batch, { scope, existing });
        if (!Array.isArray(raw)) throw failure("MEMORY_MODEL_INVALID_OUTPUT", "Memory model output must be an array.");
        if (raw.some(item => item.action === "needs_context")) {
          if (!context) {
            const first = conversational[0].sequence;
            const [before, after] = await Promise.all([
              this.#neighbors(sessionId, Math.max(0, first - NEARBY_EVENT_RANGE - 1), first - 1, NEARBY_EVENT_RANGE),
              hasMore ? this.#neighbors(sessionId, endSequence,
                Math.min(throughSequence ?? Infinity, endSequence + NEARBY_EVENT_RANGE), NEARBY_EVENT_RANGE) : []
            ]);
            const markContext = items => items.filter(item => !seenItems.has(conversationKey(item)))
              .map(item => ({ ...item, start: 0, contextOnly: true }));
            context = { before: markContext(before).slice(-NEARBY_MESSAGES),
              after: markContext(after).slice(0, NEARBY_MESSAGES) };
          }
          batch = [...context.before, ...segments, ...context.after];
          raw = await this.classifyMany(batch, { scope, existing });
          if (!Array.isArray(raw)) throw invalidProposal("Invalid Memory decision set.");
        }
        for (const item of raw) {
          const decision = validateDecision(item, batch, scope, byId);
          if (decision) validated.push(decision);
        }
      }
    }
    validated.sort((a, b) => a.event.sequence - b.event.sequence);

    const memories = await this.commitExtraction({ sessionId, scope, afterSequence, endSequence,
      history, reprocess, backfill, validated, existing });
    return { memories, scannedEvents: endSequence - afterSequence,
      nextSequence: endSequence, hasMore };
  }

  commitExtraction({ sessionId, scope, afterSequence, endSequence, history, reprocess, backfill, validated, existing }) {
    const currentScope = this.resolveExecutionScope(sessionId, scope);
    if (["projectId", "workerSessionId", "agentId", "providerId"].some(key => currentScope[key] !== scope[key])) {
      throw failure("MEMORY_SCOPE_MISMATCH", "Session scope changed while the model was running.");
    }
    return this.store.runInTransaction(() => {
      if (!history && !reprocess && !backfill && this.store.getMemoryExtractionProgress(sessionId) > afterSequence) return [];
      const proofs = this.store.readMemoryEvidence(sessionId, [...new Set(validated.flatMap(decision =>
        decision.sources.map(source => source.sequence)))]);
      const changed = [];
      const known = new Map();
      for (const memory of existing) {
        const key = memoryKey(memory.owner_type, memory.owner_id, memory.content);
        if (!known.has(key) || isSuppressed(memory)) known.set(key, memory.id);
      }
      const decisions = new Set();
      for (const proposal of validated) {
        const { action, owner, target } = proposal;
        if ([...proposal.evidenceRanges, ...proposal.scopeEvidence].some(range => {
          const source = proofs.get(range.eventSequence);
          return !source || source.text.slice(range.start, range.end) !== range.quote;
        })) continue;
        const content = admittedClaim(proposal, proofs);
        if (content == null || content.length > 600) continue;
        const candidate = { ...proposal, content };
        const key = memoryKey(owner.ownerType, owner.ownerId, content);
        const decisionKey = JSON.stringify([action, target?.id, key, candidate.event.sequence,
          candidate.sources.map((source) => source.sequence)]);
        if (decisions.has(decisionKey)) continue;
        decisions.add(decisionKey);
        const knownId = known.get(key);
        const cached = knownId ? this.store.getMemory(knownId) : null;
        const matching = (cached && memoryKey(cached.owner_type, cached.owner_id, cached.content) === key
          ? cached : null) ?? (content && this.store.findMemoryByContent(owner.ownerType, owner.ownerId, content));
        const current = target ? this.store.getMemory(target.id) : matching;
        if (current && (isSuppressed(current) || current.owner_type !== owner.ownerType
            || current.owner_id !== owner.ownerId
            || current.owner_type === "workerSession" && current.worker_session_id !== owner.ownerId)) continue;
        if (candidate.retention?.basis === "repeated_choice") {
          const previous = current && readIndependentChoice(current, { ...scope, sessionId },
            id => this.store.getSession(id), (id, seqs) => this.store.readMemoryEvidence(id, seqs));
          if (!previous || previous !== target?.independentChoice) continue;
        }
        if (action === "link" || (action === "create" && current)) {
          if (current?.kind === candidate.kind && (!target || (current.version === target.version && current.content === target.content))) {
            if (current.promotion_status === "candidate" && current.source_type === "extracted" && candidate.userEvidence) {
              const applied = this.store.updateMemory(current.id, { promotionStatus: "active", trustLevel: "trusted",
                autoApplied: true, appliedAt: this.clock(), version: current.version + 1,
                structuredJson: { ...parse(current.structured_json), extractionRevision: {
                  ...extractionEvidence(candidate, sessionId), version: current.version + 1 } } });
              this.store.createMemoryAudit({ memoryId: current.id, action: "extract_auto_apply", actorType: "system",
                actorId: sessionId, before: current, after: applied, reason: candidate.rationale });
              changed.push(applied);
            }
            this.#linkSources(sessionId, candidate, current.id);
          }
          continue;
        }
        if (action === "correct" || action === "revoke") {
          if (!canRevise(current, candidate, sessionId)) continue;
          if (action === "correct" && matching) {
            if (matching.id === current.id) this.#linkSources(sessionId, candidate, current.id);
            continue;
          }
          const updated = this.#revise(sessionId, candidate, current);
          if (action === "correct") known.set(key, updated.id);
          changed.push(updated);
          continue;
        }
        const memory = this.#create(sessionId, candidate, scope);
        known.set(key, memory.id);
        changed.push(memory);
      }
      if (endSequence > afterSequence) {
        if (history) this.store.advanceMemoryExtractionHistory(sessionId, endSequence);
        else if (backfill) this.store.setMemoryBackfillProgress(sessionId, endSequence);
        else if (!reprocess) this.store.setMemoryExtractionProgress(sessionId, endSequence);
      }
      return changed;
    });
  }

  async #neighbors(sessionId, afterSequence, throughSequence, limit) {
    if (throughSequence != null && throughSequence <= afterSequence) return [];
    const page = await this.readWindow({ sessionId, afterSequence, throughSequence, limit });
    return page.events.map(event => conversationItem(event, MESSAGE_SEGMENT_CHARS)).filter(Boolean);
  }

  #linkSources(sessionId, candidate, memoryId) {
    for (const event of candidate.sources) {
      if (event.itemId) this.store.linkMemorySource({
        sessionId, itemId: event.itemId, memoryId, eventSequence: event.sequence
      });
    }
  }

  #create(sessionId, candidate, scope) {
    const { owner, event, confidence } = candidate;
    const sourceEventSequence = this.store.getMemoryBySourceEvent({
      ...owner, sourceSessionId: sessionId, sourceEventSequence: event.sequence
    }) ? null : event.sequence;
    const memory = this.store.createMemory({
      ...owner, workerSessionId: owner.ownerType === "workerSession" ? scope.workerSessionId : null,
      kind: candidate.kind, content: candidate.content, ...candidate.classification,
      sourceType: "extracted", sourceSessionId: sessionId, sourceEventSequence,
      sourceEventSeqs: candidate.sources.map((source) => source.sequence),
      structuredJson: { extraction: extractionEvidence(candidate, sessionId) },
      baseConfidence: confidence, confidence,
      promotionStatus: "active", trustLevel: "trusted", autoApplied: true, appliedAt: this.clock()
    });
    this.#linkSources(sessionId, candidate, memory.id);
    this.store.createMemoryAudit({
      memoryId: memory.id, action: "extract_auto_apply",
      actorType: "system", actorId: sessionId, after: memory, reason: candidate.rationale
    });
    return memory;
  }

  #revise(sessionId, candidate, current) {
    const stored = parse(current.structured_json);
    const version = Number(current.version ?? 1) + 1;
    const changes = candidate.action === "correct" ? {
      content: candidate.content, ...candidate.classification
    } : { revokedAt: this.clock() };
    const updated = this.store.updateMemory(current.id, {
      ...changes, version,
      structuredJson: { ...stored, extractionRevision: { ...extractionEvidence(candidate, sessionId), version } }
    });
    this.#linkSources(sessionId, candidate, current.id);
    this.store.createMemoryAudit({
      memoryId: current.id, action: candidate.action === "correct" ? "extract_correct" : "extract_revoke",
      actorType: "system", actorId: sessionId, before: current, after: updated, reason: candidate.rationale
    });
    return updated;
  }

  #existing(sessionId, scope, messages) {
    const terms = new Set();
    for (const message of messages) {
      const text = normalizeMemoryLexicalText(message.text);
      const words = [...text.matchAll(/[a-z0-9_]{2,}|(?=([\p{Script=Han}]{2}))/gu)].map(match => match[1] ?? match[0]);
      for (const word of [...words.slice(0, 12), ...words.slice(-12)]) {
        if (terms.size < 48) terms.add(word);
      }
    }
    return this.readCandidates({ sessionId, projectId: scope.projectId, workerSessionId: scope.workerSessionId,
      itemIds: messages.map(message => message.itemId), terms: [...terms] });
  }

  resolveExecutionScope(sessionId, claimedScope = {}) {
    const session = this.store.getSession(sessionId);
    if (!session || session.deletedAt) throw failure("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    if (!["worker", "projectChat", "assistantChat"].includes(session.sessionKind)) {
      throw failure("MEMORY_SESSION_KIND_UNSUPPORTED", "Unsupported Session kind for Memory extraction.");
    }
    const task = session.workerSessionId ? this.store.getWorkerSession(session.workerSessionId) : null;
    if ((session.sessionKind === "worker" || session.workerSessionId) && !isWorkerMemorySource(task, session)) {
      throw failure("INVALID_TASK_SESSION", "The source projection does not belong to this Worker Session.");
    }
    if (session.projectId && !this.store.getProject(session.projectId)) {
      throw failure("PROJECT_NOT_FOUND", "Session references a missing Project.");
    }
    const derived = { projectId: session.projectId ?? null,
      workerSessionId: session.sessionKind === "worker" ? session.workerSessionId : null,
      agentId: session.agentId ?? task?.role_id ?? null,
      providerId: session.provider ?? null };
    for (const key of ["projectId", "workerSessionId", "agentId"]) {
      const claimed = typeof claimedScope[key] === "string" ? claimedScope[key].trim() : "";
      if (claimed && claimed !== derived[key]) throw failure("MEMORY_SCOPE_MISMATCH", `${key} does not match Session binding.`);
    }
    return derived;
  }
}

function conversationItem(event, maxLength) {
  const source = event.memorySource;
  if (!source) return null;
  return { eventId: event.eventId, itemId: source.itemId, sequence: event.sequence, createdAt: event.createdAt,
    role: source.role, text: maxLength ? source.text.slice(0, maxLength) : source.text };
}

function conversationKey(item) {
  return item.itemId ? `${item.role}:${item.itemId}` : item.sequence;
}

function* conversationBatches(messages) {
  const segments = [];
  for (const item of messages) {
    for (let start = 0; start < item.text.length;) {
      let end = Math.min(start + MESSAGE_SEGMENT_CHARS, item.text.length);
      if (end < item.text.length && isLowSurrogate(item.text.charCodeAt(end))) end -= 1;
      segments.push({ ...item, start, text: item.text.slice(start, end) });
      if (end === item.text.length) break;
      start = end - MESSAGE_SEGMENT_OVERLAP;
      if (isLowSurrogate(item.text.charCodeAt(start))) start -= 1;
    }
  }
  for (let offset = 0; offset < segments.length;) {
    let end = offset;
    let chars = 0;
    while (end < segments.length && chars + segments[end].text.length <= MAX_CONVERSATION_CHARS) {
      chars += segments[end].text.length;
      end += 1;
    }
    const previous = segments.slice(Math.max(0, offset - NEARBY_MESSAGES), offset);
    const following = segments.slice(end, end + NEARBY_MESSAGES);
    yield [
      ...previous.map((item) => ({ start: 0, ...item, contextOnly: true })),
      ...segments.slice(offset, end),
      ...following.map((item) => ({ start: 0, ...item, contextOnly: true }))
    ];
    offset = end;
  }
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function invalidProposal(message) {
  return failure("MEMORY_MODEL_INVALID_OUTPUT", message);
}

function validateDecision(item, batch, scope, byId) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidProposal("Invalid Memory decision.");
  const action = item.action ?? "create";
  if (action === "skip" || action === "needs_context" || item.conflict === true) return null;
  if (!["create", "link", "correct", "revoke"].includes(action)) {
    throw invalidProposal("Invalid Memory action.");
  }
  const basis = action === "revoke" ? null : retentionBasis(item.retention);
  if (action !== "revoke" && !basis) return null;
  const target = action === "create" ? null : byId.get(item.memoryId);
  if (action !== "create" && !target) throw invalidProposal("Unknown Memory target.");
  const eventSequence = Number(item.eventSequence);
  const evidenceRanges = resolveEvidence(item.evidenceRanges, item.evidence, eventSequence, batch);
  const scopeRanges = item.scopeEvidence == null ? [] : resolveEvidence(
    item.scopeEvidence, null, eventSequence, batch);
  const anchor = evidenceRanges.find(({ segment }) => segment.sequence === eventSequence && !segment.contextOnly);
  if (!anchor) throw invalidProposal("Memory decision requires evidence from a primary message.");
  if (action !== "revoke" && evidenceRanges[item.retention.evidenceIndex]?.segment.role !== "user") return null;
  const event = anchor.segment;
  if (basis === "standing_rule" && target && target.kind !== "procedure") return null;
  const kind = basis === "standing_rule" ? "procedure" : item.kind ?? target?.kind;
  const requestedScope = item.scope ?? target?.owner_type;
  const owner = ownerForKind(kind, scope, requestedScope);
  const content = typeof item.content === "string" ? item.content.trim() : "";
  const rationale = typeof item.rationale === "string" ? item.rationale.trim() : "";
  const scopeRationale = typeof item.scopeRationale === "string" ? item.scopeRationale.trim() : "";
  const confidence = Number(item.confidence);
  if (!owner || (target && (owner.ownerType !== target.owner_type || owner.ownerId !== target.owner_id
    || kind !== target.kind)) || !rationale
    || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
    || typeof item.conflict !== "boolean") {
    throw invalidProposal("Memory decision lacks valid scope, target or confidence.");
  }
  const userEvidence = event.role === "user" && (owner.ownerType !== "global" || !scopeRanges.length
    || scopeRanges.some(({ segment }) => segment.role === "user"));
  if (!userEvidence && (kind === "preference" || action === "correct" || action === "revoke" ||
    !evidenceRanges.some(({ segment }) => segment.role === "user"))) return null;
  let classification;
  if (action === "create" || action === "correct") {
    if (!MEMORY_KINDS.has(kind) || !content || content.length > 600 || !scopeRationale
      || (item.action != null && !scopeRanges.length)) {
      throw invalidProposal("Invalid Memory content, kind or scope rationale.");
    }
    try {
      if (!item.primaryTopic) throw new Error("Missing Memory topic.");
      const onDemand = basis === "standing_rule" || basis === "stable_knowledge";
      const delivery = onDemand ? { deliveryMode: "on_demand", appliesTo: [] } : {};
      classification = validateMemoryClassification({ ...item, ...delivery,
        ownerType: owner.ownerType, kind, userEvidence }, { extracted: true });
    } catch {
      throw invalidProposal("Memory proposal has invalid classification.");
    }
  }
  const sources = new Map([[event.sequence, event]]);
  for (const { segment } of [...evidenceRanges, ...scopeRanges]) sources.set(segment.sequence, segment);
  return { action, target, event, owner, content, evidence: anchor.range.quote, rationale, scopeRationale,
    evidenceRanges: evidenceRanges.map(({ range }) => range),
    scopeEvidence: scopeRanges.map(({ range }) => range), sources: [...sources.values()],
    kind, confidence, conflict: item.conflict, userEvidence, classification,
    preferenceScope: kind === "preference" ? validatedPreferenceScope(item.preferenceScope, anchor.range.quote) : null,
    retention: basis ? { basis, evidenceIndex: item.retention.evidenceIndex } : null };
}

function resolveEvidence(ranges, legacyQuote, eventSequence, batch) {
  if (ranges == null && typeof legacyQuote === "string" && legacyQuote.trim()) {
    const quote = legacyQuote.trim();
    const segment = batch.find((item) => !item.contextOnly && item.sequence === eventSequence
      && item.text.includes(quote));
    if (segment) {
      const start = segment.start + segment.text.indexOf(quote);
      return [{ segment, range: { eventSequence, start, end: start + quote.length, quote } }];
    }
  }
  if (!Array.isArray(ranges) || !ranges.length || ranges.length > 12) {
    throw invalidProposal("Memory decision requires bounded evidence ranges.");
  }
  return ranges.map((range) => {
    const { eventSequence, start, end, quote } = range ?? {};
    if (Number.isSafeInteger(eventSequence) && Number.isSafeInteger(start)
      && Number.isSafeInteger(end) && typeof quote === "string" && quote.trim() && end - start === quote.length) {
      const matches = (item) => item.sequence === eventSequence && start >= item.start
        && end <= item.start + item.text.length && quote === item.text.slice(start - item.start, end - item.start);
      const segment = batch.find((item) => !item.contextOnly && matches(item)) ?? batch.find(matches);
      if (segment) return { segment, range: { eventSequence, start, end, quote } };
    }
    throw invalidProposal("Memory evidence range does not match the visible message.");
  });
}

function isSuppressed(memory) {
  return Boolean(memory.revoked_at) || SUPPRESSED_STATUSES.has(memory.promotion_status);
}

function canRevise(current, candidate, sessionId) {
  const { event } = candidate;
  if (!current || current.version !== candidate.target.version || !candidate.userEvidence || candidate.conflict) return false;
  const metadata = parse(current.structured_json);
  const evidence = metadata.extractionRevision ?? metadata.extraction;
  if (Number(current.version ?? 1) !== (metadata.extractionRevision?.version ?? 1) || !evidence) {
    return Date.parse(event.createdAt) > Date.parse(current.updated_at);
  }
  const sourceSessionId = evidence?.sessionId ?? current.source_session_id;
  const sourceSequence = evidence?.eventSequence ?? current.source_event_sequence;
  if (sourceSessionId === sessionId) {
    return Number.isSafeInteger(sourceSequence) && event.sequence > sourceSequence;
  }
  const sourceTime = Date.parse(evidence?.eventCreatedAt ?? "");
  const eventTime = Date.parse(event.createdAt ?? "");
  return Number.isFinite(sourceTime) && eventTime > sourceTime;
}

function extractionEvidence(candidate, sessionId) {
  const { event } = candidate;
  return { ...(candidate.preferenceScope && { preferenceScope: candidate.preferenceScope }), evidence: candidate.evidence, evidenceRanges: candidate.evidenceRanges,
    scopeEvidence: candidate.scopeEvidence, rationale: candidate.rationale,
    sessionId, eventId: event.eventId, eventSequence: event.sequence, eventCreatedAt: event.createdAt,
    role: event.role, scopeRationale: candidate.scopeRationale,
    modelConfidence: candidate.confidence, conflict: candidate.conflict };
}

function memoryKey(ownerType, ownerId, content) {
  return `${ownerType}:${ownerId}:${String(content).trim().toLocaleLowerCase()}`;
}

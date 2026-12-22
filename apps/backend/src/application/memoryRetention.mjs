const bases = new Set(["personal_preference", "standing_rule", "stable_knowledge", "explicit_memory", "repeated_choice"]);

// The model judges meaning across languages. Also catch direct local instructions
// and behavior specifications mislabeled as a personal habit or a fact.
const localRequests = [
  /这(?:一?次|个需求|个功能|个改动|条需求)|这(?:种|个)时候|\b(?:for (?:this|the current) (?:task|change|release|screen)|this time|just for now)\b/iu,
  /为什么.{0,100}[呢吗？?]|(?:干脆|不就).{0,60}(?:好[吗么]|行了[吗么])|就行了|不管是.{1,40}还是.{1,40}都(?:是)?这样/u,
  /(?:这个|这种|这张|此处|请[把将]).{0,40}(?:改(?:成|为|一下)|换成|隐藏|展示|显示|去掉|不要)/u,
  /\b(?:(?:could|can) (?:you|we) (?:change|fix|hide|show|remove)|(?:change|fix|hide|show|remove) this)\b/iu
];
const behaviorSpecification = /(?:没有|无).{0,20}时(?:都|就|应|请)?(?:隐藏|显示|禁用|移除)|(?:应该?|必须|默认).{0,15}(?:展示|显示|隐藏|启用|禁用|支持)|\b(?:should|must|needs? to|by default).{0,24}\b(?:show|hide|display|enable|disable|support)\b/iu;
const standingPractice = /(?:我|我们)(?:一直|通常|习惯|一贯|平时|偏好)|(?:团队|项目|公司)(?:统一|约定|的?规范|的?惯例|所有)|所有(?:任务|项目|模块)|\b(?:i (?:usually|always|prefer)|our (?:policy|convention|standard)|(?:every|all) (?:tasks?|projects?|modules?))\b/iu;
const containsLocalRequest = text => localRequests.some(pattern => pattern.test(text))
  || (behaviorSpecification.test(text) && !standingPractice.test(text));
const rememberRequest = /记住|记下来|记为.{0,12}记忆|存[为成入].{0,8}记忆|\b(?:remember|memorize|save (?:this|that) (?:as|to) memory)\b/iu;
const declineMemory = /(?:不需要|不用|不要|别)(?:把.{0,32})?(?:记住|记下来|存[为成入].{0,8}记忆)|\b(?:do not|don['’]t) (?:remember|memorize|save)\b/iu;
const withdrawMemory = /(?:撤销|删除|忘掉|忘记|取消).{0,32}(?:记忆|偏好|习惯|规则)|\b(?:forget|withdraw|revoke|remove).{0,40}\b(?:preference|memory|rule)\b/iu;
const clauseBoundary = /[。！？.!?；;\n，,]/u;

function localClause(range, source) {
  const before = source.text.slice(Math.max(0, range.start - 160), range.start).split(clauseBoundary).at(-1);
  const after = clauseBoundary.test(range.quote.at(-1)) ? ""
    : source.text.slice(range.end, range.end + 160).split(clauseBoundary)[0];
  return containsLocalRequest(before + range.quote + after);
}

export function retentionBasis(retention) {
  return bases.has(retention?.basis) && Number.isSafeInteger(retention.evidenceIndex) && retention.evidenceIndex >= 0
    ? retention.basis : null;
}

export function supportsLegacyPreference(evidence, quote) {
  if (evidence?.role !== "user" || typeof evidence.evidence !== "string" || typeof quote !== "string" || !quote.trim()) return false;
  const start = evidence.evidence.indexOf(quote);
  return start >= 0 && !localClause({ start, end: start + quote.length, quote }, { text: evidence.evidence });
}

// Called on the DB Worker with the current, visible source messages, before every
// write path (including duplicate create, source-only link and candidate promotion).
export function admittedClaim(candidate, proofs) {
  const claim = candidate.evidenceRanges.find(range => range.eventSequence === candidate.event.sequence);
  const primary = claim && proofs.get(claim.eventSequence);
  if (!primary) return null;
  if (candidate.action === "revoke") {
    return primary.role === "user" && (!localClause(claim, primary) || withdrawMemory.test(claim.quote)) ? candidate.content : null;
  }
  const basis = retentionBasis(candidate.retention);
  if (!basis) return null;
  const witness = candidate.evidenceRanges[candidate.retention.evidenceIndex];
  const author = witness && proofs.get(witness.eventSequence);
  if (author?.role !== "user") return null;
  if (declineMemory.test(witness.quote) || declineMemory.test(claim.quote)) return null;
  if (claim.eventSequence === witness.eventSequence && (witness.start !== claim.start || witness.end !== claim.end)) return null;
  if (basis !== "explicit_memory" || !rememberRequest.test(witness.quote)) {
    if (localClause(witness, author) || localClause(claim, primary)) return null;
    const unrelated = [...candidate.evidenceRanges, ...candidate.scopeEvidence].some(range =>
      range.eventSequence !== claim.eventSequence && localClause(range, proofs.get(range.eventSequence)));
    if (unrelated) return null;
  }
  if (basis === "personal_preference" && candidate.kind !== "preference") return null;
  if (basis === "standing_rule" && (candidate.owner.ownerType !== "project" || candidate.kind !== "procedure")) return null;
  if (basis === "stable_knowledge" && candidate.kind === "preference") return null;
  if (basis === "repeated_choice" && (candidate.kind !== "preference" || candidate.action !== "link")) return null;
  if (primary.role !== "user" && (basis !== "stable_knowledge" || candidate.action !== "create")) return null;
  // With mixed messages the source clause bounds what can be stored. A paraphrase
  // of the whole turn could otherwise smuggle a local request in beside a real habit.
  return claim.quote.trim() !== primary.text.trim() ? claim.quote.trim() : candidate.content;
}

// Only offer a historical choice already grounded in a visible preference in the
// same Project and a different TaskSession. Missing evidence is an ordinary skip.
export function readIndependentChoice(memory, scope, getSession, readEvidence) {
  if (!scope.workerSessionId || memory.source_type !== "extracted" || memory.kind !== "preference" || memory.revoked_at
    || !["candidate", "active"].includes(memory.promotion_status)) return null;
  let metadata;
  try { metadata = JSON.parse(memory.structured_json); } catch { return null; }
  const evidence = metadata?.extractionRevision ?? metadata?.extraction;
  if (evidence?.role !== "user" || !evidence.sessionId || evidence.sessionId === scope.sessionId
    || memory.version !== (metadata.extractionRevision?.version ?? 1)) return null;
  if (!Array.isArray(evidence.evidenceRanges)) return null;
  const range = evidence.evidenceRanges.find(range => range?.eventSequence === evidence.eventSequence
    && Number.isSafeInteger(range.start) && range.start >= 0 && typeof range.quote === "string"
    && range.quote.trim() && range.quote.length <= 600 && range.end === range.start + range.quote.length
    && !containsLocalRequest(range.quote));
  if (!range) return null;
  const source = getSession(evidence.sessionId);
  if (source?.sessionKind !== "worker" || !source.workerSessionId || source.workerSessionId === scope.workerSessionId
    || source.projectId !== scope.projectId || source.deletedAt || source.shadowOwnerSessionId
    || source.sessionPurpose === "coordinationShadow" || source.logicalSessionId && source.logicalSessionId !== source.workerSessionId) return null;
  const message = readEvidence(evidence.sessionId, [range.eventSequence]).get(range.eventSequence);
  return message?.role === "user" && message.text.slice(range.start, range.end) === range.quote
    && !localClause(range, message) ? range.quote : null;
}

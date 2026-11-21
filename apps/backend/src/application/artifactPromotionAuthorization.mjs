import { directUserTaskCreationRejection } from "./directUserTaskCreationAuthorization.mjs";

export function authorizeArtifactPromotion({ store, sessionId, currentTurnId, eventId, sequence, path, now = Date.now() }) {
  const deny = (reason, message) => {
    console.warn("[artifact-promotion] authorization denied", { reason, eventId, sequence });
    return Object.assign(new Error(message), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED", statusCode: 403, reason });
  };
  if (!sessionId || !currentTurnId || !eventId || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw deny("missing_evidence", "Runtime-bound current Session/Turn and exact direct-user event evidence are required.");
  }
  const event = store.getSessionEventByIdentity(sessionId, eventId, sequence);
  if (directUserTaskCreationRejection(event)) throw deny("invalid_user_event", "Only a persisted direct user message can authorize promotion.");
  const delivery = store.getMessageDelivery(event.payload?.deliveryId);
  if (!delivery || delivery.sessionId !== sessionId || delivery.messageId !== event.payload?.message?.id
    || ![delivery.deliveryId, delivery.providerTurnId].filter(Boolean).includes(currentTurnId)) {
    throw deny("turn_mismatch", "Promotion evidence must belong to the authenticated current Turn.");
  }
  const age = now - Date.parse(event.createdAt);
  if (!Number.isFinite(age) || age < -5000 || age > 30 * 60_000) throw deny("expired_evidence", "Direct-user promotion evidence has expired.");
  if (!containsExplicitArtifactPromotion(event.payload?.message?.text, path)) {
    throw deny("intent_mismatch", "The direct user must explicitly authorize version control for this exact document path.");
  }
  return { sessionId, turnId: currentTurnId, eventId: event.eventId, sequence: event.sequence, path };
}

// For Markdown, match the requested operation on the named file in either
// word order. Mark the path first so its contents cannot become intent words.
function hasMarkdownTrackingIntent(line, path) {
  const at = line.indexOf(path);
  if (at < 0 || line.includes("@FILE@")) return false;
  const before = line.slice(0, at);
  const after = line.slice(at + path.length);
  if (/[\w./-]$/u.test(before) || /^[\w/-]|^\.[^\s。！？!?]/u.test(after)) return false;
  const statement = (before + "@FILE@" + after).replace(/[`"'“‘]@FILE@[`"'”’]/u, "@FILE@").trim();
  if (/[?？]|(?:是否|能否|可否|吗|示例|例如|引用|假设|不想|不希望|不必|无需|不用|别让|别再)/u.test(statement)) return false;

  const subject = /^(?:(?:我(?:们)?(?:希望|想要?|同意|允许|授权|要求)|请|麻烦|可以|直接)\s*)*(?:(?:把|将|让)\s*)?(?:仓库根目录(?:下|里)?的?\s*)?@FILE@\s*[,，]?\s*/u;
  const action = statement.replace(subject, "");
  if (action !== statement && /^(?:(?:就|也|直接|需要|应该|应当|要|可以|能(?:够)?|允许|希望|我希望|让它|它|被|由|交给)\s*)*(?:git\s*(?:追踪|跟踪|管理|收录)|(?:纳入|加入|放进|放入|放到|加到|加进|添加到|提交到)\s*(?:git(?:\s*版本(?:控制|管理))?|版本(?:管理|控制)|仓库))(?:里|中)?(?:即可|就行了?|吧|啦)?[。！.!]?$/iu.test(action)) return true;
  return /^(?:(?:我(?:们)?(?:希望|想要?|同意|允许|授权|要求)|请|麻烦|可以|直接|让|用)\s*)*git\s*(?:追踪|跟踪|管理)\s*@FILE@[。！.!]?$/iu.test(statement)
    || /^(?:i (?:want|would like) |please |you (?:may|can) )?(?:track @FILE@ (?:in|with) git|add @FILE@ to git|@FILE@ (?:can |should |to )?be tracked (?:in|by|with) git)[.!]?$/iu.test(statement);
}

export function containsExplicitArtifactPromotion(text, path) {
  if (typeof path !== "string" || path.startsWith("/") || path.includes("\\")
    || path.split("/").some(part => !part || part === "." || part === ".." || [".git", ".corptie"].includes(part.toLowerCase()))
    || /[\s`"'<>]/u.test(path)) return false;
  const message = String(text ?? "");
  // Conservative fallback for natural-language evidence: quoted examples,
  // hypothetical/negative permission and broad requests are never grants.
  if (/(?:不要|禁止|不允许|不许|不能|不可|暂不|别把|如果|除非)|\b(?:not|never|unless|if|example|quote)\b/iu.test(message)) return false;
  const prose = message.replace(/```[\s\S]*?```/gu, "").split(/\r?\n/u).filter(line => !/^\s*>/u.test(line));
  return prose.some(line => {
    if (/\.(?:md|markdown)$/iu.test(path) && line.split(/[。！；;]/u).some(sentence => hasMarkdownTrackingIntent(sentence, path))) return true;
    const paths = line.split(/[\s`"'<>，。；！？,;!?]+/u);
    if (!paths.includes(path)) return false;
    // Bind the new Git-tracking wording to the affirmative sentence and its named path.
    const grant = line.trim().match(/^(?:我)?(?:请|允许|授权|同意)(?:将|把)\s*(仓库根目录的)?\s*`?([^\s`]+?)`?\s*(?:纳入|加入)\s*(?:Git\s*)?版本(?:管理|控制)[。！.!]?$/iu);
    if (grant && grant[2] === path && (!grant[1] || !path.includes("/"))) return true;
    return /(?:请|允许|授权|同意|直接).{0,100}(?:纳入版本控制|加入版本控制|纳入仓库|写入仓库|提交到仓库)/u.test(line)
      || /\b(?:please|authorize|allow|approve)\b.{0,150}\b(?:track|version.control|promote|add.{0,60}(?:repository|repo|git))\b/iu.test(line);
  });
}

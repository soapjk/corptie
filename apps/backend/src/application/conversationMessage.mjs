import { attachmentPin, managedImagePin, invalidPin } from "./attachmentPin.mjs";
import { invalidAudio, voiceClips, voiceLabel, voiceReference } from "./voiceClip.mjs";
import { fileLabel, fileReference, invalidFile } from "./conversationFile.mjs";
import { isAbsolute } from "node:path";
import { normalizedImageGeometry } from "./messageImageGeometry.mjs";
import { isDirectUserMessageSource } from "./directUserTaskCreationAuthorization.mjs";
import { isDirectUserOperation } from "./manualChildStop.mjs";
import { dispatchBlocked } from "../utils/dispatchDecision.mjs";

export const MAX_CONVERSATION_IMAGES = 8;

export function isUserConversation(operation) {
  const source = operation?.source;
  if (operation?.kind !== "user" || !source || source.mailboxMessageId || source.automationId) return false;
  return isDirectUserOperation(operation) || isDirectUserMessageSource(source.type) || source.type === "dsh";
}

export function hasAbilityMention(message) {
  return message?.mentions?.some(m => m.targetType === "skill" || m.targetType === "mcp") === true;
}

export function assertAbilityMentionSource(operation) {
  if (!isInteractiveClientMessage(operation)) {
    throw Object.assign(new Error("Only user messages can activate installed abilities."), {
      code: "CAPABILITY_ACTIVATION_FORBIDDEN", statusCode: 403, dispatchState: "not_sent"
    });
  }
}

export function isInteractiveClientMessage(operation) {
  return isUserConversation(operation) && ["desktop", "remote-client"].includes(operation.source.type);
}

// Only a known pre-submission wait can release a claim. A retryable error
// alone says nothing about whether the Provider already received the message.
export function userMessageWaitDecision(operation, error) {
  if (!isUserConversation(operation) || operation.targetTurnId || error.providerTurnId || error.dispatchAttempted
      || error.committed || error.outcome === "unknown") return null;
  const busyBeforeClaim = !error.dispatchState && error.code === "SESSION_BUSY";
  if (!busyBeforeClaim && !["not_sent", "not_dispatched"].includes(error.dispatchState)) return null;
  if (error.decision?.kind === "waiting" || error.decision?.kind === "paused") return error.decision;
  const code = error.code === "SESSION_NOT_READY" ? error.reason : error.code;
  switch (code) {
    case "SESSION_BUSY":
    case "BINDING_RUNTIME_VERIFYING":
      return dispatchBlocked("SESSION_BUSY", "waiting", "会话正在执行或收尾，消息已排队。");
    case "BINDING_RECOVERING":
    case "SESSION_RECOVERING":
      return dispatchBlocked("SESSION_RECOVERING");
    case "WORKSPACE_TRANSITION_IN_PROGRESS":
      return dispatchBlocked("WORKSPACE_TRANSITION_IN_PROGRESS");
    default:
      return null;
  }
}

export function normalizeConversationMessage(input) {
  if (typeof input === "string") return message(input, []);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw invalidMessage("Message must be text or a structured message.");
  }
  const images = Array.isArray(input.images)
    ? input.images.map(normalizeConversationImage)
    : contentImages(input.content);
  const text = typeof input.text === "string"
    ? input.text
    : typeof input.content === "string"
      ? input.content
      : contentText(input.content);
  const mentions = Array.isArray(input.mentions)
    ? input.mentions.map(normalizeConversationMention)
    : [];
  const fileParts = input.files ?? (Array.isArray(input.content) ? input.content.filter(part => part?.type === "file") : []);
  if (!Array.isArray(fileParts) || fileParts.length + images.length > MAX_CONVERSATION_IMAGES) throw invalidMessage("Too many attachments.");
  const files = fileParts.map(fileReference);
  if (files.reduce((total, file) => total + file.byteLength, 0) > 20 * 1024 * 1024) throw invalidFile();
  const parts = Array.isArray(input.content) ? input.content.filter(part => part?.type === "audio") : [];
  if (input.audio !== undefined || parts.length) {
    if (parts.length && input.audio !== undefined) throw invalidAudio();
    const clips = voiceClips(parts.length ? parts : input.audio).map(voiceReference);
    if (clips.length + images.length + files.length > MAX_CONVERSATION_IMAGES) throw invalidAudio();
    const audio = Object.freeze(clips);
    return Object.freeze({ ...message(text.trim() || voiceLabel(audio), images, mentions, files), audio });
  }
  return message(text, images, mentions, files);
}

export function conversationMessageText(input) {
  return normalizeConversationMessage(input).text;
}

export function conversationMessageHasImages(input) {
  return normalizeConversationMessage(input).images.length > 0;
}

export function conversationMessageContent(input) {
  const normalized = normalizeConversationMessage(input);
  return [
    ...(normalized.text && (!normalized.audio || normalized.text !== voiceLabel(normalized.audio))
      ? [{ type: "text", text: normalized.text }] : []),
    ...normalized.images.map(image => ({ type: "image", ...image })),
    ...(normalized.files ?? []).map(file => ({ type: "file", ...file })),
    ...voiceClips(normalized.audio).map(clip => ({ type: "audio", ...clip }))
  ];
}

function message(text, images, mentions = [], files = []) {
  const normalizedText = String(text ?? "").trim() || fileLabel(files);
  if (images.length > MAX_CONVERSATION_IMAGES) {
    throw invalidMessage(`A message can contain at most ${MAX_CONVERSATION_IMAGES} images.`);
  }
  if (!normalizedText && images.length === 0) {
    throw invalidMessage("Message text or at least one image is required.");
  }
  if (mentions.length > 8) {
    throw invalidMessage("A message can contain at most 8 mentions.");
  }
  return Object.freeze({
    text: normalizedText,
    images: Object.freeze(images),
    ...(files.length && { files: Object.freeze(files) }),
    ...(mentions.length > 0 ? { mentions: Object.freeze(mentions) } : {})
  });
}

function normalizeConversationMention(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidMessage("Each message mention must be an object.");
  }
  const targetType = typeof value.targetType === "string" ? value.targetType.trim() : "";
  if (!new Set(["project", "session", "skill", "mcp"]).has(targetType)) {
    throw invalidMessage("Message mentions support Project, Session, Skill or MCP targets.");
  }
  const targetId = typeof value.targetId === "string" ? value.targetId.trim() : "";
  if (!targetId || targetId.length > 200) {
    throw invalidMessage("Message mention targetId must contain 1 to 200 characters.");
  }
  const displayName = typeof value.displayName === "string" ? value.displayName.trim() : "";
  return Object.freeze({ targetType, targetId, displayName: displayName.slice(0, 200) });
}

function normalizeConversationImage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidMessage("Each message image must be an object.");
  }
  const managedPath = typeof value.managedPath === "string" ? value.managedPath.trim() : "";
  if (!managedPath || isAbsolute(managedPath) || !managedPath.startsWith("chat-resources/")) {
    throw invalidMessage("Message image managedPath must be a managed relative chat resource path.");
  }
  const originalPath = typeof value.originalPath === "string" && value.originalPath.trim()
    ? value.originalPath.trim()
    : null;
  if (originalPath && !isAbsolute(originalPath)) {
    throw invalidMessage("Message image originalPath must be absolute when present.");
  }
  const embedded = managedImagePin(managedPath);
  const supplied = attachmentPin(value, { strict: true });
  if (embedded && supplied && JSON.stringify(embedded) !== JSON.stringify(supplied)) throw invalidPin();
  return Object.freeze({ managedPath, originalPath, ...(embedded ?? supplied), ...normalizedImageGeometry(value.pixelWidth, value.pixelHeight) });
}

function contentImages(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === "image").map(normalizeConversationImage);
}

function contentText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function invalidMessage(message) {
  const error = new Error(message);
  error.code = "INVALID_MESSAGE";
  error.statusCode = 400;
  return error;
}

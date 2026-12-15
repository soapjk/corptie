import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

// One canonical PCM16 WAV per clip. No arbitrary container metadata,
// client paths or caller-provided duration enter the durable queue.
const rate = 24_000;
const minSamples = rate / 4;
const maxSamples = rate * 30;
export const maximumVoiceBytes = 44 + maxSamples * 2;

export function invalidAudio() {
  return Object.assign(new Error("录音格式或时长无效，请重新录音。"),
    { code: "INVALID_AUDIO", statusCode: 400, dispatchState: "not_sent" });
}

export function unsupportedAudio() {
  return Object.assign(new Error("当前模型不支持语音输入，或发送前模型已切换。"),
    { code: "AUDIO_INPUT_UNSUPPORTED", statusCode: 409, dispatchState: "not_sent" });
}

function validTarget(value) {
  return typeof value?.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256)
    && typeof value.model === "string" && value.model.length <= 256 && value.model.trim().length > 0;
}

export function validateAudioUpload(value) {
  if (!validTarget(value) || typeof value.uploadId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(value.uploadId)
      || Object.keys(value).some(key => !["uploadId", "model", "sha256"].includes(key))) throw invalidAudio();
}

export function voiceReference(value) {
  if (!validTarget(value) || !Number.isSafeInteger(value.sampleCount)
      || value.sampleCount < minSamples || value.sampleCount > maxSamples) throw invalidAudio();
  return Object.freeze({ sha256: value.sha256, model: value.model, sampleCount: value.sampleCount });
}

// Single recordings already stored in history are one-element messages.
export function voiceClips(value) {
  if (value === undefined) return [];
  const clips = Array.isArray(value) ? value : [value];
  if (!clips.length || clips.length > 8 || clips.some(c => !c || c.model !== clips[0].model)) throw invalidAudio();
  return clips;
}

/** Only the stored user message grants access. Its label is never a resource key. */
export function messageVoiceReferences(item) {
  if (item?.type !== "userMessage" || item.deleted || item.withdrawnMessage || item.withdrawn) return null;
  try {
    const metadata = item.audio ? item : typeof item.rawMetadataJSON === "string" && item.rawMetadataJSON.includes('"audio"')
      ? JSON.parse(item.rawMetadataJSON) : null;
    if (!metadata?.audio || metadata.deleted || metadata.withdrawnMessage || metadata.withdrawn) return null;
    return voiceClips(metadata.audio).map(voiceReference);
  } catch { return null; }
}

export function voiceLabel(audio) {
  return voiceClips(audio).map(clip => "🎙 0:" + String(Math.ceil(clip.sampleCount / rate)).padStart(2, "0")).join(" ");
}

export function inspectVoiceClip(data, target) {
  if (!Buffer.isBuffer(data) || data.length < 44 || data.length > maximumVoiceBytes
      || data.toString("latin1", 0, 4) !== "RIFF" || data.readUInt32LE(4) !== data.length - 8
      || data.toString("latin1", 8, 16) !== "WAVEfmt " || data.readUInt32LE(16) !== 16
      || data.readUInt16LE(20) !== 1 || data.readUInt16LE(22) !== 1
      || data.readUInt32LE(24) !== rate || data.readUInt32LE(28) !== rate * 2
      || data.readUInt16LE(32) !== 2 || data.readUInt16LE(34) !== 16
      || data.toString("latin1", 36, 40) !== "data" || data.readUInt32LE(40) !== data.length - 44
      || createHash("sha256").update(data).digest("hex") !== target.sha256) throw invalidAudio();
  return voiceReference({ ...target, sampleCount: (data.length - 44) / 2 });
}

export async function readVoiceClip(clip) {
  const ref = voiceReference(clip);
  const file = await open(clip.absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw invalidAudio(); });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== 44 + 2 * ref.sampleCount) throw invalidAudio();
    const data = await file.readFile();
    if (inspectVoiceClip(data, ref).sampleCount !== ref.sampleCount) throw invalidAudio();
    return data;
  } finally { await file.close(); }
}

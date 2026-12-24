import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { imageUploadPolicy } from "../store/clientImageUploadDomainContract.mjs";

export function invalidFile() {
  return Object.assign(new Error("文件附件不可用，请重新添加。"),
    { code: "INVALID_FILE_ATTACHMENT", statusCode: 400, dispatchState: "not_sent" });
}

export function validAttachmentName(fileName) {
  return typeof fileName === "string" && fileName.length <= 256 && fileName.trim()
    && !/[/\\\p{Cc}\p{Zl}\p{Zp}]/u.test(fileName) && ![".", ".."].includes(fileName);
}

function validFile(value) {
  return validAttachmentName(value?.fileName)
    && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256);
}

export function fileUploads(value = []) {
  if (!Array.isArray(value) || value.length > imageUploadPolicy.maximumImages || value.some(file =>
    !validFile(file) || typeof file.uploadId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(file.uploadId)
    || Object.keys(file).some(key => !["uploadId", "fileName", "sha256"].includes(key)))) throw invalidFile();
  return value;
}

export function fileReference(value) {
  if (!validFile(value) || !Number.isSafeInteger(value.byteLength)
      || value.byteLength < 1 || value.byteLength > imageUploadPolicy.maximumBytes) throw invalidFile();
  return Object.freeze({ fileName: value.fileName, sha256: value.sha256, byteLength: value.byteLength });
}

export function fileLabel(files) {
  return files.map(file => "📎 " + file.fileName).join("\n");
}

export function fileDisplayText(text, files) {
  if (!files?.length) return text;
  const label = fileLabel(files);
  return text && text !== label ? text + "\n" + label : label;
}

// Only the Provider receives the resolved paths. Never include source paths
// or file contents in the user's text, permission evidence or command parser.
export function providerFileMessage(message) {
  if (!message?.files?.length) return message;
  const { resolvedFiles, ...rest } = message;
  if (resolvedFiles?.length !== message.files.length) throw invalidFile();
  return { ...rest, text: message.text + "\n\nAttached files on the session host (JSON metadata):\n"
    + JSON.stringify(resolvedFiles) };
}

// The name is display metadata. Only a validated digest and a short extension
// can participate in a path inside the current Session's private directory.
export function attachmentPath(directory, file) {
  const { fileName, sha256 } = fileReference(file);
  const ext = extname(fileName);
  return join(directory, sha256 + (/^\.[a-z0-9]{1,16}$/i.test(ext) ? ext.toLowerCase() : ""));
}

export async function verifyAttachment(path, file) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw invalidFile(); });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== file.byteLength) throw invalidFile();
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(info.size, 128 * 1024));
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset);
      if (!bytesRead) throw invalidFile();
      digest.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (digest.digest("hex") !== file.sha256) throw invalidFile();
  } finally { await handle.close(); }
}

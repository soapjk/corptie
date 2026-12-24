import { attachmentPin, managedImagePin, pinnedImagePath, invalidPin } from "./attachmentPin.mjs";
import { attachmentPath, fileReference, invalidFile, verifyAttachment } from "./conversationFile.mjs";
import { inspectVoiceClip, invalidAudio, readVoiceClip, voiceClips, voiceReference } from "./voiceClip.mjs";
import {AsyncLocalStorage} from "node:async_hooks";
import {messageResourceReference} from "./messageResourceLinks.mjs";
import { createHash, randomUUID } from "node:crypto";
import { messageImageGeometry, IMAGE_GEOMETRY_HEADER_LIMIT } from "./messageImageGeometry.mjs";
import { readDeliveredMessageImage } from "./messageImageDelivery.mjs";
import { readMessageResource } from "./messageResources.mjs";
import { access, link, mkdir, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";

export const CHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export class ChatResourceService {
  async readMessageResource(reference, itemId, path) {
    if (/^(artifact|corptie-image):/.test(String(path))) {
      // Only in-flight requests are shared. Authorization is rechecked on every
      // subsequent load, so a revoked Artifact cannot survive a server cache.
      const key = JSON.stringify([messageResourceReference(reference), itemId, path]);
      if (this.imageReads.has(key)) return this.imageReads.get(key);
      const pending = this.#readDeliveredImage({ store: this.store, artifacts: this.artifacts,
        reference, itemId, destination: path, readImage: image => this.readImage(reference, image) })
        .finally(() => this.imageReads.delete(key));
      this.imageReads.set(key, pending);
      return pending;
    }
    return readMessageResource({ store: this.store, environmentRoot: this.environmentRoot,
      ownedImageRoot: this.#safePath(this.#relativeDirectory(reference)), reference, itemId, path });
  }
  constructor(options = {}) {
    this.store = options.store ?? null;
    this.artifacts = options.artifacts ?? null;
    this.imageReads = new Map();
    this.lifecycleFlights=new Set();this.lifecycleContext=new AsyncLocalStorage();
    this.paused=false;this.closed=false;this.pauseFlight=null;
    this.activeImageReads = 0;
    this.imageReadQueue = [];
    this.idFactory = options.idFactory ?? randomUUID;
    this.environmentRoot = options.environmentRoot ?? null;
    this.environmentRootResolver=options.environmentRootResolver??null;
  }

  async #readDeliveredImage(input) {
    if (this.activeImageReads >= 3) await new Promise(resolve => this.imageReadQueue.push(resolve));
    else this.activeImageReads += 1;
    try { return await readDeliveredMessageImage(input); }
    finally {
      const next = this.imageReadQueue.shift();
      if (next) next();
      else this.activeImageReads -= 1;
    }
  }

  async initialize() {
    this.environmentRoot ??= this.environmentRootResolver?.() ?? null;
    if (!this.environmentRoot) throw new TypeError("ChatResourceService requires an environment root.");
    await mkdir(join(this.environmentRoot, "chat-resources"), { recursive: true, mode: 0o700 });
    this.canonicalEnvironmentRoot = await realpath(this.environmentRoot);
  }

  async useDataRoot(layout) {
    if (!layout?.environmentRoot) throw new TypeError("ChatResourceService requires a data root layout.");
    const wasPaused=this.paused;
    await this.pause();
    if(this.closed)throw resourceError("CHAT_RESOURCE_CLOSED","Chat resources are closed.",503);
    this.environmentRoot = layout.environmentRoot;
    await this.initialize();
    if(!wasPaused)await this.resume();
  }

  pause() {
    this.paused=true;
    if(this.pauseFlight)return this.pauseFlight;
    const flight=Promise.allSettled([...this.lifecycleFlights]).then(()=>{});
    this.pauseFlight=flight;
    void flight.finally(()=>{if(this.pauseFlight===flight)this.pauseFlight=null;});
    return flight;
  }
  async resume() {await this.pauseFlight;if(!this.closed)this.paused=false;}
  async close() {this.closed=true;await this.pause();}

  async importImage(reference, input = {}) {
    try {
      return await this.#importImage(reference, input);
    } catch (error) {
      // Filesystem errors contain source/destination paths. Never expose another
      // application's private container in an HTTP error response.
      if (["EACCES", "EPERM"].includes(error?.code)) {
        throw resourceError("CHAT_IMAGE_ACCESS_DENIED", "The system denied access while importing the image.", 403);
      }
      if (error?.code === "ENOENT") {
        throw resourceError("CHAT_IMAGE_SOURCE_MISSING", "The source image is no longer available.", 404);
      }
      if (error?.syscall) {
        throw resourceError("CHAT_IMAGE_IMPORT_FAILED", "The image could not be imported.", 500);
      }
      throw error;
    }
  }

  async #importImage(reference, input) {
    const importId = optionalImportId(input.importId);
    const pin = attachmentPin(input, { strict: true });
    const expectedDigest = optionalImageDigest(input.sha256) ?? pin?.contentHash;
    if (pin && pin.contentHash !== expectedDigest) throw invalidPin();
    const relativeDirectory = this.#relativeDirectory(reference);
    // A receipt and its image are published together with a directory rename.
    // Retrying after a lost HTTP response does not need the original draft file.
    const importDirectory = importId == null ? null
      : `${relativeDirectory}/import-${imageDigest(Buffer.from(importId))}`;
    if (importDirectory && expectedDigest) {
      const existing = await this.#importReceipt(importDirectory, expectedDigest, reference, pin);
      if (existing) return existing;
    }
    const sourcePath = requiredAbsolutePath(input.sourcePath, "sourcePath");
    const source = await realpath(sourcePath);
    const data = await readImportSource(source);
    const digest = importDirectory || expectedDigest ? imageDigest(data) : null;
    if (expectedDigest && digest !== expectedDigest) {
      throw resourceError("CHAT_IMAGE_DIGEST_MISMATCH", "The image changed before it could be imported.", 409);
    }
    if (importDirectory) {
      const existing = await this.#importReceipt(importDirectory, digest, reference, pin);
      if (existing) return existing;
    }
    const header = data.subarray(0, IMAGE_GEOMETRY_HEADER_LIMIT);
    const imageType = detectedImageType(header, extname(source));
    if (!imageType) throw resourceError("CHAT_IMAGE_FORMAT_UNSUPPORTED", "Supported image formats are PNG, JPEG, GIF, WebP, and HEIC.");
    const fileName = importDirectory ? `image.${imageType.extension}` : `${this.idFactory()}.${imageType.extension}`;
    const managedPath = pin ? pinnedImagePath(relativeDirectory, pin) : `${importDirectory ?? relativeDirectory}/${fileName}`;
    if (pin) await this.readImage(reference, managedPath, { forSubmission: true });
    const preservesOriginal = !pin && input.preserveOriginal !== false;
    const image = Object.freeze({
      ...pin, managedPath,
      originalPath: preservesOriginal ? source : null,
      fileName: basename(source),
      mimeType: imageType.mimeType,
      byteLength: data.length,
      ...messageImageGeometry(header)
    });
    if (pin && !importDirectory) return image;
    const directory = this.#safePath(relativeDirectory);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!importDirectory) {
      await publishResourceFile(this.#safePath(managedPath), data);
      return image;
    }
    const staging = join(directory, `.import-${randomUUID()}.pending`);
    await mkdir(staging, { mode: 0o700 });
    try {
      if (!pin) await durableWrite(join(staging, fileName), data);
      await durableWrite(join(staging, "receipt.json"), JSON.stringify({ version: pin ? 2 : 1, sha256: digest, image }));
      await syncDirectory(staging);
      try {
        await rename(staging, this.#safePath(importDirectory));
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        // Another request/process committed first. It owns both files; never
        // replace or remove its result, even when the contents conflict.
        const existing = await this.#importReceipt(importDirectory, digest, reference, pin);
        if (!existing) throw error;
        return existing;
      }
      await syncDirectory(directory);
      return image;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async #importReceipt(directory, digest, reference, pin) {
    const path = this.#safePath(directory);
    let receipt;
    try { receipt = JSON.parse(await readFile(join(path, "receipt.json"), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      if (error instanceof SyntaxError) throw resourceError("CHAT_IMAGE_IMPORT_RECEIPT_INVALID", "The stored image receipt is invalid.", 409);
      throw error;
    }
    if (pin || receipt?.version === 2) {
      if (!pin || receipt?.version !== 2 || receipt.sha256 !== digest || receipt.image?.managedPath !== pinnedImagePath(this.#relativeDirectory(reference), pin)
          || JSON.stringify(attachmentPin(receipt.image)) !== JSON.stringify(pin)) {
        throw resourceError("CHAT_IMAGE_IMPORT_CONFLICT", "This import ID identifies another image.", 409);
      }
      await this.readImage(reference, receipt.image.managedPath, { forSubmission: true });
      return Object.freeze(receipt.image);
    }
    if (receipt?.version !== 1 || !/^[a-f0-9]{64}$/.test(receipt.sha256)
        || !receipt.image || typeof receipt.image.managedPath !== "string"
        || !/^image\.(png|jpg|gif|webp|heic|heif)$/.test(basename(receipt.image.managedPath))
        || receipt.image.managedPath !== `${directory}/${basename(receipt.image.managedPath)}`) {
      throw resourceError("CHAT_IMAGE_IMPORT_RECEIPT_INVALID", "The stored image receipt is invalid.", 409);
    }
    if (receipt.sha256 !== digest) {
      throw resourceError("CHAT_IMAGE_IMPORT_CONFLICT", "This image import identifier already belongs to different content.", 409);
    }
    const imagePath = this.#safePath(receipt.image.managedPath);
    const info = await stat(imagePath).catch(error => {
      if (error.code === "ENOENT") throw resourceError("CHAT_IMAGE_MISSING", "The imported image file is missing.", 409);
      throw error;
    });
    if (!info.isFile()) {
      throw resourceError("CHAT_IMAGE_IMPORT_RECEIPT_INVALID", "The stored image does not match its receipt.", 409);
    }
    return Object.freeze(receipt.image);
  }

  async readImage(reference, managedPath, { forSubmission = false, expectedPin = null } = {}) {
    const directory = this.#assertOwned(reference, managedPath, { read: true });
    const pin = managedImagePin(managedPath);
    if (expectedPin) {
      const fixed = attachmentPin(expectedPin, { strict: true });
      if (!fixed || (pin && JSON.stringify(pin) !== JSON.stringify(fixed))) throw invalidPin();
      if (!pin) {
        // Old managed-path imports predate virtual paths. A matching file
        // digest never grants access by itself: verify the active pin too.
        const old = await this.readImage(reference, managedPath);
        if (imageDigest(old.data) !== fixed.contentHash) throw invalidPin();
        return this.readImage(reference, pinnedImagePath(this.#relativeDirectory(reference), fixed), { forSubmission });
      }
    }
    if (pin) {
      if (!this.artifacts || managedPath !== pinnedImagePath(directory, pin))
        throw resourceError("CHAT_IMAGE_FORBIDDEN", "Image unavailable.", 404);
      try {
        return await this.artifacts.readMessageImage({ ...pin, ...messageResourceReference(reference),
          projectId: reference.metadata?.session?.projectId,
          forSubmission, forProvider: true });
      } catch {
        throw resourceError("CHAT_IMAGE_FORBIDDEN", "Image unavailable.", 404);
      }
    }
    const path = this.#safePath(managedPath);
    const info = await stat(path).catch((error) => {
      if (error?.code === "ENOENT") throw resourceError("CHAT_IMAGE_MISSING", "The image file is missing.", 404);
      throw error;
    });
    if (!info.isFile()) throw resourceError("CHAT_IMAGE_MISSING", "The image file is missing.", 404);
    if (directory.startsWith("chat-resources/tasks/task_") &&
        await realpath(path) !== join(this.canonicalEnvironmentRoot, managedPath))
      throw resourceError("CHAT_IMAGE_FORBIDDEN", "Image is outside the Session directory.", 403);
    const data = await readFile(path);
    const type = detectedImageType(data.subarray(0, 32), extname(path));
    if (!type) throw resourceError("CHAT_IMAGE_FORMAT_UNSUPPORTED", "The stored image format is unsupported.", 415);
    return { data, path, mimeType: type.mimeType, byteLength: info.size, ...messageImageGeometry(data) };
  }

  // The path is only a locator. Resolve the exact fixed reference before
  // admission, and again for each subsequent original/preview or dispatch.
  async bindMessageImages(reference, message) {
    const images = [];
    for (const image of message.images) {
      const pin = attachmentPin(image, { strict: true });
      if (!pin) { images.push(image); continue; }
      const managedPath = pinnedImagePath(this.#relativeDirectory(reference), pin);
      if (image.managedPath !== managedPath) {
        const original = await this.readImage(reference, image.managedPath);
        if (imageDigest(original.data) !== pin.contentHash) throw invalidPin();
      }
      const stored = await this.readImage(reference, managedPath, { forSubmission: true });
      images.push({ ...image, managedPath, originalPath: null, ...messageImageGeometry(stored.data) });
    }
    return { ...message, images };
  }

  // Authorization and byte resolution still happen in bindMessageImages.
  imageReference(reference, pin) {
    return { ...pin, managedPath: pinnedImagePath(this.#relativeDirectory(reference), pin) };
  }

  /** Device uploads never supply a filesystem path on the Mac. */
  async importImageData(reference, data, fileName, pin = null) {
    if (!Buffer.isBuffer(data) || !data.length || data.length > CHAT_IMAGE_MAX_BYTES) {
      throw resourceError("CHAT_IMAGE_SIZE_INVALID", "Images must be between 1 byte and 20 MB.");
    }
    const type = detectedImageType(data.subarray(0, 32), extname(fileName));
    if (!type) throw resourceError("CHAT_IMAGE_FORMAT_UNSUPPORTED", "Unsupported image format.");
    const directory = this.#relativeDirectory(reference);
    if (pin) {
      const fixed = attachmentPin(pin, { strict: true });
      if (!fixed || imageDigest(data) !== fixed.contentHash) throw invalidPin();
      const managedPath = pinnedImagePath(directory, fixed);
      return { ...fixed, managedPath, originalPath: null, fileName: basename(fileName),
        mimeType: type.mimeType, byteLength: data.length, ...messageImageGeometry(data) };
    }
    const managedPath = `${directory}/${this.idFactory()}.${type.extension}`;
    await mkdir(join(this.environmentRoot, directory), { recursive: true, mode: 0o700 });
    await writeFile(this.#safePath(managedPath), data, { flag: "wx", mode: 0o600 });
    return { managedPath, originalPath: null, fileName: basename(fileName), mimeType: type.mimeType, byteLength: data.length,
      ...messageImageGeometry(data) };
  }

  async #fileDirectory(reference, create) {
    const relative = this.#relativeDirectory(reference, "files");
    const directory = this.#safePath(relative);
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    if (await realpath(directory).catch(() => null) !== join(this.canonicalEnvironmentRoot, relative)) throw invalidFile();
    return directory;
  }

  async importFile(reference, bytes, upload) {
    if (!Buffer.isBuffer(bytes)) throw invalidFile();
    const digest = imageDigest(bytes);
    if (typeof upload === "string") upload = { fileName: upload, sha256: digest };
    else if (digest !== upload.sha256) throw invalidFile();
    const file = fileReference({ ...upload, byteLength: bytes.length });
    const directory = await this.#fileDirectory(reference, true);
    const path = attachmentPath(directory, file);
    try {
      await publishResourceFile(path, bytes);
      await syncDirectory(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await verifyAttachment(path, file);
    }
    return file;
  }

  // Only dispatch receives host paths. Queues, receipts and timeline records
  // keep portable references, even if the environment root moves before send.
  async resolveFiles(reference, files) {
    const directory = await this.#fileDirectory(reference, false);
    const resolved = [];
    for (const file of files) {
      const path = attachmentPath(directory, file);
      await verifyAttachment(path, file);
      resolved.push({ fileName: file.fileName, path });
    }
    return resolved;
  }

  async importAudio(reference, bytes, upload) {
    const clip = inspectVoiceClip(bytes, upload);
    const relative = this.#relativeDirectory(reference, "audio");
    const directory = this.#safePath(relative);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const resolved = await this.resolveAudio(reference, clip);
    try {
      await publishResourceFile(resolved.absolutePath, bytes);
      await syncDirectory(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await readVoiceClip(resolved); // Same Session and digest, including lost-ACK retries.
    }
    return clip;
  }

  async resolveAudio(reference, value) {
    const clips = voiceClips(value).map(voiceReference);
    if (!clips.length) throw invalidAudio();
    const relative = this.#relativeDirectory(reference, "audio");
    const directory = this.#safePath(relative);
    if (await realpath(directory).catch(() => null) !== join(this.canonicalEnvironmentRoot, relative)) {
      throw invalidAudio();
    }
    const resolved = clips.map(clip => ({ ...clip, absolutePath: join(directory, clip.sha256 + ".wav") }));
    return Array.isArray(value) ? resolved : resolved[0];
  }

  async removeUnsentImage(reference, managedPath) {
    this.#assertOwned(reference, managedPath);
    if (managedImagePin(managedPath)) return { removed: true }; // The grant belongs to the Artifact.
    await unlink(this.#safePath(managedPath)).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    return { removed: true };
  }

  async reclaimSession(job) {
    await this.initialize();
    const id = job.logicalSessionId ?? job.sessionId;
    for (const value of [id, job.workerSessionId, job.projectId].filter(Boolean)) {
      if ([".", ".."].includes(safeSegment(value))) throw resourceError("CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID","Invalid resource scope",409);
    }
    const relative = this.#relativeDirectory({logicalSessionId:id,metadata:{session:job}});
    const directory = this.#safePath(join(relative,".."));
    const expectedParent = resolve(this.canonicalEnvironmentRoot,relative,"../..");
    const parent = await realpath(join(directory,"..")).catch(error=>{if(error.code==="ENOENT")return null;throw error;});
    if (!parent) return;
    if (parent !== expectedParent) throw resourceError("CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID","Managed resource root changed",409);
    await rm(join(parent,basename(directory)),{recursive:true,force:true});
  }

  async reclaimDeletedWorkerSession(workerSessionId) {
    if(typeof this.store?.readDeletedChildChatResourceScope!=="function")throw new TypeError("Chat resource cleanup requires the asynchronous database port.");
    const scope=await this.store.readDeletedChildChatResourceScope(workerSessionId);
    const segment = safeSegment(workerSessionId, "task");
    if (!workerSessionId || [".", ".."].includes(segment) || scope.id !== workerSessionId)
      throw resourceError("CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID", "Invalid deleted Session.", 409);
    const directory = this.#safePath(`chat-resources/tasks/${segment}`);
    // rm does not follow the final symlink. Verify the parent as well: an
    // externally replaced managed directory must not reach another data root.
    const parent = await realpath(join(directory, ".." )).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!parent) return;
    if (parent !== resolve(this.canonicalEnvironmentRoot, "chat-resources", "tasks")) {
      throw resourceError("CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID", "Managed resource root changed.", 409);
    }
    await this.store.readDeletedChildChatResourceScope(workerSessionId,scope.fingerprint);
    await rm(join(parent, basename(directory)), { recursive: true, force: true });
  }

  async copyForkMetadata(value, source, target, cache = new Map()) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const values = [];
      for (const entry of value) values.push(await this.copyForkMetadata(entry, source, target, cache));
      return values;
    }
    const copy = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = await this.copyForkMetadata(entry, source, target, cache);
    }
    if (typeof value.managedPath === "string") {
      if (!cache.has(value.managedPath)) {
        try {
          const image = await this.readImage(source, value.managedPath);
          const pin = managedImagePin(value.managedPath) ?? attachmentPin(value, { strict: true });
          const cloned = await this.importImageData(target, image.data, value.fileName ?? basename(value.managedPath), pin);
          if (pin) await this.readImage(target, cloned.managedPath);
          cache.set(value.managedPath, cloned.managedPath);
        } catch (error) {
          if (!["CHAT_IMAGE_MISSING", "CHAT_IMAGE_FORBIDDEN"].includes(error.code)) throw error;
          cache.set(value.managedPath, this.missingImagePath(target, basename(value.managedPath)));
        }
      }
      copy.managedPath = cache.get(value.managedPath);
      copy.originalPath = null;
    }
    return copy;
  }

  resolveAbsolutePath(reference, managedPath) {
    this.#assertOwned(reference, managedPath);
    return this.#safePath(managedPath);
  }

  async exists(reference, managedPath) {
    try {
      if (managedImagePin(managedPath)) await this.readImage(reference, managedPath);
      else if (managedPath.startsWith("chat-resources/tasks/task_")) {
        this.#assertOwned(reference, managedPath, { read: true });
        return await realpath(this.#safePath(managedPath)) === join(this.canonicalEnvironmentRoot, managedPath);
      }
      else await access(this.resolveAbsolutePath(reference, managedPath));
      return true;
    } catch {
      return false;
    }
  }

  missingImagePath(reference, identifier = "missing") {
    return `${this.#relativeDirectory(reference)}/${safeSegment(identifier, "missing")}.missing`;
  }

  #relativeDirectory(reference, media = "images") {
    const session = reference?.metadata?.session ?? {};
    const logicalSessionId = safeSegment(reference?.logicalSessionId ?? reference?.sessionId, "session");
    if (session.workerSessionId) {
      return `chat-resources/tasks/${safeSegment(session.workerSessionId, "task")}/${logicalSessionId}/${media}`;
    }
    if (session.projectId) {
      return `chat-resources/projects/${safeSegment(session.projectId, "project")}/${logicalSessionId}/${media}`;
    }
    return `chat-resources/sessions/${logicalSessionId}/${media}`;
  }

  #assertOwned(reference, managedPath, { read = false } = {}) {
    const normalized = String(managedPath ?? "").replaceAll("\\", "/");
    let directory = this.#relativeDirectory(reference);
    // Earlier image paths include a creation-time directory above the
    // authenticated logical Session directory. Never reuse it for writes.
    if (read && !normalized.startsWith(directory + "/") && reference?.logicalSessionId
        && reference.metadata?.session?.workerSessionId === reference.logicalSessionId) {
      const historical = /^chat-resources\/tasks\/task_[A-Za-z0-9._-]+\/([^/]+)\/images(?=\/)/u.exec(normalized);
      if (historical && historical[1] === safeSegment(reference.logicalSessionId, "session")) directory = historical[0];
    }
    const prefix = directory + "/";
    if (!normalized.startsWith(prefix) || normalized !== managedPath
        || normalized.split("/").some(part => !part || part === "." || part === "..")) {
      throw resourceError("CHAT_IMAGE_FORBIDDEN", "The image does not belong to this Session.", 403);
    }
    return directory;
  }

  #safePath(managedPath) {
    const root = resolve(this.environmentRoot);
    const candidate = resolve(root, String(managedPath ?? ""));
    if (candidate === root || !candidate.startsWith(`${root}${sep}`)) {
      throw resourceError("CHAT_IMAGE_PATH_INVALID", "The image path escapes the Corptie data root.");
    }
    return candidate;
  }
}

// Track an entire public host operation, including its nested file operations.
// Once admission is paused, already accepted operations may finish; no new
// import or cleanup can escape the migration/shutdown drain.
for(const name of ['readMessageResource','importImage','readImage','bindMessageImages','importImageData','importFile','resolveFiles','importAudio','resolveAudio','removeUnsentImage',
  'reclaimSession','reclaimDeletedWorkerSession','copyForkMetadata','exists']) {
  const execute=ChatResourceService.prototype[name];
  Object.defineProperty(ChatResourceService.prototype,name,{value:function(...args){
    if(this.lifecycleContext.getStore()===this)return execute.apply(this,args);
    if(this.closed||this.paused)return Promise.reject(resourceError(this.closed?'CHAT_RESOURCE_CLOSED':'CHAT_RESOURCE_PAUSED','Chat resources are temporarily unavailable.',503));
    const operation=Promise.resolve().then(()=>this.lifecycleContext.run(this,()=>execute.apply(this,args)));
    this.lifecycleFlights.add(operation);
    void operation.finally(()=>this.lifecycleFlights.delete(operation)).catch(()=>{});
    return operation;
  }});
}

function detectedImageType(header, extension = "") {
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { extension: "png", mimeType: "image/png" };
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { extension: "jpg", mimeType: "image/jpeg" };
  }
  if (header.length >= 6 && ["GIF87a", "GIF89a"].includes(header.subarray(0, 6).toString("ascii"))) {
    return { extension: "gif", mimeType: "image/gif" };
  }
  if (header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF"
      && header.subarray(8, 12).toString("ascii") === "WEBP") {
    return { extension: "webp", mimeType: "image/webp" };
  }
  if (header.length >= 12 && header.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = header.subarray(8, 12).toString("ascii");
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
      return { extension: ["heic", "heif"].includes(extension.slice(1).toLowerCase()) ? extension.slice(1).toLowerCase() : "heic", mimeType: "image/heic" };
    }
  }
  return null;
}

function requiredAbsolutePath(value, field) {
  const path = typeof value === "string" ? value.trim() : "";
  if (!path || !isAbsolute(path)) throw resourceError("CHAT_IMAGE_PATH_INVALID", `${field} must be an absolute path.`);
  return path;
}

function optionalImportId(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 512) {
    throw resourceError("CHAT_IMAGE_IMPORT_ID_INVALID", "An image import identifier must contain between 1 and 512 bytes.");
  }
  return value;
}

function optionalImageDigest(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) {
    throw resourceError("CHAT_IMAGE_DIGEST_INVALID", "An image digest must be a SHA-256 hexadecimal value.");
  }
  return value.toLowerCase();
}

function imageDigest(data) {
  return createHash("sha256").update(data).digest("hex");
}

async function readImportSource(path) {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw resourceError("CHAT_IMAGE_NOT_FILE", "The selected image is not a regular file.");
    if (info.size <= 0 || info.size > CHAT_IMAGE_MAX_BYTES) {
      throw resourceError("CHAT_IMAGE_SIZE_INVALID", "Images must be between 1 byte and 20 MB.");
    }
    const data = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return data.subarray(0, offset);
  } finally { await handle.close(); }
}

async function durableWrite(path, data) {
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(data); await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(path) {
  const handle = await open(path, "r");
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function publishResourceFile(path, data) {
  const temporary = `${path}.${randomUUID()}.pending`;
  try {
    await durableWrite(temporary, data);
    // link is exclusive and exposes the complete file in one operation.
    await link(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function safeSegment(value, fallback) {
  const normalized = String(value ?? "").trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  return normalized || fallback;
}

function resourceError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

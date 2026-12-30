import { hasArtifactAccess } from "./artifactAuthorization.mjs";
import { createHash } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";

function requestedReference(params) {
  const value = params?.get("referenceId");
  if (value == null) return undefined;
  if (params.getAll("referenceId").length !== 1 || !/^[A-Za-z0-9:_-]{1,512}$/.test(value)) throw deviceError("INVALID_QUERY", 400);
  return value;
}

/** User-facing, Provider-neutral catalog. Only summary DTOs leave the host.
 * Local/paired users have project read authority; Agent ownership is unchanged.
 */
export class ClientResourceAPI {
  constructor({ store, artifacts, writesAllowed = true }) { Object.assign(this, { store, artifacts, writesAllowed }); }
  context(row, identity) { return { kind: "local_user", actorId: `resource-user:${identity.deviceId}`, projectId: row.projectId ?? null, revalidateUser: identity.revalidate }; }
  projects(params) { return this.store.readClientResourceProjects([...params]); }
  list(params) { return this.store.readClientResourceList([...params], this.writesAllowed); }
  detail(identity, id, requestedVersion = null, params = null) {
    if (params && params.getAll("version").length > 1) throw deviceError("INVALID_QUERY", 400);
    const before = params?.get("beforeVersion");
    if (before != null && (params.size !== 1 || requestedVersion != null || !/^[1-9][0-9]*$/.test(before) ||
        !Number.isSafeInteger(Number(before)) || Number(before) < 2)) throw deviceError("INVALID_QUERY", 400);
    return this.store.readClientResourceDetail(id, requestedVersion, this.writesAllowed, requestedReference(params),
      before == null ? null : Number(before));
  }
  async row(id) {
    const row = await this.store.getArtifact(id);
    if (!row || !hasArtifactAccess({ kind: "local_user", projectId: row.projectId }, row)) throw deviceError("RESOURCE_NOT_FOUND", 404);
    return row;
  }
  async create(identity, input) {
    if (!this.writesAllowed) throw deviceError("RESOURCE_READ_ONLY", 403);
    let content = input.content;
    if (input.dataBase64 != null) {
      if (typeof input.dataBase64 !== "string" || input.dataBase64.length > 174764 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64)) throw deviceError("RESOURCE_INPUT_INVALID", 400);
      content = Buffer.from(input.dataBase64, "base64");
      if (content.toString("base64") !== input.dataBase64) throw deviceError("RESOURCE_INPUT_INVALID", 400);
    }
    if (typeof input.projectId !== "string" || !(await this.store.getProject(input.projectId)) || typeof input.title !== "string" || !input.title.trim()
      || input.title.length > 512 || !(typeof content === "string" || Buffer.isBuffer(content)) || Buffer.byteLength(content) > 131072
      || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")) throw deviceError("RESOURCE_INPUT_INVALID", 400);
    const mimeType = input.mimeType ?? "text/markdown";
    if (typeof mimeType !== "string" || mimeType.length > 128 || !/^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(mimeType)) throw deviceError("RESOURCE_INPUT_INVALID", 400);
    const id = `artifact:user:${createHash("sha256").update(`${identity.deviceId}:${input.requestId}`).digest("hex")}`;
    await this.artifacts.create(this.context({ projectId: input.projectId }, identity), { artifactId: id,
      title: input.title, summary: input.summary, content, mimeType, approvalStatus: "draft", visibility: "project_private" });
    return this.detail(identity, id);
  }
  async read(identity, id, params) {
    const row = await this.row(id);
    if ([...params.keys()].some(key => !["version", "hash", "referenceId", "offset", "readId"].includes(key) || params.getAll(key).length !== 1)) throw deviceError("INVALID_QUERY", 400);
    const readId = params.get("readId");
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(readId ?? "")) throw deviceError("INVALID_READ_ID", 400);
    const result = await this.artifacts.get(this.context(row, identity), id, { version: Number(params.get("version")), contentHash: params.get("hash"), referenceId: requestedReference(params),
      offset: Number(params.get("offset") ?? 0), limit: 65536, userRead: true, turnExecutionId: `resources:${identity.deviceId}:${readId}` });
    return { artifactId: result.artifactId, version: result.version, referenceId: result.referenceId, contentHash: result.contentHash, mimeType: result.mimeType,
      content: result.content, encoding: result.encoding, range: result.range, complete: result.complete };
  }
  async command(identity, id, input) {
    if (!this.writesAllowed) throw deviceError("RESOURCE_READ_ONLY", 403);
    const row = await this.row(id), context = this.context(row, identity);
    if (input.action === "keep" || input.action === "unkeep") {
      await this.artifacts.setVersionKept(context, id, input.version, input.hash, input.action === "keep", input.expectedRevision);
      return this.detail(identity, id, input.version);
    }
    if (input.expectedRevision !== row.resourceVersion) throw deviceError("RESOURCE_REVISION_CONFLICT", 409);
    if (input.action === "metadata") await this.artifacts.updateMetadata(context, id, { title: input.title, summary: input.summary });
    else if (input.action === "export_chunk") {
      if (!Number.isSafeInteger(input.version) || input.version < 1 || !Number.isSafeInteger(input.offset)
          || input.offset < 0 || Object.keys(input).some(key => !["action", "expectedRevision", "version", "offset", "hash", "referenceId", "confirmed"].includes(key)))
        throw deviceError("RESOURCE_INPUT_INVALID", 400);
      return this.artifacts.downloadForUser(context, id, { version: input.version, contentHash: input.hash, offset: input.offset,
        referenceId: input.referenceId, confirmed: input.confirmed, expectedRevision: input.expectedRevision });
    }
    else if (input.action === "publish") {
      if (typeof input.content !== "string" || Buffer.byteLength(input.content) > 131072) throw deviceError("RESOURCE_INPUT_INVALID", 400);
      if ((input.referenceId != null || input.hash != null || input.version != null)
          && (!Number.isSafeInteger(input.version) || input.version < 1)) throw deviceError("RESOURCE_VERSION_INVALID", 400);
      await this.artifacts.publishVersion(context, id, { content: input.content,
        approvalStatus: input.approved === true ? "approved" : "draft", expectedResourceVersion: input.expectedRevision,
        referenceId: input.referenceId, expectedPinnedVersion: input.version, expectedPinnedHash: input.hash });
    }
    else if (input.action === "revoke") {
      if (input.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
      await this.artifacts.revokeArtifact(context, id, "User deleted in Resources");
      return { schemaVersion: 1, deleted: true };
    } else if (input.action === "reference") {
      const target = input.logicalSessionId ?? input.sessionId;
      if (input.logicalSessionId != null && input.sessionId != null || input.taskId != null || input.workerSessionId != null || typeof target !== "string" || !target.trim()
          || !Number.isSafeInteger(input.version) || input.version < 1) throw deviceError("REFERENCE_TARGET_INVALID", 400);
      const logical = input.logicalSessionId != null || target?.startsWith?.("logical:");
      // Resolve the target and immutable version once, inside createReference.
      await this.artifacts.createReference(context, id, {
        ...(logical ? { logicalSessionId: target } : { sessionId: target }),
        version: input.version, relation: "implementation_spec", versionPolicy: "fixed", reuseExisting: true });
    } else if (input.action === "unreference") {
      if (input.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
      const ref = await this.store.getArtifactReference(input.referenceId);
      if (!ref || ref.artifactId !== id) throw deviceError("REFERENCE_NOT_FOUND", 404);
      await this.artifacts.revokeReference(context, ref.referenceId, "User removed reference in Resources");
    } else throw deviceError("RESOURCE_ACTION_UNAVAILABLE", 400);
    return this.detail(identity, id);
  }
}

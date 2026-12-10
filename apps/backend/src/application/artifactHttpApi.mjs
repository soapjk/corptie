import { logHttpFailure, logError } from "../utils/errorDiagnostics.mjs";
import { ClientResourceAPI } from "./clientResourceAPI.mjs";
import { handleSessionArtifactHttp } from './sessionArtifactHttp.mjs';
import { desktopUserIdentity } from './desktopChatCreationHttp.mjs';

export function handleArtifactHttpRequest({ request, response, url, service, requestTimeoutMs = 5_000, writesAllowed = true }) {
  const path = url.pathname;
  const isArtifactApi = path === "/resources" || path.startsWith("/resources/") || path === "/artifacts" || path.startsWith("/artifacts/")
    || /^\/projects\/[^/]+\/artifacts(?:\/(?:backup|restore))?$/.test(path)
    || /^\/(?:tasks|sessions)\/[^/]+\/artifacts(?:\/[^/]+\/publish)?$/.test(path);
  if (!isArtifactApi) return false;

  const timeout = setTimeout(() => {
    logError("artifact.http-deadline", Object.assign(new Error("Artifact request deadline exceeded."), { code: "ARTIFACT_REQUEST_TIMEOUT" }), { method: request.method, stage: "deadline" });
    sendJson(response, 503, {
      code: "ARTIFACT_REQUEST_TIMEOUT",
      error: "Artifact request did not complete within the server deadline."
    });
  }, requestTimeoutMs);
  Promise.resolve().then(async () => {
    if (await handleSessionArtifactHttp({ request, response, url, service, writesAllowed,
      actorId: 'macos-local-user', revalidate: () => desktopUserIdentity(request), readJson, sendJson })) return;
    if (path === "/resources" || path.startsWith("/resources/")) {
      const api = new ClientResourceAPI({ store: service.store, artifacts: service, writesAllowed });
      const identity = { deviceId: "local-macos" };
      if (path === "/resources" && request.method === "GET") return sendJson(response, 200, await api.list(url.searchParams));
      if (path === "/resources" && request.method === "POST") return sendJson(response, 201, await api.create(identity, await readJson(request)));
      if (path === "/resources/projects" && request.method === "GET") return sendJson(response, 200, await api.projects(url.searchParams));
      const match = path.match(/^\/resources\/([^/]+)(?:\/(read|commands))?$/);
      if (!match) throw httpError("RESOURCE_ROUTE_NOT_FOUND", "Not found", 404);
      const id = decodeURIComponent(match[1]);
      if (!match[2] && request.method === "GET") return sendJson(response, 200, await api.detail(identity, id, numberParam(url, "version")));
      if (match[2] === "read" && request.method === "GET") return sendJson(response, 200, await api.read(identity, id, url.searchParams));
      if (match[2] === "commands" && request.method === "POST") return sendJson(response, 200, await api.command(identity, id, await readJson(request)));
      throw httpError("RESOURCE_METHOD_INVALID", "Method not allowed", 405);
    }
    const projectBackup = path.match(/^\/projects\/([^/]+)\/artifacts\/backup$/);
    if (request.method === "POST" && projectBackup) {
      const projectId = decodeURIComponent(projectBackup[1]);
      const input = await readJson(request);
      return sendJson(response, 200, await service.backupProject(localContext(projectId), {
        destinationPath: input.destinationPath, confirmed: input.confirmed
      }));
    }
    const projectRestore = path.match(/^\/projects\/([^/]+)\/artifacts\/restore$/);
    if (request.method === "POST" && projectRestore) {
      const projectId = decodeURIComponent(projectRestore[1]);
      const input = await readJson(request);
      return sendJson(response, 200, await service.restoreProject(localContext(projectId), {
        sourcePath: input.sourcePath, confirmed: input.confirmed
      }));
    }
    const projectList = path.match(/^\/projects\/([^/]+)\/artifacts$/);
    if (projectList) {
      const projectId = decodeURIComponent(projectList[1]);
      const context = localContext(projectId);
      if (request.method === "GET") {
        const includeRevoked = url.searchParams.get("includeRevoked") === "true";
        const limit = boundedQueryInteger(url, "limit", 1, 200, 100);
        const offset = boundedQueryInteger(url, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
        const withTotal = url.searchParams.get("includeTotal") !== "false";
        const artifacts = await service.list(context, { includeRevoked, limit: withTotal ? limit : limit + 1, offset, currentProjectOnly: true });
        if (!withTotal) return sendJson(response, 200, { artifacts: artifacts.slice(0, limit),
          nextOffset: artifacts.length > limit ? offset + limit : null });
        const totalCount = await service.store.countArtifactsByProject(projectId, { includeRevoked });
        const nextOffset = offset + artifacts.length < totalCount ? offset + artifacts.length : null;
        return sendJson(response, 200, { artifacts, totalCount, nextOffset });
      }
      if (request.method === "POST") {
        const input = await readJson(request);
        const artifact = input.importPath
          ? await service.importLocalFile(context, { ...mapInput(input), path: input.importPath })
          : await service.create(context, mapInput(input));
        return sendJson(response, 201, artifact);
      }
    }

    const taskList = path.match(/^\/tasks\/([^/]+)\/artifacts$/);
    if (request.method === "GET" && taskList) {
      const taskId = decodeURIComponent(taskList[1]);
      const task = await service.store.getTask(taskId);
      if (!task) throw httpError("ARTIFACT_TASK_NOT_FOUND", "Task not found.", 404);
      const context = localContext(task.project_id);
      const limit = boundedQueryInteger(url, "limit", 1, 200, 100);
      const offset = boundedQueryInteger(url, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
      const withTotal = url.searchParams.get("includeTotal") !== "false";
      const artifacts = await service.listForTask(context, taskId, { limit: withTotal ? limit : limit + 1, offset });
      if (!withTotal) return sendJson(response, 200, { artifacts: artifacts.slice(0, limit),
        nextOffset: artifacts.length > limit ? offset + limit : null });
      const totalCount = await service.store.countArtifactsReferencedByTask(taskId);
      const nextOffset = offset + artifacts.length < totalCount ? offset + artifacts.length : null;
      return sendJson(response, 200, { artifacts, totalCount, nextOffset });
    }

    const taskPublish = path.match(/^\/tasks\/([^/]+)\/artifacts\/([^/]+)\/publish$/);
    if (request.method === "POST" && taskPublish) {
      const taskId = decodeURIComponent(taskPublish[1]);
      const artifactId = decodeURIComponent(taskPublish[2]);
      const task = await service.store.getTask(taskId);
      if (!task) throw httpError("ARTIFACT_TASK_NOT_FOUND", "Task not found.", 404);
      const input = await readJson(request);
      return sendJson(response, 201, await service.publishAndRepin(
        localContext(task.project_id), artifactId,
        { ...mapInput(input), taskId, referenceId: input.referenceId,
          expectedResourceVersion: input.expectedResourceVersion,
          expectedPinnedVersion: input.expectedPinnedVersion,
          expectedPinnedHash: input.expectedPinnedHash,
          idempotencyKey: input.idempotencyKey }
      ));
    }

    const artifactMatch = path.match(/^\/artifacts\/([^/]+)$/);
    if (artifactMatch) {
      const artifactId = decodeURIComponent(artifactMatch[1]);
      const artifact = await service.store.getArtifact(artifactId);
      if (!artifact) throw httpError("ARTIFACT_NOT_FOUND", "Artifact not found.", 404);
      const context = localContext(artifact.projectId);
      if (request.method === "GET") {
        return sendJson(response, 200, await service.get(context, artifactId, {
          version: numberParam(url, "version"), contentHash: url.searchParams.get("contentHash"),
          referenceId: url.searchParams.get("referenceId"),
          offset: numberParam(url, "offset"), limit: numberParam(url, "limit"),
          format: url.searchParams.get("format") ?? undefined,
          turnExecutionId: url.searchParams.get("turnExecutionId") ?? `macos-artifact-read:${Date.now()}`
        }));
      }
      if (request.method === "PATCH") {
        const input = await readJson(request);
        if (input.visibility) return sendJson(response, 200, await service.changeVisibility(context, artifactId, input.visibility, { confirmed: input.confirmed === true }));
        if (input.status === "superseded") return sendJson(response, 200, await service.supersede(context, artifactId));
        if (input.status === "revoked") return sendJson(response, 200, await service.revokeArtifact(context, artifactId, input.reason));
        throw httpError("ARTIFACT_INVALID_INPUT", "A supported visibility or status change is required.", 400);
      }
    }

    const versionsMatch = path.match(/^\/artifacts\/([^/]+)\/versions$/);
    if (request.method === "POST" && versionsMatch) {
      const artifactId = decodeURIComponent(versionsMatch[1]);
      const artifact = await requiredArtifact(service, artifactId);
      return sendJson(response, 201, await service.publishVersion(localContext(artifact.projectId), artifactId, mapInput(await readJson(request))));
    }

    const referencesMatch = path.match(/^\/artifacts\/([^/]+)\/references$/);
    if (request.method === "POST" && referencesMatch) {
      const artifactId = decodeURIComponent(referencesMatch[1]);
      const artifact = await requiredArtifact(service, artifactId);
      const input = await readJson(request);
      return sendJson(response, 201, await service.createReference(localContext(artifact.projectId), artifactId, {
        taskId: input.taskId, sessionId: input.sessionId, relation: input.relation,
        required: input.required, versionPolicy: input.versionPolicy, version: input.version
      }));
    }

    const revokeReferenceMatch = path.match(/^\/artifacts\/references\/([^/]+)\/revoke$/);
    if (request.method === "POST" && revokeReferenceMatch) {
      const referenceId = decodeURIComponent(revokeReferenceMatch[1]);
      const reference = await service.store.getArtifactReference(referenceId);
      if (!reference) throw httpError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
      const input = await readJson(request);
      return sendJson(response, 200, await service.revokeReference(localContext(reference.projectId), referenceId, input.reason));
    }

    const acknowledgeMatch = path.match(/^\/artifacts\/references\/([^/]+)\/acknowledge-update$/);
    if (request.method === "POST" && acknowledgeMatch) {
      const referenceId = decodeURIComponent(acknowledgeMatch[1]);
      const reference = await service.store.getArtifactReference(referenceId);
      if (!reference) throw httpError("ARTIFACT_REFERENCE_NOT_FOUND", "Artifact reference not found.", 404);
      const input = await readJson(request);
      if (input.confirmed !== true) throw httpError("ARTIFACT_CONFIRMATION_REQUIRED", "Acknowledging a version impact requires explicit confirmation.", 409);
      return sendJson(response, 200, await service.acknowledgePendingReference(localContext(reference.projectId), referenceId));
    }

    const integrityMatch = path.match(/^\/artifacts\/([^/]+)\/integrity$/);
    if (request.method === "GET" && integrityMatch) {
      return sendJson(response, 200, await service.verifyIntegrity(decodeURIComponent(integrityMatch[1])));
    }

    const localFileMatch = path.match(/^\/artifacts\/([^/]+)\/local-file$/);
    if (request.method === "GET" && localFileMatch) {
      const artifactId = decodeURIComponent(localFileMatch[1]);
      const artifact = await requiredArtifact(service, artifactId);
      return sendJson(response, 200, await service.localFile(
        localContext(artifact.projectId),
        artifactId,
        {
          version: numberParam(url, "version"),
          contentHash: url.searchParams.get("contentHash"),
          referenceId: url.searchParams.get("referenceId")
        }
      ));
    }

    const exportMatch = path.match(/^\/artifacts\/([^/]+)\/export$/);
    if (request.method === "POST" && exportMatch) {
      const artifactId = decodeURIComponent(exportMatch[1]);
      const artifact = await requiredArtifact(service, artifactId);
      const input = await readJson(request);
      return sendJson(response, 200, await service.exportArtifact(localContext(artifact.projectId), artifactId, {
        destinationPath: input.destinationPath, version: input.version,
        contentHash: input.contentHash, referenceId: input.referenceId, confirmed: input.confirmed,
        confirmedRepositoryWrite: input.confirmedRepositoryWrite, confirmedOverwrite: input.confirmedOverwrite
      }));
    }

    throw httpError("ARTIFACT_ROUTE_NOT_FOUND", "Artifact route not found.", 404);
  }).catch((error) => {
    logError("artifact.http", error, { method: request.method, stage: "request" });
    return sendJson(response, error.statusCode ?? error.status ?? 500, { code: error.code ?? "INTERNAL", error: error.message });
  })
    .finally(() => clearTimeout(timeout));
  return true;
}

function localContext(projectId) { return { kind: "local_user", actorId: "macos-local-user", projectId }; }
async function requiredArtifact(service, artifactId) { const artifact = await service.store.getArtifact(artifactId); if (!artifact) throw httpError("ARTIFACT_NOT_FOUND", "Artifact not found.", 404); return artifact; }
function mapInput(input) {
  return {
    artifactId: input.artifactId, title: input.title, summary: input.summary, content: input.content,
    visibility: input.visibility, boundTaskId: input.boundTaskId, boundSessionId: input.boundSessionId,
    repositoryLocator: input.repositoryLocator, confirmedRepositoryTracked: input.confirmedRepositoryTracked,
    mimeType: input.mimeType, approvalStatus: input.approvalStatus, sourceEventId: input.sourceEventId,
    expectedResourceVersion: input.expectedResourceVersion,
    expectedPinnedVersion: input.expectedPinnedVersion,
    expectedPinnedHash: input.expectedPinnedHash, idempotencyKey: input.idempotencyKey,
    referenceId: input.referenceId
  };
}
function numberParam(url, name) { const value = url.searchParams.get(name); return value == null ? undefined : Number(value); }
function boundedQueryInteger(url, name, min, max, fallback) {
  const value = url.searchParams.get(name);
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw httpError("ARTIFACT_INVALID_QUERY", `${name} must be an integer from ${min} to ${max}.`, 400);
  }
  return number;
}
function httpError(code, message, statusCode) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }
function sendJson(response, statusCode, value) {
  logHttpFailure("artifactHttpApi.response", response, statusCode, value);
  if (response.writableEnded) return;
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}
function readJson(request) { return new Promise((resolve, reject) => { const chunks = []; let length = 0; request.on("data", (chunk) => { length += chunk.length; if (length > 16 * 1024 * 1024) { reject(httpError("ARTIFACT_REQUEST_TOO_LARGE", "Artifact request exceeds 16 MiB.", 413)); request.destroy(); return; } chunks.push(chunk); }); request.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(httpError("ARTIFACT_INVALID_JSON", "Invalid JSON body.", 400)); } }); request.on("error", reject); }); }

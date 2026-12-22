import { publicArtifactResult } from "./attachmentPin.mjs";
import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';

// Shared desktop/paired-device contract. Identity and write capability come
// from the authenticated transport, never from body fields.
export async function handleSessionArtifactHttp({ request, response, url, prefix = '', service,
  actorId, revalidate, writesAllowed, readJson, sendJson }) {
  const path = url.pathname.slice(prefix.length);
  const workerRoute = path.startsWith("/worker-sessions/");
  const match = /^\/(?:worker-sessions|sessions)\/([^/]+)\/artifacts(?:\/([^/]+)\/publish)?$/.exec(path);
  if (!match) return false;
  const fail = (code, statusCode) => { throw Object.assign(new Error(code), { code, statusCode }); };
  if (!service) fail('CAPABILITY_UNAVAILABLE', 503);
  if (request.method !== (match[2] ? 'POST' : 'GET')) fail('METHOD_NOT_ALLOWED', 405);
  if (match[2] && !writesAllowed) fail('DEVELOPMENT_PREVIEW_READ_ONLY', 403);
  await revalidate();
  const id = decodeURIComponent(match[1]);
  const owner = await requireSessionOwner(service.store, id);
  if (workerRoute && (owner.sessionKind !== "worker" || owner.workerSessionId !== id)) fail("SESSION_NOT_FOUND", 404);
  const context = { kind: 'local_user', actorId, projectId: owner.projectId, revalidateUser: revalidate };
  if (!match[2]) {
    if ([...url.searchParams.keys()].some(key => !['limit','offset','includeTotal'].includes(key) || url.searchParams.getAll(key).length !== 1)) fail('ARTIFACT_INVALID_QUERY', 400);
    const integer = (key, fallback, min, max) => {
      const value = url.searchParams.has(key) ? Number(url.searchParams.get(key)) : fallback;
      if (!Number.isSafeInteger(value) || value < min || value > max) fail('ARTIFACT_INVALID_QUERY', 400);
      return value;
    };
    const limit = integer('limit', 100, 1, 200), offset = integer('offset', 0, 0, Number.MAX_SAFE_INTEGER);
    if (url.searchParams.has('includeTotal') && !['true','false'].includes(url.searchParams.get('includeTotal'))) fail('ARTIFACT_INVALID_QUERY', 400);
    const withTotal = workerRoute ? url.searchParams.get('includeTotal') !== 'false' : url.searchParams.get('includeTotal') === 'true';
    const rows = owner.historicalSessionId
      ? await service.listForOwnedSession(context, owner, { limit: limit + 1, offset }) : [];
    const result = { schemaVersion: 1, logicalSessionId: owner.logicalSessionId,
      artifacts: rows.slice(0, limit).map(row => !row.boundSessionId && !row.references ? row : ({
        ...row, ...(row.boundSessionId && row.boundSessionId === owner.historicalSessionId && { boundSessionId: owner.logicalSessionId }),
        ...(row.references && { references: row.references.map(ref => ref.sessionId === owner.historicalSessionId
          ? { ...ref, sessionId: owner.logicalSessionId } : ref) })
      })), nextOffset: rows.length > limit ? offset + limit : null };
    if (withTotal) result.totalCount = owner.historicalSessionId
      ? await service.store.countArtifactsReferencedBySession(owner.historicalSessionId,
        { projectId: owner.projectId, logicalSessionId: owner.logicalSessionId }) : 0;
    await revalidate();
    sendJson(response, 200, publicArtifactResult(result));
  } else {
    if (owner.archived || !owner.historicalSessionId) fail("ARTIFACT_SESSION_FORBIDDEN", 403);
    const input = await readJson(request, 262144);
    const allowed = ['content','mimeType','summary','approvalStatus','referenceId','expectedResourceVersion',
      'expectedPinnedVersion','expectedPinnedHash','idempotencyKey','attachments'];
    if (!input || Object.keys(input).some(key => !allowed.includes(key)) || typeof input.referenceId !== 'string' || !input.referenceId.trim())
      fail('ARTIFACT_INVALID_INPUT', 400);
    await revalidate();
    const artifactId = decodeURIComponent(match[2]);
    const result = await service.publishAndRepin(context, artifactId, {
      ...input, logicalSessionId: owner.logicalSessionId, sessionId: owner.historicalSessionId
    });
    await revalidate();
    const { artifact, reference, version } = result;
    const inScope = ref => ref && !ref.revokedAt && ref.sessionId === owner.historicalSessionId
      && ref.artifactId === artifactId && ref.projectId === owner.projectId;
    if (result.artifactId !== artifactId || artifact?.artifactId !== artifactId
        || version?.artifactId !== artifactId || artifact.projectId !== owner.projectId
        || artifact.boundSessionId !== owner.historicalSessionId || result.referenceId !== input.referenceId
        || !inScope(reference) || reference.referenceId !== input.referenceId || reference.versionPolicy !== "fixed"
        || reference.pinnedVersion !== version.version || !/^[a-f0-9]{64}$/.test(result.contentHash)
        || version.contentHash !== result.contentHash || reference.pinnedHash !== result.contentHash)
      fail("ARTIFACT_REFERENCE_PIN_CONFLICT", 409);
    const projectReference = ref => ({ ...ref, sessionId: owner.logicalSessionId, logicalSessionId: owner.logicalSessionId });
    sendJson(response, 201, publicArtifactResult({ ...result, logicalSessionId: owner.logicalSessionId,
      artifact: { ...artifact, boundSessionId: owner.logicalSessionId,
        references: (artifact.references ?? []).filter(inScope).map(projectReference) },
      reference: projectReference(reference) }));
  }
  return true;
}

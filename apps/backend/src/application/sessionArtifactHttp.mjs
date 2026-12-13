import { publicArtifactResult } from "./attachmentPin.mjs";
import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';

// Shared desktop/paired-device contract. Identity and write capability come
// from the authenticated transport, never from body fields.
// SQL baseline (nonempty local-user page, excluding transport auth/cache): old
// Task list = 2 Task reads + 1 Project read + 4 batch reads = 7. This route =
// 1 owner read + 1 Project read + 4 batch reads = 6, no writes. includeTotal adds
// exactly 1 COUNT in either implementation. Only a historical Task URL adds
// one mapping query. Empty batches skip 3 detail reads.
// Publish replaces the initial Task read with one owner read; receipt-table
// selection adds no lookup. Content preparation/commit keeps existing reads
// and writes. An optional expectedPinnedHash adds one fixed-version read in
// each prepare/commit generator pass and one host file hash check. These are
// static call counts, not measured latency/load claims.
export async function handleSessionArtifactHttp({ request, response, url, prefix = '', service,
  actorId, revalidate, writesAllowed, readJson, sendJson }) {
  // Only a historical read may resolve an old Task link. New commands never
  // touch the legacy mapping, even when the old and new IDs look similar.
  const path = url.pathname.slice(prefix.length);
  const history = /^\/tasks\/([^/]+)\/artifacts(?:\/[^/]+\/publish)?$/.exec(path);
  const match = history ?? /^\/sessions\/([^/]+)\/artifacts(?:\/([^/]+)\/publish)?$/.exec(path);
  if (!match) return false;
  const fail = (code, statusCode) => { throw Object.assign(new Error(code), { code, statusCode }); };
  if (!service) fail('CAPABILITY_UNAVAILABLE', 503);
  if (history && (request.method !== "GET" || path.endsWith("/publish"))) fail("HISTORY_READ_ONLY", 405);
  if (request.method !== (match[2] ? 'POST' : 'GET')) fail('METHOD_NOT_ALLOWED', 405);
  if (match[2] && !writesAllowed) fail('DEVELOPMENT_PREVIEW_READ_ONLY', 403);
  await revalidate();
  const id = decodeURIComponent(match[1]);
  let owner;
  if (history) {
    const result = await service.store.resolveHistoricalSessionOwner("task", id);
    if (result.status === "ambiguous") fail("HISTORICAL_SESSION_AMBIGUOUS", 409);
    if (result.status !== "resolved" || result.candidates.length !== 1 || result.candidates[0].deletedAt)
      fail("HISTORICAL_SESSION_NOT_FOUND", 404);
    owner = await requireSessionOwner(service.store, result.logicalSessionId);
    const candidate = result.candidates[0];
    if (candidate.projectId !== owner.projectId || candidate.historicalSessionId !== owner.historicalSessionId
        || (owner.taskId && owner.taskId !== id)) fail("HISTORICAL_SESSION_NOT_FOUND", 404);
  } else owner = await requireSessionOwner(service.store, id);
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
    const withTotal = history ? url.searchParams.get('includeTotal') !== 'false' : url.searchParams.get('includeTotal') === 'true';
    const rows = await service.listForOwnedSession(context, owner, { limit: limit + 1, offset });
    const result = { schemaVersion: 1, logicalSessionId: owner.logicalSessionId,
      artifacts: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    if (withTotal) result.totalCount = await service.store.countArtifactsReferencedBySession(owner.historicalSessionId,
      { projectId: owner.projectId, historicalTaskId: owner.taskId });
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
    const result = await service.publishAndRepin(context, decodeURIComponent(match[2]), {
      ...input, logicalSessionId: owner.logicalSessionId, sessionId: owner.historicalSessionId
    });
    await revalidate();
    sendJson(response, 201, publicArtifactResult({ ...result, logicalSessionId: owner.logicalSessionId,
      ...(result.artifact ? { artifact:{ ...result.artifact, boundSessionId:owner.logicalSessionId } } : {}),
      ...(result.reference ? { reference:{ ...result.reference, sessionId:owner.logicalSessionId } } : {}) }));
  }
  return true;
}

import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';

// Shared desktop/paired-device contract. Identity and write capability come
// from the authenticated transport, never from body fields.
// SQL baseline (nonempty local-user page, excluding transport auth/cache): old
// Task list = 2 Task reads + 1 Project read + 4 batch reads = 7. This route =
// 1 owner read + 1 Project read + 4 batch reads = 6, no writes. includeTotal adds
// exactly 1 COUNT in either implementation. Empty batches skip 3 detail reads.
// Publish replaces the initial Task read with one owner read; receipt-table
// selection adds no lookup. Content preparation/commit keeps existing reads
// and writes. An optional expectedPinnedHash adds one fixed-version read in
// each prepare/commit generator pass and one host file hash check. These are
// static call counts, not measured latency/load claims.
export async function handleSessionArtifactHttp({ request, response, url, prefix = '', service,
  actorId, revalidate, writesAllowed, readJson, sendJson }) {
  const match = /^\/sessions\/([^/]+)\/artifacts(?:\/([^/]+)\/publish)?$/.exec(url.pathname.slice(prefix.length));
  if (!match) return false;
  const fail = (code, statusCode) => { throw Object.assign(new Error(code), { code, statusCode }); };
  if (!service) fail('CAPABILITY_UNAVAILABLE', 503);
  if (request.method !== (match[2] ? 'POST' : 'GET')) fail('METHOD_NOT_ALLOWED', 405);
  if (match[2] && !writesAllowed) fail('DEVELOPMENT_PREVIEW_READ_ONLY', 403);
  await revalidate();
  const owner = await requireSessionOwner(service.store, decodeURIComponent(match[1]));
  const context = { kind: 'local_user', actorId, projectId: owner.projectId, revalidateUser: revalidate };
  if (!match[2]) {
    if ([...url.searchParams.keys()].some(key => !['limit','offset','includeTotal'].includes(key))) fail('ARTIFACT_INVALID_QUERY', 400);
    const integer = (key, fallback, min, max) => {
      const value = url.searchParams.has(key) ? Number(url.searchParams.get(key)) : fallback;
      if (!Number.isSafeInteger(value) || value < min || value > max) fail('ARTIFACT_INVALID_QUERY', 400);
      return value;
    };
    const limit = integer('limit', 100, 1, 200), offset = integer('offset', 0, 0, Number.MAX_SAFE_INTEGER);
    if (url.searchParams.has('includeTotal') && !['true','false'].includes(url.searchParams.get('includeTotal'))) fail('ARTIFACT_INVALID_QUERY', 400);
    const withTotal = url.searchParams.get('includeTotal') === 'true';
    const rows = await service.listForOwnedSession(context, owner, { limit: limit + 1, offset });
    const result = { schemaVersion: 1, logicalSessionId: owner.logicalSessionId,
      artifacts: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    if (withTotal) result.totalCount = await service.store.countArtifactsReferencedBySession(owner.historicalSessionId);
    await revalidate();
    sendJson(response, 200, result);
  } else {
    const input = await readJson(request, 262144);
    const allowed = ['content','mimeType','summary','approvalStatus','referenceId','expectedResourceVersion',
      'expectedPinnedVersion','expectedPinnedHash','idempotencyKey','attachments'];
    if (!input || Object.keys(input).some(key => !allowed.includes(key)) || typeof input.referenceId !== 'string' || !input.referenceId.trim())
      fail('ARTIFACT_INVALID_INPUT', 400);
    await revalidate();
    const result = await service.publishAndRepin(context, decodeURIComponent(match[2]), {
      ...input, logicalSessionId: owner.logicalSessionId, sessionId: owner.historicalSessionId
    });
    sendJson(response, 201, { ...result, logicalSessionId: owner.logicalSessionId,
      ...(result.artifact ? { artifact:{ ...result.artifact, boundSessionId:owner.logicalSessionId } } : {}),
      ...(result.reference ? { reference:{ ...result.reference, sessionId:owner.logicalSessionId } } : {}) });
  }
  return true;
}

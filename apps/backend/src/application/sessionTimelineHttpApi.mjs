import { AsyncCoordinationProgressService } from './asyncCoordinationServices.mjs';
import { DEFAULT_SESSION_HISTORY_WINDOW, MAX_SESSION_HISTORY_PAGE, normalizeSessionHistoryLimit } from "./sessionHistoryWindow.mjs";

export function handleSessionTimelineHttpRequest({
  request, response, url, store, sessionApplicationService, coordinationProgress,
  getStoredSessionSnapshot, getTimelineReadPool, readSessionUsage, quotaMonitor,
  readSessionHistory, readSessionTimelineWindow, publishStateChangesIfNeeded,
  readJson, sendJson, unifiedErrorStatus
}) {
  async function timelineReference(id) {
    const reference = await sessionApplicationService.referenceFor(id);
    if (reference.metadata?.session?.deleting || reference.metadata?.logicalRoute?.deleting)
      throw Object.assign(new Error("Session not found."), { code:"SESSION_NOT_FOUND", statusCode:404 });
    return reference;
  }
  const markerMatch = url.pathname.match(/^\/sessions\/([^/]+)\/message-memory-markers$/);
  if (request.method === "POST" && markerMatch) {
    Promise.resolve().then(async () => {
      const sessionId = await store.readClientMemorySourceSession(decodeURIComponent(markerMatch[1]));
      if (!sessionId) return sendJson(response, 404, { code: "SESSION_NOT_FOUND" });
      const { itemIds } = await readJson(request) ?? {};
      if (!Array.isArray(itemIds) || itemIds.length > 100 ||
        itemIds.some(id => typeof id !== "string" || !id.trim() || id.length > 512)) {
        return sendJson(response, 400, { code: "INVALID_INPUT" });
      }
      const result = await getTimelineReadPool().readMessageMemoryMarkers({ sessionId, itemIds });
      sendJson(response, 200, result);
    }).catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  const historyMatch = url.pathname.match(/^\/sessions\/([^/]+)\/coordination-history$/);
  if (request.method === "GET" && historyMatch) {
    const service = coordinationProgress ?? new AsyncCoordinationProgressService({ store });
    Promise.resolve().then(() => service.recentTurns(decodeURIComponent(historyMatch[1])))
      .then(turns => sendJson(response, 200, { turns }))
      .catch(error => sendJson(response, unifiedErrorStatus(error), { code: error.code }));
    return true;
  }
  const progressMatch=url.pathname.match(/^\/sessions\/([^/]+)\/coordination-progress\/([^/]+)$/);
  if(request.method==='GET'&&progressMatch){
    timelineReference(decodeURIComponent(progressMatch[1]))
      .then(reference=>{const service=coordinationProgress ?? new AsyncCoordinationProgressService({store}),batch=decodeURIComponent(progressMatch[2]),offset=Number(url.searchParams.get('offset')??0);
        return url.searchParams.has('assignment')?service.report(reference.sessionId,batch,url.searchParams.get('assignment'),offset):service.page(reference.sessionId,batch,offset);})
      .then(result=>sendJson(response,200,result)).catch(error=>sendJson(response,unifiedErrorStatus(error),{code:error.code}));
    return true;
  }
//   const navigationMatch = url.pathname.match(/^\/sessions\/([^/]+)\/user-message-navigation$/);
//   if (request.method === "GET" && navigationMatch) {
//     sessionApplicationService.referenceFor(decodeURIComponent(navigationMatch[1]))
//       .then(reference => getTimelineReadPool().readUserMessageNavigation({ sessionId: reference.sessionId,
//         cursor: url.searchParams.get("cursor"), direction: url.searchParams.get("direction") ?? "older" }))
//       .then(result => sendJson(response, 200, result))
//       .catch(error => sendJson(response, [400, 503].includes(error.statusCode) ? error.statusCode : unifiedErrorStatus(error),
//         { error: error.message, code: error.code }));
//     return true;
//   }
  const quickMessagesMatch = url.pathname.match(/^\/sessions\/([^/]+)\/quick-messages$/);
  if (request.method === "GET" && quickMessagesMatch) {
    timelineReference(decodeURIComponent(quickMessagesMatch[1]))
      .then(reference => getTimelineReadPool().readQuickMessages({ sessionId: reference.sessionId }))
      .then(result => result.preparationStatus === "building"
        ? sendJson(response, 503, { code: "QUICK_MESSAGE_STATISTICS_PREPARING", error: "Quick-message history statistics are preparing." })
        : sendJson(response, 200, result))
      .catch(error => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "GET" && url.pathname === "/session-timelines/revisions") {
    store.readClientTimelineRevisions()
      .then(sessions => sendJson(response, 200, {sessions}))
      .catch(error => sendJson(response, unifiedErrorStatus(error), {code: error.code, error: error.message}));
    return true;
  }

  const storedSessionSnapshotMatch = url.pathname.match(/^\/sessions\/([^/]+)\/stored-snapshot$/);
  if (request.method === "GET" && storedSessionSnapshotMatch) {
    const sessionId = decodeURIComponent(storedSessionSnapshotMatch[1]);
    getStoredSessionSnapshot(sessionId)
      .then((snapshot) => sendJson(response, 200, {
        timelineRevision: snapshot.timelineRevision,
        session: snapshot
      }))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), {
        error: error.message,
        code: error.code ?? null
      }));
    return true;
  }

  const sessionTimelineChangesMatch = url.pathname.match(/^\/sessions\/([^/]+)\/timeline\/changes$/);
  if (request.method === "GET" && sessionTimelineChangesMatch) {
    const sessionId = decodeURIComponent(sessionTimelineChangesMatch[1]);
    timelineReference(sessionId)
      .then((reference) => getTimelineReadPool().readTimelineChanges({
        sessionId: reference.sessionId,
        after: Number(url.searchParams.get("after") ?? 0),
        limit: Number(url.searchParams.get("limit") ?? 200)
      }))
      .then((result) => sendJson(response, result.snapshotRequired ? 410 : 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), {
        error: error.message,
        code: error.code ?? null
      }));
    return true;
  }

  // Drafts have no Session context. Read only the existing provider/model quota
  // snapshot; opening a composer must never start a Provider runtime.
  if (request.method === "GET" && url.pathname === "/provider-model-usage") {
    const provider = url.searchParams.get("provider");
    const model = url.searchParams.get("model") || null;
    if (!provider) {
      sendJson(response, 400, { error: "Provider is required." });
    } else {
      Promise.resolve().then(async () => {
        if (provider === quotaMonitor?.providerId) {
          const quota = await quotaMonitor.read(model);
          return sendJson(response, 200, { ...quota, context: null });
        }
        const usage = await store.getProviderModelUsage(provider, model);
        const scope = usage?.account?.accountScope;
        const matches = typeof scope === "string" && scope.length > 0
          && scope === await sessionApplicationService.draftAccountUsageScope(provider);
        sendJson(response, 200, { account: matches ? usage.account : { available: null, provider, model }, context: null, accountFresh: false });
      })
        .catch(error => sendJson(response, unifiedErrorStatus(error), {code: error.code, error: error.message}));
    }
    return true;
  }

  const sessionUsageMatch = url.pathname.match(/^\/sessions\/([^/]+)\/usage$/);
  if (request.method === "GET" && sessionUsageMatch) {
    const sessionId = decodeURIComponent(sessionUsageMatch[1]);
    Promise.resolve().then(() => store.getSession(sessionId)).then(async session => {
      if (!session || session.deleting) return sendJson(response, 404, { error: "Session not found." });
      const usage = await readSessionUsage(sessionId, session, { requireFreshAccount: url.searchParams.get("freshAccount") === "1" });
      sendJson(response, 200, usage);
    }).catch(error => sendJson(response, 503, { error: error.message }));
    return true;
  }

  const sessionEventsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/events$/);
  if (request.method === "GET" && sessionEventsMatch) {
    const sessionId = decodeURIComponent(sessionEventsMatch[1]);
    timelineReference(sessionId)
      .then(async (reference) => {
        const hasAfter = url.searchParams.has("after");
        const after = Number(url.searchParams.get("after") || 0);
        const beforeSequence = url.searchParams.get("beforeSequence");
        const limit = Number(url.searchParams.get("limit") || 200);
        if (!Number.isFinite(after) || !Number.isFinite(limit)) throw Object.assign(new Error("Invalid event cursor or limit"), {statusCode:400});
        const { events, lastEventSequence } = await store.readClientTimelineEvents(reference.sessionId, {hasAfter, after, beforeSequence, limit});
        sendJson(response, 200, {
          sessionId: reference.logicalSessionId ?? reference.sessionId,
          legacySessionId: reference.sessionId,
          events,
          lastEventSequence,
          beforeSequence: events[0]?.sequence ?? null,
          hasMoreHistory: !hasAfter && events.length >= Math.max(1, Math.min(500, limit || 200))
            && Number(events[0]?.sequence ?? 0) > 1
        });
      })
      .catch((error) => sendJson(response, unifiedErrorStatus(error), {
        error: error.message,
        code: error.code ?? null
      }));
    return true;
  }

  const sessionReadReceiptMatch = url.pathname.match(/^\/sessions\/([^/]+)\/read-receipt$/);
  if (request.method === "POST" && sessionReadReceiptMatch) {
    const publicSessionId = decodeURIComponent(sessionReadReceiptMatch[1]);
    readJson(request)
      .then(async (input) => {
        const reference = await timelineReference(publicSessionId);
        const { changed, ...receipt } = await store.markSessionMessagesRead(
          reference.sessionId,
          input?.throughSequence ?? null, true
        );
        if (changed !== false) setImmediate(publishStateChangesIfNeeded);
        sendJson(response, 200, {
          sessionId: reference.logicalSessionId ?? reference.sessionId,
          legacySessionId: reference.sessionId,
          ...receipt
        });
      })
      .catch((error) => sendJson(response, unifiedErrorStatus(error), {
        error: error.message,
        code: error.code ?? null
      }));
    return true;
  }

  const sessionHistoryMatch = url.pathname.match(/^\/sessions\/([^/]+)\/history$/);
  if (request.method === "GET" && sessionHistoryMatch) {
    const sessionId = decodeURIComponent(sessionHistoryMatch[1]);
    const before = url.searchParams.get("before") || null;
    const limit = normalizeSessionHistoryLimit(
      url.searchParams.get("limit"),
      MAX_SESSION_HISTORY_PAGE
    );
    readSessionHistory(sessionId, before, limit)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }

  const sessionTimelineWindowMatch = url.pathname.match(/^\/sessions\/([^/]+)\/timeline\/window$/);
  if (request.method === "GET" && sessionTimelineWindowMatch) {
    const sessionId = decodeURIComponent(sessionTimelineWindowMatch[1]);
    const anchorKind = url.searchParams.get("anchorKind") === "turn" ? "turn" : "item";
    const anchorId = url.searchParams.get("anchor") || null;
    const before = normalizeSessionHistoryLimit(
      url.searchParams.get("before") ?? 40,
      MAX_SESSION_HISTORY_PAGE
    );
    const after = normalizeSessionHistoryLimit(
      url.searchParams.get("after") ?? 40,
      MAX_SESSION_HISTORY_PAGE
    );
    const limit = normalizeSessionHistoryLimit(
      url.searchParams.get("limit") ?? DEFAULT_SESSION_HISTORY_WINDOW,
      MAX_SESSION_HISTORY_PAGE
    );
    readSessionTimelineWindow(sessionId, { anchorKind, anchorId, before, after, limit })
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }

  return false;
}

import { deliveredStateRevision } from "./stateSyncService.mjs";

// Preserve the router's synchronous handled contract; asynchronous read errors
// are handled before writing headers and never serialize an unresolved Promise.
export function handleStateSyncHttpRequest(ports) {
  if (ports.request.method !== 'GET' || !['/events','/state/snapshot','/state/diagnostics','/diagnostics/sqlite-queries','/state/changes','/state/events'].includes(ports.url.pathname)) return false;
  void handleMatchedStateSyncRequest(ports).catch(error => {
    if (!ports.response.headersSent) ports.sendJson(ports.response, 503, { error: error.message, code: error.code ?? 'STATE_SNAPSHOT_FAILED' });
    else ports.response.end();
  });
  return true;
}

async function handleMatchedStateSyncRequest({
  request, response, url, store, eventLog, sseClients, stateSyncService,
  stateSyncClients, attachLiveState, sessionStateDiagnostics, writeStateSyncFrame, sendJson,
  onSnapshotReady = () => {}, onStreamReady = () => {},
  scheduleHeartbeat = setInterval, cancelHeartbeat = clearInterval
}) {
  if (request.method === "GET" && url.pathname === "/events") {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive"
    });

    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    const replay = eventLog.replayAfter(cursor);
    if (replay.gap) {
      response.write(`event: EventReplayRequired\ndata: ${JSON.stringify({
        requestedCursor: cursor,
        oldestAvailableCursor: replay.oldestId,
        latestCursor: replay.latestId
      })}\n\n`);
    }
    // A gap means this connection cannot reconstruct a causally complete event
    // sequence. Do not mix an explicit repair request with a partial tail: some
    // product events are side effects and replaying only the suffix could apply
    // them out of context. The client repairs from the durable state/timeline
    // authorities and resumes from latestCursor on its next connection.
    for (const event of replay.gap ? [] : replay.entries) {
      response.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }

    sseClients.add(response);
    const heartbeat = scheduleHeartbeat(() => response.write(": keepalive\n\n"), 15_000);
    heartbeat.unref?.();
    request.on("close", () => {
      cancelHeartbeat(heartbeat);
      sseClients.delete(response);
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/state/snapshot") {
    try {
      const snapshot = await stateSyncService.snapshot();
      sendJson(response, 200, snapshot);
      // The first successfully delivered snapshot is the only authoritative
      // signal that the App can leave its launch surface. Release deferred
      // maintenance only after the response is on the wire.
      onSnapshotReady();
    } catch (error) {
      sendJson(response, 503, { error: error.message, code: error.code ?? "STATE_SNAPSHOT_FAILED" });
    }
    return true;
  }

  if (request.method === "GET" && url.pathname === "/state/diagnostics") {
    const { revision, oldestRevision, consistencyIssues } = await store.readClientStateDiagnostics();
    const requestedTimelineSessionId = url.searchParams.get("sessionId");
    const includeTimelines = requestedTimelineSessionId
      || url.searchParams.get("includeTimelines") === "1";
    sendJson(response, 200, {
      revision,
      oldestRevision,
      replayDepth: Math.max(0, revision - oldestRevision + 1),
      connectedClients: stateSyncClients.size,
      sync: stateSyncService.diagnostics(),
      activeReconciliationRunning: false,
      ...(includeTimelines ? {
        terminalTimelines: requestedTimelineSessionId
          ? [sessionStateDiagnostics.get(requestedTimelineSessionId)].filter(Boolean)
          : sessionStateDiagnostics.list()
      } : {}),
      healthy: consistencyIssues.length === 0,
      consistencyIssues
    });
    return true;
  }


  if (request.method === "GET" && url.pathname === "/diagnostics/sqlite-queries") {
    sendJson(response, 200, await store.readClientDatabaseQueryMetrics({ limit: url.searchParams.get("limit") }));
    return true;
  }

  if (request.method === "GET" && url.pathname === "/state/changes") {
    try {
      const changes = await stateSyncService.changesAfter(Number(url.searchParams.get("after")));
      sendJson(response, changes.snapshotRequired ? 410 : 200, changes);
    } catch (error) {
      sendJson(response, 503, { error: error.message, code: error.code ?? "STATE_SNAPSHOT_FAILED" });
    }
    return true;
  }

  if (request.method === "GET" && url.pathname === "/state/events") {
    const requestedRevision = Number(url.searchParams.get("after"));
    let closed = false;
    const onClose = () => { closed = true; stateSyncClients.delete(response); };
    const connection = typeof response.once === 'function' ? response : request;
    connection.once('close', onClose);
    request.once('aborted', onClose);
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    response.flushHeaders?.();
    const detachLive = attachLiveState?.(response);
    const heartbeat = scheduleHeartbeat(() => response.write(": keepalive\n\n"), 15_000);
    heartbeat.unref?.();
    let retry = null;
    connection.once("close", () => {
      cancelHeartbeat(heartbeat);
      clearTimeout(retry);
      detachLive?.();
    });
    const catchUp = async () => {
      try {
        const changes = await stateSyncService.changesAfter(requestedRevision);
        const snapshot = changes.snapshotRequired ? await stateSyncService.snapshot() : null;
        if (closed || response.destroyed) return;
        if (snapshot) writeStateSyncFrame(response, "state-snapshot", snapshot);
        else writeStateSyncFrame(response, "state-change-set", changes);
        stateSyncClients.set(response, deliveredStateRevision(changes, snapshot));
        onStreamReady();
      } catch (error) {
        if (closed || response.destroyed) return;
        console.warn(`[state-sync] catch-up deferred code=${error.code ?? "unknown"}`);
        response.write('event: state-sync-pending\ndata: {}\n\n');
        retry = setTimeout(catchUp, 1000);
        retry.unref?.();
      }
    };
    void catchUp();
    return true;
  }

  return false;
}

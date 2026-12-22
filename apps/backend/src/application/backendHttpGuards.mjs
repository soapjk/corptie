// True means the guard has already sent the rejection response.
export function rejectDevelopmentPreviewWrite({ request, response, url, developmentPreview, sendJson }) {
  if (developmentPreview) {
    // Fail closed: GET alone is insufficient (some inventory APIs probe tools).
    const readable = ["/health", "/child-progress/notices", "/settings", "/settings/task-creation", "/first-run", "/events", "/sessions", "/search",
      "/state/snapshot", "/state/changes", "/state/events", "/session-timelines/revisions", "/provider-model-usage",
      "/projects", "/worker-sessions", "/agents", "/workspaces", "/repositories", "/artifacts", "/resources", "/memories",
      "/automations", "/scheduled-tasks", "/scheduled-session-tasks"].includes(url.pathname)
      || /^\/sessions\/[^/]+\/(stored-snapshot|history|coordination-history|timeline\/window|timeline\/changes|events|usage|quick-messages|context-references|images|resources|fork|worktree-detail)$/.test(url.pathname)
      || /^\/sessions\/[^/]+\/mailbox(?:\/messages\/[^/]+)?$/.test(url.pathname)
      || /^\/sessions\/[^/]+\/detail(?:\/(events|capabilities))?$/.test(url.pathname)
      || /^\/sessions\/[^/]+\/detail\/receipts\/[A-Za-z0-9_-]{8,128}$/.test(url.pathname)
      || /^\/projects\/[^/]+(?:\/(worker-sessions|artifacts|worker-session-hierarchy|local-state))?$/.test(url.pathname)
      || /^\/worktree-management\/repositories(?:\/[^/]+(?:\/branches)?)?$/.test(url.pathname)
      || /^\/worktree-management\/repositories\/[^/]+\/worktrees\/[^/]+\/(?:local-state|diff)$/.test(url.pathname)
      || /^\/worker-sessions\/[^/]+(?:\/(sessions|snapshots|artifacts|integration-acceptance|startup-recovery|child-delivery|child-deliveries))?$/.test(url.pathname)
      || /^\/child-deliveries\/[^/]+$/.test(url.pathname)
      || /^\/artifacts\/[^/]+$/.test(url.pathname)
      || /^\/resources\/[^/]+(?:\/read)?$/.test(url.pathname)
      || url.pathname === "/scene-templates"
      || url.pathname === "/scenes"
      || /^\/scenes\/[^/]+(?:\/(views\/[^/]+|changes))?$/.test(url.pathname);
    // The read adapter accepts only registered read operations; command RPCs
    // remain denied here and again by the host's writesAllowed=false boundary.
    const detailSyncRead = request.method === "POST" && /^\/sessions\/[^/]+\/detail\/(sync|read)$/.test(url.pathname) && !url.search;
    if (!detailSyncRead && (request.method !== "GET" || !readable)) {
      sendJson(response, 403, { code: "DEVELOPMENT_PREVIEW_READ_ONLY",
        error: "开发版数据预览：只浏览、不执行；此操作已禁用。" });
      return true;
    }
  }

  return false;
}

export function rejectUnavailableStoreRequest({
  request, response, url, backendStoreReady, historyReadable, stateReadable, store, dataRootMigrationCoordinator, sendJson
}) {
  if (!backendStoreReady && !(
    request.method === "GET"
    && (["/health", "/events", "/settings"].includes(url.pathname)
      || (historyReadable && /^\/sessions\/[^/]+\/(stored-snapshot|history|timeline\/(window|changes))$/.test(url.pathname))
      || (stateReadable && ["/first-run", "/sessions", "/state/snapshot", "/state/events", "/state/changes",
        "/session-timelines/revisions"].includes(url.pathname)))
  )) {
    sendJson(response, 503, {
      error: "The Backend transport is connected and the local Store is initializing.",
      code: "BACKEND_STORE_INITIALIZING",
      retryable: true
    });
    return true;
  }

  if (store.migrationInProgress
    && !((request.method === "GET" && (
      url.pathname === "/health"
      || url.pathname === "/settings"
      || url.pathname === "/data-root-migrations/current"
    )) || (request.method === "POST" && url.pathname === "/internal/backend/data-root-restart"))) {
    sendJson(response, 503, {
      error: "The Backend is in maintenance mode for a Data Root migration.",
      code: "DATA_ROOT_MAINTENANCE_MODE",
      operation: dataRootMigrationCoordinator.status()
    });
    return true;
  }

  return false;
}

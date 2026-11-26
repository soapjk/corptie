export function handleSessionGitHttpRequest({
  request, response, url, requireSessionReference, prepareGitHubPush, generateGitHubPushCommitMessage,
  confirmGitHubPush, repositoryWorktreeStatus, mergeRepositoryWorktree, prepareRepositoryWorktreeCommit,
  generateRepositoryWorktreeCommitMessage, commitRepositoryWorktree, completeRepositoryWorktree,
  operateRepositoryWorktree, restartRepositoryWorktree, setWorktreeAutoFollow,
  readUnresolvedGitEffects, resolveGitEffect, readJson, sendJson, errorStatus
}) {
  const sessionGitHubPushMatch = url.pathname.match(
    /^\/sessions\/([^/]+)\/github-push\/(prepare|commit-message|confirm)$/
  );
  const sessionRepositoryWorktreesMatch = url.pathname.match(/^\/sessions\/([^/]+)\/repository-worktrees$/);
  const sessionWorktreeCardMatch = url.pathname.match(/^\/sessions\/([^/]+)\/worktree-detail$/);
  const autoFollowMatch = url.pathname.match(/^\/sessions\/([^/]+)\/worktree-auto-follow$/);
  if (request.method === "POST" && autoFollowMatch) {
    readJson(request).then(input => setWorktreeAutoFollow(decodeURIComponent(autoFollowMatch[1]), input))
      .then(result => sendJson(response, 200, result))
      .catch(error => sendJson(response, errorStatus(error, 400), { error: error.message, code: error.code ?? null }));
    return true;
  }
  const sessionRepositoryWorktreeActionMatch = url.pathname.match(
    /^\/sessions\/([^/]+)\/repository-worktrees\/([^/]+)\/(merge|complete|restart|operate|commit|commit-prepare|commit-message|git-effects|git-effect-resolve)$/
  );
  if (request.method === "POST" && sessionGitHubPushMatch) {
    const sessionId = decodeURIComponent(sessionGitHubPushMatch[1]);
    const action = sessionGitHubPushMatch[2];
    readJson(request)
      .then((input) => action === "prepare"
        ? prepareGitHubPush(sessionId)
        : action === "commit-message"
          ? generateGitHubPushCommitMessage(sessionId, input)
          : confirmGitHubPush(sessionId, input))
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, errorStatus(error, 400), { error: error.message }));
    return true;
  }
  if (request.method === "GET" && (sessionRepositoryWorktreesMatch || sessionWorktreeCardMatch)) {
    const sessionId = decodeURIComponent((sessionRepositoryWorktreesMatch ?? sessionWorktreeCardMatch)[1]);
    repositoryWorktreeStatus(sessionId, sessionWorktreeCardMatch ? { detailCard: true } : undefined)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, errorStatus(error, 400), { error: error.message }));
    return true;
  }
  if (request.method === "POST" && sessionRepositoryWorktreeActionMatch) {
    const requestedSessionId = decodeURIComponent(sessionRepositoryWorktreeActionMatch[1]);
    const sourceWorktreeId = decodeURIComponent(sessionRepositoryWorktreeActionMatch[2]);
    const action = sessionRepositoryWorktreeActionMatch[3];
    Promise.all([readJson(request), requireSessionReference(requestedSessionId)])
      .then(([input, { sessionId }]) => action === "merge"
        ? mergeRepositoryWorktree(sessionId, sourceWorktreeId, input)
        : action === "commit-prepare"
          ? prepareRepositoryWorktreeCommit(sessionId, sourceWorktreeId)
        : action === "commit-message"
          ? generateRepositoryWorktreeCommitMessage(sessionId, sourceWorktreeId)
        : action === "commit"
          ? commitRepositoryWorktree(sessionId, sourceWorktreeId, input)
        : action === "complete"
          ? completeRepositoryWorktree(sessionId, sourceWorktreeId, input)
          : action === "operate"
            ? operateRepositoryWorktree(sessionId, sourceWorktreeId, input)
        : action === "git-effects"
          ? readUnresolvedGitEffects(sessionId, sourceWorktreeId)
        : action === "git-effect-resolve"
          ? resolveGitEffect(sessionId, sourceWorktreeId, input)
          : restartRepositoryWorktree(sessionId, sourceWorktreeId))
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, errorStatus(error, 400), {
        error: error.message,
        code: error.code ?? null,
        ...(error.violations ? { details: { violations: error.violations } } : {})
      }));
    return true;
  }
  return false;
}

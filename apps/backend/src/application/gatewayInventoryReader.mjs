import { basename, isAbsolute, resolve } from "node:path";


// Read-only inventory shared by external gateway surfaces. Canonical workspace
// paths deduplicate active/archived Session history without replacing favorites.
export function createGatewayInventoryReader({ store, decorateSessionForClient, now, settings = () => ({}) }) {
  const policy = () => ({ providers: decorateSessionForClient.providerPolicies?.() ?? [] });
  async function listGatewaySessions(options = {}) {
    const sessions = await store.readClientSessionList(options, policy());
    return Promise.all(sessions.map(session => decorateSessionForClient({ ...session, sessionKind: session.sessionKind ?? 'legacy' })));
  }
  async function listGatewaySessionPage(options = {}) {
    const page = await store.readClientSessionPage(options, policy());
    return { ...page, items: await Promise.all(page.items.map(session => decorateSessionForClient({ ...session, sessionKind: session.sessionKind ?? 'legacy' }))) };
  }
  async function describeGatewaySession(session) { return store.readClientGatewaySessionDescription(session.id); }

  async function listGatewayWorkspaces() {
    const candidates = await store.readClientGatewayWorkspaceCandidates();
    const workspaces = new Map();
    for (const path of settings().gateway?.trustedWorkspaces ?? []) {
      if (!isAbsolute(path)) continue;
      const canonicalPath = resolve(path);
      workspaces.set(canonicalPath, {
        path: canonicalPath,
        name: basename(canonicalPath) || canonicalPath,
        updatedAt: now(),
        favorite: true
      });
    }
    for (const session of candidates) {
      const cwd = typeof session.cwd === "string" ? session.cwd.trim() : "";
      if (!cwd || !isAbsolute(cwd)) continue;
      const canonicalPath = resolve(cwd);
      const previous = workspaces.get(canonicalPath);
      if (!previous || (!previous.favorite && Date.parse(session.updatedAt ?? 0) > Date.parse(previous.updatedAt ?? 0))) {
        workspaces.set(canonicalPath, {
          path: canonicalPath,
          name: basename(canonicalPath) || canonicalPath,
          updatedAt: session.updatedAt ?? session.createdAt ?? now()
        });
      }
    }
    return Array.from(workspaces.values()).sort((left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    );
  }

  return { listGatewaySessions, listGatewaySessionPage, describeGatewaySession, listGatewayWorkspaces };
}

import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';
import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
export function handleVerificationBudgetHttp({ request, response, url, service, sendJson, readJson, preview }) {
  const match = url.pathname.match(/^\/(?:worker-sessions|sessions)\/([^/]+)\/verification-budgets(?:\/([^/]+)\/(extend|stop))?$/);
  const defaults = url.pathname === "/settings/verification-budget";
  if (!match && !defaults) return false;
  void Promise.resolve().then(async () => {
    if (request.headers.origin || hasSessionRequestHeaders(request)
      || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)) {
      throw Object.assign(new Error("LOCAL_USER_REQUIRED"), { statusCode: 403 });
    }
    const owner = match && url.pathname.startsWith('/sessions/')
      ? await requireSessionOwner(service.store,decodeURIComponent(match[1])) : null;
    if (owner && !owner.workerSessionId) throw Object.assign(new Error('SESSION_RESOURCE_FLOW_REQUIRED'),{statusCode:409});
    if (owner) match[1] = encodeURIComponent(owner.workerSessionId);
    if (request.method === "GET" && match && url.searchParams.has('instructionId')) return sendJson(response,200,(await service.records(decodeURIComponent(match[1]),url.searchParams.get('instructionId'),url.searchParams.get('before'))));
    if (request.method === "GET") return sendJson(response, 200, defaults
      ? { limit: (await service.defaultLimit()), enabled:(await service.defaultEnabled()), enforcement: "entry_only", notices:(await service.pendingNotices()) } : { budgets: (await service.list(decodeURIComponent(match[1]))) });
    if (request.method !== "POST") return sendJson(response, 405, { code: "METHOD_NOT_ALLOWED" });
    if (preview) throw Object.assign(new Error("DEVELOPMENT_PREVIEW_READ_ONLY"), { statusCode: 403 });
    const input = await readJson(request);
    if (defaults) return sendJson(response, 200, (await service.setDefault(input.limit,{enabled:input.enabled ?? true})));
    const workerSessionId = decodeURIComponent(match[1]), id = decodeURIComponent(match[2] ?? "");
    if (!id || !match[3]) return sendJson(response, 400, { code: "VERIFICATION_ACTION_INVALID" });
    const budget = match[3] === "extend" ? (await service.extend(workerSessionId, id, input)) : (await service.stop(workerSessionId, id));
    if(budget.resumeRequested)await service.resumeBudget(id);
    return sendJson(response, 200, { budget:(await service.read(id)) });
  }).catch(error => sendJson(response, error.statusCode ?? 500, { code: error.code ?? error.message, error: error.message }));
  return true;
}

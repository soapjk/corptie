import { requireSessionOwner } from './clientSessionOwnershipCommands.mjs';
import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
export function handleExecutionChecklistHttp({ request, response, url, service, sendJson, readJson, preview }) {
  const match = url.pathname.match(/^\/(?:worker-sessions|sessions)\/([^/]+)\/execution-checklist$/);
  if (!match) return false;
  let owner = null;
  const emit = sendJson;
  sendJson = (response,status,value) => emit(response,status,owner && value?.checklist
    ? {...value,logicalSessionId:owner.logicalSessionId,checklist:{...value.checklist,logicalSessionId:owner.logicalSessionId}} : value);
  void Promise.resolve().then(async () => {
    if (request.headers.origin || hasSessionRequestHeaders(request)
      || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)) {
      throw Object.assign(new Error("LOCAL_USER_REQUIRED"), { statusCode: 403 });
    }
    const canonical = url.pathname.startsWith('/sessions/');
    owner = canonical ? await requireSessionOwner(service.store,decodeURIComponent(match[1])) : null;
    if (canonical && !owner.workerSessionId) throw Object.assign(new Error('SESSION_RESOURCE_FLOW_REQUIRED'),{statusCode:409});
    const workerSessionId = owner?.workerSessionId ?? decodeURIComponent(match[1]);
    if (!owner && !(await service.store.getWorkerSession(workerSessionId))) throw Object.assign(new Error("WORKER_SESSION_NOT_FOUND"), { statusCode: 404 });
    if (request.method === "GET") return sendJson(response, 200, { checklist: await service.display(await service.read(workerSessionId,url.searchParams.has('planId')?{planId:url.searchParams.get('planId')}:{})), writesAllowed: !preview });
    if (preview) throw Object.assign(new Error("DEVELOPMENT_PREVIEW_READ_ONLY"), { statusCode: 403 });
    if (request.method !== "POST") return sendJson(response, 405, { code: "METHOD_NOT_ALLOWED" });
    const input=await readJson(request);
    const result = ['pause','resume'].includes(input.action)?await service.control(workerSessionId,input,{authenticated:true}):await service.mutate(workerSessionId,input);
    return sendJson(response, 200, { ...result, checklist: await service.display(result.checklist) });
  }).catch(error => sendJson(response, error.statusCode ?? 400, { code: error.code ?? error.message, error: error.message }));
  return true;
}

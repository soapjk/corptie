import { desktopUserIdentity } from './desktopChatCreationHttp.mjs';
import { sessionOwnershipDTO } from './sessionOwnershipDTO.mjs';
import { requireSessionOwner, presentSessionManagement } from './clientSessionOwnershipCommands.mjs';

// Local-user command surface. Provider/Tool Host actors must use their scoped
// protocol handler; passing Session headers cannot impersonate a desktop user.
// Mutations use the logical Session and its routing version.
export function handleSessionOwnershipHttpRequest({ request, response, url, store, projectService, readJson, sendJson }) {
  const root = '/desktop/session-owners';
  const management = /^\/sessions\/([^/]+)\/management$/.exec(url.pathname);
  if (!management && url.pathname !== root && !url.pathname.startsWith(root + '/')) return false;
  void (async () => {
    try {
      desktopUserIdentity(request);
      if (management) {
        const id = decodeURIComponent(management[1]);
        const owner = await requireSessionOwner(store,id,{management:request.method === 'GET'});
        if (request.method === 'GET') { sendJson(response,200,presentSessionManagement(owner)); return; }
        if (request.method !== 'PATCH') throw Object.assign(new Error('METHOD_NOT_ALLOWED'),{statusCode:405});
        const input = await readJson(request);
        const allowed = ['title','titleSessionId','mainAgentId','autoTitleEnabled','coordinationEnabled'];
        if (!input || Object.keys(input).some(key => !allowed.includes(key))) throw Object.assign(new Error('INVALID_SESSION_COMMAND'),{statusCode:400});
        desktopUserIdentity(request);
        const updated = Object.hasOwn(input, 'coordinationEnabled')
          ? await projectService.patchOwnedSessionMode(owner, input)
          : await store.patchOwnedSessionMetadata(id,input,owner.routingVersion);
        sendJson(response,200,sessionOwnershipDTO(updated));
        return;
      }
      const segments = url.pathname.slice(root.length).split('/').filter(Boolean).map(decodeURIComponent);
      const id = segments[0];
      if (!id || segments.length > 2) throw Object.assign(new Error('NOT_FOUND'), { statusCode: 404 });
      if (request.method === 'POST' && segments[1] === 'delete') {
        // Internal ownership administration is not a lifecycle deletion flow.
        throw Object.assign(new Error('SESSION_SAFE_DELETION_REQUIRED'),{code:'SESSION_SAFE_DELETION_REQUIRED',statusCode:409});
      }
      if (request.method === 'GET' && segments.length === 1) {
        const session = await store.getSessionOwnership(id);
        sendJson(response, session ? 200 : 404, { session: sessionOwnershipDTO(session) });
        return;
      }
      if (request.method === 'GET' && segments[1] === 'children') {
        sendJson(response, 200, { sessions: await store.listOwnedSessionChildren(id) });
        return;
      }
      if (request.method === 'PUT' && segments.length === 1) {
        const input = await readJson(request);
        const fields = ['title', 'projectId', 'parentLogicalSessionId', 'lifecycleState', 'expectedRoutingVersion'];
        if (!input || fields.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !fields.includes(key))
          || !Number.isSafeInteger(input.expectedRoutingVersion) || input.expectedRoutingVersion < 1)
          throw Object.assign(new Error('INVALID_SESSION_OWNERSHIP_COMMAND'), { statusCode: 400 });
        // Full replacement avoids a preliminary read/merge and preserves CAS.
        desktopUserIdentity(request);
        sendJson(response, 200, { session: sessionOwnershipDTO(await store.updateSessionOwnership(id, input)) });
        return;
      }
      throw Object.assign(new Error('METHOD_NOT_ALLOWED'), { statusCode: 405 });
    } catch (error) {
      const code = error.code ?? error.message;
      const conflict = /REVISION_CONFLICT|SESSION_PARENT|SESSION_CHILD/.test(code);
      sendJson(response, error.statusCode ?? error.status ?? (conflict ? 409 : 400), { code, error: error.message });
    }
  })();
  return true;
}

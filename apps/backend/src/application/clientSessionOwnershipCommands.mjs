import { executeClientCommand, clientWorkerSessionCommand } from './clientEntityCommands.mjs';
import { deviceError } from './clientDeviceAuthority.mjs';
import { sessionOwnershipDTO } from './sessionOwnershipDTO.mjs';

export async function requireSessionOwner(store, id, { workerOnly = false, ...options } = {}) {
  if (typeof id !== 'string' || !/^(logical|session):\S{1,504}$/.test(id)) throw deviceError('LOGICAL_SESSION_ID_REQUIRED',400);
  const session = await store.getSessionOwnership(id, options);
  if (!session || session.deletedAt || (workerOnly && (session.sessionKind !== 'worker' || session.workerSessionId !== id)))
    throw deviceError('SESSION_NOT_FOUND',404);
  if (session.logicalSessionId !== id || session.sessionPurpose === 'coordinationShadow'
    || (session.sessionKind === 'worker' ? session.workerSessionId !== id : session.workerSessionId != null)) {
    throw deviceError(options.mode ? 'COORDINATION_SESSION_REQUIRED' : 'SESSION_RESOURCE_BINDING_CHANGED',409);
  }
  return session;
}

export function presentSessionManagement(session) {
  const action = (available, reason = null) => ({ available, reason });
  return { schemaVersion:1,logicalSessionId:session.logicalSessionId,routingVersion:session.routingVersion,
    workerSession:{ ...sessionOwnershipDTO(session),projectId:session.projectId,
      title:session.title,priority:session.priority,lifecycleState:session.lifecycleState,
      archived:Boolean(session.archived),mainAgentId:session.mainAgentId,deletionStatus:null },
    agents:JSON.parse(session.managementRolesJson ?? '[]'),priorities:['low','medium','high','urgent'],actions:{ rename:action(true),edit:action(true),
      restart:action(false,'SESSION_RESTART_BINDING_REQUIRED'),archive:action(!session.archived),
      unarchive:action(Boolean(session.archived)),delete:action(Boolean(session.workerSessionId),session.workerSessionId ? null : 'SESSION_DELETION_FLOW_REQUIRED') } };
}

// Capture the route once. The metadata write checks the same routing version.
export async function clientSessionOwnershipCommand(api, identity, id, command, input, revalidate) {
  if (!['update','archive','delete'].includes(command)) throw deviceError('SESSION_COMMAND_UNAVAILABLE',409);
  if (!input || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? '')) throw deviceError('INVALID_REQUEST_ID',400);
  const changesMode = command === 'update' && Object.hasOwn(input, 'coordinationEnabled');
  const owner = await requireSessionOwner(api.store,id, changesMode ? {mode:true} : {});
  if (command === 'delete') {
    if (!owner.workerSessionId) throw deviceError('SESSION_DELETION_FLOW_REQUIRED',409);
    return clientWorkerSessionCommand(api,identity,owner.workerSessionId,'delete',input,revalidate);
  }
  const { requestId, ...rawFields } = input;
  const order = command === 'update' ? ['title','titleSessionId','autoTitleEnabled','coordinationEnabled','priority','mainAgentId'] : ['archived'];
  const fields = Object.fromEntries(order.filter(key => Object.hasOwn(rawFields,key)).map(key => [key,rawFields[key]]));
  const allowed = command === 'update' ? ['title','titleSessionId','priority','mainAgentId','autoTitleEnabled','coordinationEnabled']
    : command === 'archive' ? ['archived'] : ['expectedRoutingVersion'];
  if (!Object.keys(fields).length || Object.keys(rawFields).some(key => !allowed.includes(key))) throw deviceError('INVALID_SESSION_COMMAND',400);
  if (typeof id !== 'string' || !/^(logical|session):.+/.test(id)) throw deviceError('LOGICAL_SESSION_ID_REQUIRED',400);
  return executeClientCommand(api,identity,revalidate,{ kind:`worker_session_${command}`,entityId:owner.logicalSessionId,requestId,fields,uncertainCode:'SESSION_COMMAND_OUTCOME_UNCERTAIN',
    run:async () => {
      if (command === "archive" && owner.workerSessionId) {
        if (typeof fields.archived !== "boolean") throw deviceError("INVALID_SESSION_COMMAND",400);
        if (!api.entityCommands?.setWorkerSessionArchived) throw deviceError("CAPABILITY_UNSUPPORTED",409);
        const { historicalSessionId, logicalSessionId, routingVersion } = owner;
        const result = await api.entityCommands.setWorkerSessionArchived(owner.workerSessionId, fields.archived,
          { historicalSessionId, logicalSessionId, routingVersion });
        return { logicalSessionId, sessionId:historicalSessionId, workerSessionId:owner.workerSessionId, archived:Boolean(result.archived) };
      }
      if (changesMode) {
        if (typeof fields.coordinationEnabled !== 'boolean') throw deviceError('INVALID_SESSION_COMMAND',400);
        if (owner.archived || owner.sessionArchived || owner.sessionDeletedAt || !owner.historicalSessionId
            || (owner.workerSessionId && !owner.isCurrentWorker)) throw deviceError('COORDINATION_SESSION_REQUIRED',409);
        if (owner.sessionKind !== 'worker') throw deviceError('COORDINATION_SESSION_REQUIRED',409);
        if (fields.coordinationEnabled && !owner.coordinationEnabled) {
          if (!api.entityCommands?.assertCoordinationCanEnable) throw deviceError('CAPABILITY_UNSUPPORTED',409);
          await api.entityCommands.assertCoordinationCanEnable({legacy_session_id:owner.historicalSessionId});
        }
      }
      const result = await api.store.patchOwnedSessionMetadata(id,fields,owner.routingVersion);
      return { ...sessionOwnershipDTO(result),sessionId:owner.historicalSessionId };
    } });
}

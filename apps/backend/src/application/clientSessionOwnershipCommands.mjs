import { executeClientCommand, clientTaskCommand } from './clientEntityCommands.mjs';
import { deviceError } from './clientDeviceAuthority.mjs';
import { sessionOwnershipDTO } from './sessionOwnershipDTO.mjs';

export async function requireSessionOwner(store, id, options = {}) {
  if (typeof id !== 'string' || !/^(logical|session):\S{1,504}$/.test(id)) throw deviceError('LOGICAL_SESSION_ID_REQUIRED',400);
  const session = await store.getSessionOwnership(id, options);
  if (!session || session.deletedAt) throw deviceError('SESSION_NOT_FOUND',404);
  if (session.logicalSessionId !== id || (Object.hasOwn(session, 'isCurrentResource') && !session.isCurrentResource)) {
    if (options.historical) throw deviceError('HISTORICAL_SESSION_NOT_FOUND',404);
    throw deviceError(options.mode ? 'COORDINATION_SESSION_REQUIRED' : 'SESSION_RESOURCE_BINDING_CHANGED',409);
  }
  return session;
}

export function presentSessionManagement(session) {
  const action = (available, reason = null) => ({ available, reason });
  return { schemaVersion:1,logicalSessionId:session.logicalSessionId,routingVersion:session.routingVersion,
    task:{ ...sessionOwnershipDTO(session),projectId:session.projectId,
      title:session.title,priority:session.priority,lifecycleState:session.lifecycleState,
      archived:Boolean(session.archived),mainAgentId:session.mainAgentId,deletionStatus:null },
    agents:JSON.parse(session.managementRolesJson ?? '[]'),priorities:['low','medium','high','urgent'],actions:{ rename:action(true),edit:action(true),
      restart:action(false,'SESSION_RESTART_BINDING_REQUIRED'),archive:action(!session.archived),
      unarchive:action(Boolean(session.archived)),delete:action(Boolean(session.taskId),session.taskId ? null : 'SESSION_DELETION_FLOW_REQUIRED') } };
}

// Static SQL accounting: management/resource IDs share the existing owner SELECT.
// Legacy lifecycle and Task-owned mode changes add one owner SELECT to the
// resource service. Its existing Task read rechecks the active worker.
// Owned metadata writes use the captured routingVersion CAS, without another
// identity read. Explicit titleSessionId adds a transactional target UPDATE and
// its existing projection trigger; it does not add a target SELECT.
// These counts are source inspection, not measured end-to-end performance.
// Paired/native commands retain the existing receipt principal and request key.
// Ownership is resolved once; compare-and-swap catches a route change before
// the transactional write. No Task alias is accepted on a mutation.
export async function clientSessionOwnershipCommand(api, identity, id, command, input, revalidate) {
  if (!['update','archive','delete'].includes(command)) throw deviceError('SESSION_COMMAND_UNAVAILABLE',409);
  if (!input || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? '')) throw deviceError('INVALID_REQUEST_ID',400);
  const changesMode = command === 'update' && Object.hasOwn(input, 'coordinationEnabled');
  const owner = await requireSessionOwner(api.store,id, changesMode ? {mode:true} : {});
  if (command === 'delete') {
    if (!owner.taskId) throw deviceError('SESSION_DELETION_FLOW_REQUIRED',409);
    return clientTaskCommand(api,identity,owner.taskId,'delete',input,revalidate);
  }
  const { requestId, ...rawFields } = input;
  const order = command === 'update' ? ['title','titleSessionId','autoTitleEnabled','coordinationEnabled','priority','mainAgentId'] : ['archived'];
  const fields = Object.fromEntries(order.filter(key => Object.hasOwn(rawFields,key)).map(key => [key,rawFields[key]]));
  const allowed = command === 'update' ? ['title','titleSessionId','priority','mainAgentId','autoTitleEnabled','coordinationEnabled']
    : command === 'archive' ? ['archived'] : ['expectedRoutingVersion'];
  if (!Object.keys(fields).length || Object.keys(rawFields).some(key => !allowed.includes(key))) throw deviceError('INVALID_SESSION_COMMAND',400);
  if (typeof id !== 'string' || !/^(logical|session):.+/.test(id)) throw deviceError('LOGICAL_SESSION_ID_REQUIRED',400);
  return executeClientCommand(api,identity,revalidate,{ kind:`task_${command}`,entityId:owner.id,requestId,fields,uncertainCode:'SESSION_COMMAND_OUTCOME_UNCERTAIN',
    run:async () => {
      if (command === "archive" && owner.taskId) {
        if (typeof fields.archived !== "boolean") throw deviceError("INVALID_SESSION_COMMAND",400);
        if (!api.entityCommands?.setTaskArchived) throw deviceError("CAPABILITY_UNSUPPORTED",409);
        const { historicalSessionId, logicalSessionId, routingVersion } = owner;
        const result = await api.entityCommands.setTaskArchived(owner.taskId, fields.archived,
          { historicalSessionId, logicalSessionId, routingVersion });
        return { logicalSessionId, sessionId:historicalSessionId, taskId:owner.taskId, archived:Boolean(result.archived) };
      }
      if (changesMode) {
        if (typeof fields.coordinationEnabled !== 'boolean') throw deviceError('INVALID_SESSION_COMMAND',400);
        if (owner.archived || owner.sessionArchived || owner.sessionDeletedAt || !owner.historicalSessionId
            || (owner.taskId && !owner.isCurrentWorker)) throw deviceError('COORDINATION_SESSION_REQUIRED',409);
        // Match sessionOwnerLifecycleSQL: before ownership cutover, the current
        // worker still reads its mode from the Task. Never update both records.
        if (owner.modeTaskId) {
          if (owner.modeTaskId !== owner.taskId || Object.keys(fields).length !== 1) throw deviceError('INVALID_SESSION_COMMAND',400);
          if (!api.entityCommands?.updateTask) throw deviceError('CAPABILITY_UNSUPPORTED',409);
          const task = await api.entityCommands.updateTask(owner.taskId,fields,
            {id:owner.taskId,current_session_id:owner.historicalSessionId});
          return {logicalSessionId:owner.logicalSessionId,sessionId:owner.historicalSessionId,taskId:task.id,
            coordinationEnabled:task.coordination_enabled === 1,resourceVersion:task.resource_version};
        }
        if (owner.sessionKind !== 'worker') throw deviceError('COORDINATION_SESSION_REQUIRED',409);
        if (fields.coordinationEnabled && !owner.coordinationEnabled) {
          if (!api.entityCommands?.assertCoordinationCanEnable) throw deviceError('CAPABILITY_UNSUPPORTED',409);
          await api.entityCommands.assertCoordinationCanEnable({current_session_id:owner.historicalSessionId});
        }
      }
      const result = await api.store.patchOwnedSessionMetadata(id,fields,owner.routingVersion);
      return { ...sessionOwnershipDTO(result),sessionId:owner.historicalSessionId };
    } });
}

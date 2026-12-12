import { executeClientCommand, clientTaskCommand } from './clientEntityCommands.mjs';
import { deviceError } from './clientDeviceAuthority.mjs';
import { sessionOwnershipDTO } from './sessionOwnershipDTO.mjs';

export async function requireSessionOwner(store, id, options = {}) {
  if (typeof id !== 'string' || !/^(logical|session):.+/.test(id)) throw deviceError('LOGICAL_SESSION_ID_REQUIRED',400);
  const session = await store.getSessionOwnership(id, options);
  if (!session || (session.deletedAt && !options.deletion)) throw deviceError('SESSION_NOT_FOUND',404);
  // Only the repository may assert a live resource binding. An arbitrary
  // product ID, historical alias or request field is never sufficient.
  const workResourceId = Object.hasOwn(session,'workResourceId') ? session.workResourceId : session.taskId;
  if (workResourceId && session.sessionKind && session.sessionKind !== 'worker')
    throw deviceError('SESSION_RESOURCE_SCOPE_MISMATCH',403);
  return {...session,workResourceId,parentResourceId:session.parentResourceId ?? session.parentTaskId};
}

export async function withSessionParent(store,input) {
  if (!input || !Object.hasOwn(input,'parentLogicalSessionId')) return input;
  const {parentLogicalSessionId,...rest}=input;
  if (Object.hasOwn(rest,'parentTaskId')) throw deviceError('SESSION_PARENT_SCOPE_MISMATCH',403);
  if (parentLogicalSessionId == null) return rest;
  const parent=await requireSessionOwner(store,parentLogicalSessionId);
  if (!parent.workResourceId || parent.sessionKind!=='worker' || parent.projectId!==input.projectId || parent.archived || parent.deletionStatus)
    throw deviceError('SESSION_PARENT_SCOPE_MISMATCH',403);
  return {...rest,parentTaskId:parent.workResourceId};
}

export function presentSessionManagement(session) {
  const resource = Object.hasOwn(session,'workResourceId') ? session.workResourceId : session.taskId;
  const deleting = session.deletionStatus === 'deleting';
  const action = (available, reason = null) => ({ available, reason });
  return { schemaVersion:1,logicalSessionId:session.logicalSessionId,routingVersion:session.routingVersion,
    task:{ ...sessionOwnershipDTO(session),projectId:session.projectId,
      title:session.title,priority:session.priority,lifecycleState:session.lifecycleState,
      archived:Boolean(session.archived),mainAgentId:session.mainAgentId,deletionStatus:session.deletionStatus ?? null },
    agents:JSON.parse(session.managementRolesJson ?? '[]'),priorities:['low','medium','high','urgent'],actions:{ rename:action(!deleting),edit:action(!deleting),
      restart:action(Boolean(resource && session.currentSessionId && !deleting && !session.archived)),archive:action(!deleting && !session.archived),
      unarchive:action(!deleting && Boolean(session.archived)),delete:action(!deleting && Boolean(resource),resource ? null : 'SESSION_DELETION_FLOW_REQUIRED') } };
}

// Static SQL accounting: management/resource IDs share the existing owner SELECT.
// Paired deletion inspection/claim replaces the preliminary getTask read
// with getSessionOwnership. Fresh commands retain the in-flight getTask check.
// Desktop resource actions add one owner SELECT. Metadata writes use the
// captured routingVersion CAS, then return the refreshed owner. Explicit titleSessionId adds a transactional target UPDATE and
// its existing projection trigger; it does not add a target SELECT.
// These counts are source inspection, not measured end-to-end performance.
// Paired/native commands retain the existing receipt principal and request key.
// Ownership is resolved once; compare-and-swap catches a route change before
// the transactional write. No Task alias is accepted on a mutation.
export async function clientSessionOwnershipCommand(api, identity, id, command, input, revalidate) {
  if (!['update','archive','delete','restart'].includes(command)) throw deviceError('SESSION_COMMAND_UNAVAILABLE',409);
  if (!input || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? '')) throw deviceError('INVALID_REQUEST_ID',400);
  const owner = await requireSessionOwner(api.store,id,{deletion:command==='delete'});
  if (command === 'delete' || command === 'restart' || (command==='archive' && owner.workResourceId)) {
    if (!owner.workResourceId) throw deviceError('SESSION_DELETION_FLOW_REQUIRED',409);
    const receipt=await clientTaskCommand(api,identity,owner.workResourceId,command,input,revalidate,owner);
    return {...receipt,logicalSessionId:id};
  }
  if (owner.deletionStatus) throw deviceError('SESSION_RESOURCE_BUSY',409);
  const { requestId, ...rawFields } = input;
  const order = command === 'update' ? ['title','titleSessionId','autoTitleEnabled','coordinationEnabled','priority','mainAgentId','lifecycleState'] : ['archived'];
  const fields = Object.fromEntries(order.filter(key => Object.hasOwn(rawFields,key)).map(key => [key,rawFields[key]]));
  const allowed = command === 'update' ? ['title','titleSessionId','priority','lifecycleState','mainAgentId','autoTitleEnabled','coordinationEnabled']
    : command === 'archive' ? ['archived'] : ['expectedRoutingVersion'];
  if (!Object.keys(fields).length || Object.keys(rawFields).some(key => !allowed.includes(key))) throw deviceError('INVALID_SESSION_COMMAND',400);
  return executeClientCommand(api,identity,revalidate,{ kind:`task_${command}`,entityId:owner.id,requestId,fields,uncertainCode:'SESSION_COMMAND_OUTCOME_UNCERTAIN',
    run:async () => {
      const result = await api.store.patchOwnedSessionMetadata(id,fields,owner.routingVersion);
      return { ...sessionOwnershipDTO(result),sessionId:owner.historicalSessionId };
    } });
}

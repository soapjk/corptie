import { z } from 'zod'
import { id } from '../client/session'
import type { Host, Session } from '../bridge/api'
import type { Connection } from './connection'
import { sessionPath } from './host'

const binding = z.strictObject({logicalSessionId:id, resolvedSessionId:id, routingVersion:z.int().nonnegative()})
const identity = z.strictObject({referenceId:id,updatedAt:z.string().min(1).max(80)})
const target = z.enum(['project','workerSession','session','agent'])
const type = z.enum([...target.options,'localFile','webURL'])
const reference = z.object({...identity.shape,ownerSessionId:id,targetType:type,targetId:id.nullish(),status:id,
  enabled:z.boolean(),displayName:z.string().max(4096)})
const provider = z.object({id,name:z.string().max(512),available:z.boolean()})
const snapshot = z.object({schemaVersion:z.literal(1),sessionId:id,resolvedSessionId:id,
  environment:z.object({logicalSessionId:id,routingVersion:z.int().nonnegative(),provider:id.nullish()}),
  sections:z.object({references:z.array(reference).optional().catch(undefined),
    providers:z.array(provider).optional().catch(undefined)})})
const mutation = {before:binding,requestId:z.uuid(),confirmed:z.literal(true)}
const webURL = z.string().trim().max(4096).refine(value=>{
  try {
    const link = new URL(value)
    return ['http:','https:'].includes(link.protocol) && !link.username && !link.password
  } catch { return false }
})
export const contextOperation = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('read')}),
  z.strictObject({op:z.literal('add'),...mutation,targetType:target,targetId:id}),
  z.strictObject({op:z.literal('web'),...mutation,address:webURL}),
  z.strictObject({op:z.literal('file'),...mutation,replace:identity.optional()}),
  z.strictObject({op:z.literal('toggle'),...mutation,item:identity,enabled:z.boolean()}),
  z.strictObject({op:z.literal('remove'),...mutation,item:identity}),
  z.strictObject({op:z.literal('refresh'),...mutation,item:identity}),
  z.strictObject({op:z.literal('provider'),...mutation,providerId:id,from:id})
])
export type ContextOperation = z.infer<typeof contextOperation>
function check(value:unknown):asserts value { if (!value) throw Error('TARGET_CHANGED') }
const response = z.object({requestId:id,kind:z.string(),status:id,errorCode:id.nullish(),inspectorResult:z.unknown()})
const transition = z.discriminatedUnion('status',[
  z.object({status:z.literal('waitingForTurn'),toProviderId:id}),
  z.object({status:z.literal('committed'),toolHostStatus:z.string().optional(),logicalSession:z.object({
    logicalSessionId:id,routingVersion:z.int(),activeBinding:z.object({providerId:id})})})
])

export async function contextAction(api:Pick<Connection,'call'>,host:Host,key:string,input:ContextOperation,
  current:()=> (Session & {archived:boolean}) | undefined,pick:()=>Promise<string|undefined>) {
  const path = sessionPath(key)+'inspector'
  const row = current()
  const owner = row?.logicalSessionId
  function valid() {
    const live = current()
    check(host.online && !host.demo && !host.readOnly && host.inspectorWrite && live && row && owner &&
      key === row.id && live.id === key && !live.archived && live.logicalSessionId === owner &&
      live.workerSessionId === row.workerSessionId && live.projectId === row.projectId &&
      !live.shadowOwnerSessionId && live.sessionPurpose !== 'coordinationShadow')
  }
  valid()
  let file:string|undefined
  if (input.op === 'file') {
    if (!host.local) throw Error('CAPABILITY_UNSUPPORTED')
    file = await pick()
    if (!file) return {kind:'cancelled'} as const
    valid()
  }
  const data = snapshot.parse(await api.call(path))
  valid()
  const {logicalSessionId,routingVersion,provider:active} = data.environment
  const {resolvedSessionId,sections:{references,providers}} = data
  check(data.sessionId === key && logicalSessionId === owner &&
    (resolvedSessionId === key || owner === key) &&
    (!references || references.every(r => r.ownerSessionId === resolvedSessionId)))
  const before = {logicalSessionId,routingVersion,resolvedSessionId}
  if (input.op === 'read') return {kind:'context',before,references,providers,active,local:!!host.local} as const
  check(input.before.logicalSessionId === owner && input.before.resolvedSessionId === resolvedSessionId &&
    input.before.routingVersion === routingVersion)
  const existing = (item:z.infer<typeof identity>) => {
    const found = references?.find(r=>r.referenceId === item.referenceId)
    check(found && found.updatedAt === item.updatedAt)
    return found
  }
  let action:string, fields:Record<string,unknown>
  if (input.op === 'provider') {
    check(input.from === active && input.providerId !== active && providers?.some(p=>p.id === input.providerId && p.available))
    action = 'provider.switch'
    fields = {providerId:input.providerId,expectedRoutingVersion:routingVersion,confirmed:true}
  } else {
    check(references)
    switch (input.op) {
      case 'add':
        if (input.targetType === 'session' || input.targetType === 'workerSession')
          check(input.targetId !== owner && input.targetId !== resolvedSessionId)
        action = 'reference.create'
        fields = {targetType:input.targetType,targetId:input.targetId}
        break
      case 'web':
        action = 'reference.create'
        fields = {targetType:'webURL',locator:input.address}
        break
      case 'file':
        if (input.replace) check(existing(input.replace).targetType === 'localFile')
        action = input.replace ? 'reference.update' : 'reference.create'
        fields = {...(input.replace ? {id:input.replace.referenceId} : {targetType:'localFile'}),locator:file}
        break
      case 'toggle':
        check(existing(input.item).enabled !== input.enabled)
        action = 'reference.update'
        fields = {id:input.item.referenceId,enabled:input.enabled}
        break
      case 'refresh':
        check(['webURL','localFile'].includes(existing(input.item).targetType))
        action = 'reference.refresh'
        fields = {id:input.item.referenceId}
        break
      case 'remove':
        action = 'reference.delete'
        fields = {id:existing(input.item).referenceId}
        break
    }
  }
  const requestId = input.requestId
  valid()
  const raw = await api.call(path+'/commands',{requestId,action,fields}).catch(async e=>{
    if (!/TIMEOUT|ECONNRESET|INVALID_RESPONSE|UNCERTAIN|CONNECTION_FAILED|socket hang up/i.test(String(e))) throw e
    valid()
    return api.call('commands/'+requestId).catch(()=>undefined)
  })
  valid()
  const parsed = response.safeParse(raw)
  if (!parsed.success) throw Error('INSPECTOR_OUTCOME_UNCERTAIN')
  const receipt = parsed.data
  check(receipt.requestId === requestId && receipt.kind === 'inspector:'+action)
  if (receipt.status === 'rejected') throw Error(receipt.errorCode || 'REQUEST_DENIED')
  if (receipt.status !== 'completed') throw Error('INSPECTOR_OUTCOME_UNCERTAIN')
  if (input.op === 'provider') {
    const result = transition.safeParse(receipt.inspectorResult)
    if (!result.success) throw Error('INSPECTOR_OUTCOME_UNCERTAIN')
    if (result.data.status === 'waitingForTurn') {
      check(result.data.toProviderId === input.providerId)
      return {kind:'waiting'} as const
    }
    const updated = result.data.logicalSession
    check(updated.logicalSessionId === logicalSessionId && updated.routingVersion > routingVersion &&
      updated.activeBinding.providerId === input.providerId)
    return {kind:'switched',ready:result.data.toolHostStatus === 'ready'} as const
  }
  return {kind:'changed'} as const
}
export type ContextResult = Awaited<ReturnType<typeof contextAction>>

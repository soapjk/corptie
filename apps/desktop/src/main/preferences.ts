import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { roleAvatar } from '../bridge/roleAvatar'
import { roleName } from '../bridge/roleName'
import { id } from '../client/session'
import type { Connection } from './connection'
import type { Host } from '../bridge/api'
import { sessionPath } from './host'

const named = z.object({ id, name: z.string() })
const enabled = named.extend({ enabled: z.boolean() })
const avatarReference = z.string().refine(value=>!!roleAvatar(value))
const roleFields = {
  avatarReference:avatarReference.optional(),
  name: z.string().regex(roleName),
  description: z.string().max(8192), systemPrompt: z.string().max(65536), skillIds: z.array(id).max(1024)
}
const role = named.extend({ avatarReference:avatarReference.optional().catch(undefined), description: z.string().nullish().transform(s => s ?? ''),
  systemPrompt: z.string().nullish().transform(s => s ?? ''), updatedAt: id, skillIds: z.array(id), mcpIds: z.array(id) })
const proxyField = z.string().max(2048).optional()
const proxy = z.strictObject({ id: z.enum(['codex','choiceParser','pty']), enabled: z.boolean(), revision: id,
  httpProxy: proxyField, httpsProxy: proxyField, allProxy: proxyField, noProxy: proxyField })
const pairing = z.object({assignmentId:id.nullable(),bindings:z.array(z.object({id,verifiedAt:id})).max(1024),
  rotation:z.enum(['managed','external']).optional(),
  needsSetup:z.boolean(),connectionFailed:z.literal(true).optional(),revision:z.hash('sha256')})
const bot = enabled.extend({ pairing:pairing.optional(), running: z.boolean(), connected: z.boolean() })
const gatewayFolders=z.object({revision:z.hash('sha256'),paths:z.array(z.string().min(1).max(32767))})
const gateway = z.object({ folders:gatewayFolders.optional(),bots: z.array(bot), trustedWorkspaceCount: z.int().nonnegative() })
const ownerFields = {ownerType:z.enum(['global','agent','project','workerSession']),ownerId:id}
const kind = z.enum(['fact','lesson','procedure','preference','feedback','dev_experience','episodic'])
const history = z.object({id,version:z.int().positive(),history:z.array(z.object({
  id,action:id,createdAt:z.string(),previousContent:z.string().optional(),canUndoMerge:z.literal(true).optional()
})).max(200)})
const memory = z.object({ items: z.array(z.object({ id, ownerType: z.string(), content: z.string(),
  kind: z.string(), revoked:z.literal(true).optional(), ownerId:id.optional(), trustLevel:id.nullish(), sourceType:id.nullish(), version: z.int().positive(), reviewable: z.boolean() })).max(50), nextCursor: z.string().nullable() })

const text = z.string().max(512)
const permissions = z.strictObject({ sandbox: z.enum(['read-only','workspace-write','danger-full-access']),
  approvalPolicy: z.enum(['on-request','ask-risky','on-failure','never']) })
const selection = z.strictObject({ providerId: text.nullish(), model: text.nullish(), reasoningLevel: text.nullish(),
  serviceTier: z.enum(['default','priority','fast']).optional() })
const scene = z.enum(['chat','childTask','shadow','projectChat','temporaryProcessing'])
const creation = z.strictObject({ revision: id, permissions, permissionOverrides: z.partialRecord(
  z.enum(['chat','task','childTask','projectChat','temporaryProcessing']), permissions),
  value: selection.extend({ scenes: z.partialRecord(scene, selection).optional() }) })
const target = { serverId: id, readOnly: z.boolean() }
const creationReply = z.object({ ...target, ...creation.shape, schemaVersion: z.literal(2), defaultProviderId: text.nullish(),
  selectedProviderId: text.nullish(), modelError: text.nullish(),
  providers: z.array(named.extend({ available: z.boolean(), supportsPermissions: z.boolean(), supportsReasoning: z.boolean(),
    supportsBackground: z.boolean(), supportsModels: z.boolean(), supportsServiceTier: z.boolean() })),
  models: z.array(named.extend({ id: text, reasoningLevels: z.array(text), serviceTiers: z.array(named) })) })
const budget = z.strictObject({ enabled: z.boolean(), limit: z.int().min(1).max(100) })
const budgetReply = z.object({ ...target, ...budget.shape })
const background = z.strictObject({ mode: z.enum(['default','provider','api']), providerId: text, model: text, reasoning: text,
  baseURL: z.string().max(2048) })
const backgroundReply = z.object({ ...target, revision: id, canEditAPI: z.boolean(), refreshFailed: z.boolean().optional(),
  value: z.object({ ...background.shape, hasApiKey: z.boolean() }) })

const engineField = z.enum(['programId','accountId','sourceId'])
const options = named.extend({
  controlled:z.boolean(), programId:id.nullable(), accountId:id.nullable(), sourceId:id.nullable(),
  programs:z.array(z.object({ id, path:z.string().max(4096), version:z.string().nullish(), state:z.string(),
    effective:z.boolean(), recommended:z.boolean(), selected:z.boolean() })),
  accounts:z.array(named.extend({ current:z.boolean(), selectable:z.boolean() })),
  sources:z.array(named.extend({ available:z.boolean(), selected:z.boolean() }))
})
const engineOptions = z.object({ serverId:id, engines:z.array(options), pickedProgramId:id.optional() })
const quotaWindow = z.object({ usedPercent:z.number().nullish(), windowDurationMins:z.number().nullish() }).nullish()
const limits = z.object({ primary:quotaWindow, secondary:quotaWindow, limitName:z.string().nullish() })
const groupQuota = named.extend({state:z.enum(['available','noAccounts','failed','unsupported']),accounts:z.array(
  named.extend({current:z.boolean(), state:z.string(), usage:z.object({available:z.boolean(), rateLimits:limits.nullish(),
    rateLimitsByLimitId:z.record(z.string(),limits).nullish()}).nullish(),
    period:z.object({remaining:z.number().nullish(),total:z.number().nullish()}).nullish()})
)})
const kindOfPackage=z.enum(['skill','mcp'])
const credentialKey=z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const credentialFields=z.object({transport:z.enum(['stdio','http','sse']),names:z.array(credentialKey).max(16),
  origin:z.string().max(2048).optional()})
const credentialInputs=z.array(z.strictObject({name:credentialKey,value:z.string().min(1).max(16384)
  .regex(/^[^\x00-\x1f\x7f]+$/)})).max(16)
const mcpSource=z.union([
  z.strictObject({transport:z.literal('stdio'),args:z.array(z.string().max(2048).regex(/^[^\x00-\x1f]*$/)).max(32)}),
  z.strictObject({transport:z.enum(['http','sse']),url:z.string().trim().min(1).max(2048)})
])
const installation=z.object({
  id,kind:kindOfPackage,token:z.uuid(),name:z.string().max(512),removable:z.boolean(),
  roles:z.array(z.string().max(512)).max(30),roleCount:z.int().nonnegative(),activeSessions:z.int().nonnegative(),
  managedCopies:z.int().nonnegative(),credentialCount:z.int().nonnegative(),
  server:z.object({builtin:z.boolean(),credentials:credentialFields.optional(),version:z.int().nonnegative(),toolCount:z.int().nonnegative(),
    status:z.enum(['available','unavailable','authentication_required','unknown']),checkedAt:id.nullable()}).optional(),
  versions:z.array(z.object({revision:z.int().positive(),hash:z.hash('sha256'),retainedAt:id,usesCredentials:z.boolean()})).max(10),
  events:z.array(z.object({stage:z.enum(['tools-list','tool-call']),status:z.enum(['success','failed']),createdAt:id})).max(12)
})
const maintenance=z.object({id,kind:kindOfPackage,token:z.uuid(),operation:z.enum(['check','rollback','remove']),
  available:z.boolean().optional(),cleanupPending:z.boolean().optional()})
const packageScan=z.object({kind:kindOfPackage,token:z.uuid(),candidates:z.array(z.object({
  index:z.int().nonnegative(),name:id,location:z.string().max(4096).optional(),
  transport:z.enum(['stdio','http','sse']).optional(),requiresConfiguration:z.boolean().optional()
})).min(1).max(500)})
const packagePreview=z.object({kind:kindOfPackage,fields:credentialFields.optional(),token:z.uuid(),index:z.int().nonnegative(),name:id,hash:z.hash('sha256'),update:z.boolean()})
const formType=z.enum(['agent','project','workerSession'])
const draftFields=z.union([z.strictObject({name:z.string().max(100)}),z.strictObject({title:z.string().max(512)}),
  z.strictObject({name:z.string().max(100),description:z.string().max(8192),systemPrompt:z.string().max(65536)})])
const draftResult=z.object({requestId:z.uuid(),formType,fields:draftFields})
const botOptions=z.object({revision:z.hash('sha256'),profiles:z.array(z.object({
  name:z.string().min(1).max(512),brand:z.enum(['feishu','lark']),revision:z.hash('sha256')
}))})
const botCode=z.object({id,code:z.string().regex(/^\d{6}$/),expiresAt:z.iso.datetime()})

export const preferenceAction = z.discriminatedUnion('op', [
  z.strictObject({ op:z.literal('engineOptions'), id }),
  z.strictObject({ op:z.literal('pickProgram'), id }),
  z.strictObject({ op:z.literal('quota'), id, refresh:z.boolean() }),
  z.strictObject({ op:z.literal('chooseEngine'), id, field:engineField, before:id.nullable(), value:id, confirmed:z.literal(true) }),
  z.strictObject({ op: z.literal('deleteRole'), id, expectedUpdatedAt:id, confirmed:z.literal(true) }),
  z.strictObject({ op: z.literal('memoryJobs') }),
  z.strictObject({ op: z.literal('role'), id }),
  z.strictObject({ op: z.literal('newRole'), ...roleFields }),
  z.strictObject({ op: z.literal('saveRole'), ...roleFields, id, expectedUpdatedAt: id, expectedSkillIds: z.array(id).max(1024) }),
  z.strictObject({ op: z.literal('mcps') }),
  z.strictObject({ op: z.literal('mcp'), id, enabled: z.boolean(), roleId: id.optional() }),
  z.strictObject({op:z.literal('localAssistant'),requestId:z.uuid(),content:z.string().trim().min(1).max(4000)}),
  z.strictObject({op:z.literal('packageInspect'),kind:kindOfPackage,id}),
  z.strictObject({op:z.literal('packageMaintain'),kind:kindOfPackage,id,token:z.uuid(),confirmed:z.literal(true),
    operation:z.enum(['check','rollback','remove']),targetRevision:z.int().positive().nullable()}),
  z.strictObject({op:z.literal('packageScan'),kind:kindOfPackage}),
  z.strictObject({op:z.literal('packagePreview'),token:z.uuid(),index:z.int().min(0).max(499)}),
  z.strictObject({op:z.literal('packageInstall'),kind:kindOfPackage,token:z.uuid(),confirmed:z.literal(true),credentials:credentialInputs.min(1).optional()}),
  z.strictObject({op:z.literal('mcpRegister'),name:z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/),
    requestId:z.uuid(),source:mcpSource,credentials:credentialInputs,confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('mcpCredentials'),id,token:z.uuid(),credentials:credentialInputs.min(1),confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('botCredentials'),id,revision:z.hash('sha256'),confirmed:z.literal(true),
    appSecret:z.string().regex(/^[^\s\x00-\x1f\x7f]{1,1024}$/u)}),
  z.strictObject({op:z.literal('formDraft'),requestId:z.uuid(),formType,prompt:z.string().trim().min(1).max(4000),currentValues:draftFields}),
  z.strictObject({op:z.literal('cancelDraft'),requestId:z.uuid()}),
  z.strictObject({op:z.literal('addGatewayFolder'),revision:z.hash('sha256')}),
  z.strictObject({op:z.literal('removeGatewayFolder'),revision:z.hash('sha256'),index:z.int().nonnegative(),confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('botOptions')}),
  z.strictObject({op:z.literal('botCreate'),confirmed:z.literal(true),revision:z.hash('sha256'),
    source:z.discriminatedUnion('kind',[
      z.strictObject({kind:z.literal('profile'),revision:z.hash('sha256')}),
      z.strictObject({kind:z.literal('credentials'),brand:z.enum(['feishu','lark']),
        appId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),appSecret:z.string().regex(/^[^\s\x00-\x1f\x7f]{1,1024}$/u)})
    ])}),
  z.strictObject({op:z.literal('botBinding'),id,revision:z.hash('sha256'),operation:z.enum(['pair','release','unbind']),
    target:id.nullable(),confirmed:z.literal(true)}),
  z.strictObject({ op: z.literal('gateway') }),
  z.strictObject({ op: z.literal('bot'), id, enabled: z.boolean() }),
  z.strictObject({ op: z.literal('proxy') }),
  z.strictObject({ op: z.literal('saveProxy'), profile: proxy }),
  z.strictObject({op:z.literal('mergeMemory'), confirmed:z.literal(true), requestId:z.uuid(),
    content:z.string().trim().min(1).max(32768),sources:z.array(z.strictObject({id,expectedVersion:z.int().positive()})).min(2).max(20)}),
  z.strictObject({op:z.literal('undoMerge'),id,auditId:id,expectedVersion:z.int().positive(),confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('restoreMemory'),id,expectedVersion:z.int().positive(),confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('memoryHistory'),id,expectedVersion:z.int().positive()}),
  z.strictObject({op:z.literal('rollbackMemory'),id,auditId:id,confirmed:z.literal(true),expectedVersion:z.int().positive()}),
  z.strictObject({op:z.literal('newMemory'), ...ownerFields, kind, sourceSessionId:id.optional(),
    content:z.string().trim().min(1).max(32768),requestId:z.uuid()}),
  z.strictObject({ op: z.literal('memory'), status: z.enum(['active','candidate','revoked']),
    owner:z.strictObject(ownerFields).optional(),kind:kind.or(z.literal('skill')).optional(),trustLevel:z.enum(['trusted','untrusted']).optional(),
    query: z.string().max(256), cursor: z.string().min(1).max(2048).optional(), roleId: id.optional() }),
  z.strictObject({ op: z.literal('review'), id, expectedVersion: z.int().positive(), action: z.enum(['confirm','reject','revoke']) }),
  z.strictObject({ op: z.literal('edit'), id, expectedVersion: z.int().positive(), content: z.string().trim().min(1).max(32768) }),
  z.strictObject({ op: z.literal('creation'), providerId: text.optional() }),
  z.strictObject({ op: z.literal('saveCreation'), ...creation.shape }),
  z.strictObject({ op: z.literal('budget') }),
  z.strictObject({ op: z.literal('saveBudget'), ...budget.shape, before: budget }),
  z.strictObject({ op: z.literal('foundation') }),
  z.strictObject({ op: z.literal('saveFoundation'), revision: id, value: background, apiKey: z.string().max(8192).optional() }),
  z.strictObject({ op: z.literal('engine'), id, enabled: z.boolean() })
])
export type PreferenceAction = z.infer<typeof preferenceAction>
export type RoleSettings = z.infer<typeof role>
export type ProxySettings = z.infer<typeof proxy>
export type CreationDefaults = z.infer<typeof creationReply>
export type BudgetDefaults = z.infer<typeof budgetReply>
export type FoundationDefaults = z.infer<typeof backgroundReply>
export type PreferenceReply = {
  options?:z.infer<typeof options>; pickedProgramId?:string; waiting?:boolean; quota?:z.infer<typeof groupQuota>
  audit?:z.infer<typeof history>
  jobs?: { id:string; status:string; updatedAt:string }[]
  creation?: CreationDefaults; budget?: BudgetDefaults; foundation?: FoundationDefaults
  botOptions?:z.infer<typeof botOptions>
  needsAuth?:boolean; cleanupPending?:boolean
  answer?:string
  installation?:z.infer<typeof installation>; maintenance?:z.infer<typeof maintenance>
  scan?:z.infer<typeof packageScan>; preview?:z.infer<typeof packagePreview>; draft?:z.infer<typeof draftResult>; pairing?:z.infer<typeof botCode>
  role?: RoleSettings; mcps?: z.infer<typeof enabled>[]; gateway?: z.infer<typeof gateway>
  proxy?: ProxySettings[]; memory?: z.infer<typeof memory>; saved?: string
}

const enc = encodeURIComponent
const saved = z.object({ id })
function confirm(actual: string, expected: string) {
  if (actual !== expected) throw Error('TARGET_CHANGED')
  return { saved: actual }
}

// Workspace access is limited to the engine settings exposed by the host relay.
export async function preferences(api: Pick<Connection,'call'|'serverID'|'put'>, host: Host, scope: string,
  delegated: boolean, input: PreferenceAction, workspaceID?: string, pick?:()=>Promise<string|undefined>): Promise<PreferenceReply> {
  if (host.scope !== scope) throw Error('TARGET_CHANGED')
  const extendedMemory = input.op === 'memoryHistory' || input.op === 'rollbackMemory' || input.op === 'newMemory' ||
    input.op === 'mergeMemory' || input.op === 'undoMerge' || input.op === 'restoreMemory' ||
    (input.op === 'memory' && (input.owner || input.kind || input.trustLevel || input.status === 'revoked'))
  if (['localAssistant','packageInspect','packageMaintain','packageScan','packagePreview','packageInstall','formDraft','cancelDraft','botBinding','botOptions','botCreate','botCredentials','mcpRegister','mcpCredentials','addGatewayFolder','removeGatewayFolder'].includes(input.op) &&
      (!host.local || delegated || !host.controlWrite || !host.controls)) throw Error('CAPABILITY_UNSUPPORTED')
  if (extendedMemory && (!host.local || delegated)) throw Error('CAPABILITY_UNSUPPORTED')
  const serverId = delegated ? workspaceID : api.serverID
  const engine = ['engineOptions','quota','chooseEngine','pickProgram','engine','creation','saveCreation','budget','saveBudget','foundation','saveFoundation'].includes(input.op)
  const reading = ['creation','budget','foundation','engineOptions'].includes(input.op) || (input.op==='quota' && !input.refresh)
  if ((delegated && (!engine || !workspaceID)) || host.demo || (host.readOnly && !reading) || !host.online)
    throw Error('CAPABILITY_UNSUPPORTED')
  if (engine && !serverId) throw Error('TARGET_CHANGED')
  function checked<T extends { serverId: string }>(row: T) {
    if (row.serverId !== serverId) throw Error('TARGET_CHANGED')
    return row
  }
  async function send<T>(path: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    return z.object({ schemaVersion: z.literal(1), value: schema }).parse(await api.call('settings/' + path, body)).value
  }
  switch (input.op) {
    case 'localAssistant': {
      const {requestId,content}=input
      const answer=await send('local/assistant',z.object({requestId:z.literal(requestId),
        text:z.string().min(1).max(16000)}),{requestId,content})
      return {answer:answer.text}
    }
    case 'packageInspect': {
      const item=await send('local/inspect',installation,{kind:input.kind,id:input.id})
      if(item.kind!==input.kind || item.id!==input.id || (input.kind==='mcp')!==!!item.server) throw Error('TARGET_CHANGED')
      return {installation:item}
    }
    case 'packageMaintain': {
      const {op,...fields}=input
      if ((input.operation==='rollback')!==(input.targetRevision!==null) ||
          (input.kind==='skill' && input.operation!=='remove')) throw Error('INVALID_INPUT')
      const result=await send('local/maintain',maintenance,fields)
      if (result.token!==input.token || result.kind!==input.kind || result.id!==input.id ||
          result.operation!==input.operation) throw Error('TARGET_CHANGED')
      return {maintenance:result}
    }
    case 'packageScan': {
      if (!pick) throw Error('CAPABILITY_UNSUPPORTED')
      const source=await pick()
      if (!source) return {}
      if (!host.online || host.readOnly || !host.controlWrite || serverId!==api.serverID) throw Error('TARGET_CHANGED')
      const scan=await send('local/scan',packageScan,{source,kind:input.kind})
      if (scan.kind!==input.kind || scan.candidates.some((c,i)=>c.index!==i)) throw Error('TARGET_CHANGED')
      return {scan}
    }
    case 'packagePreview': {
      const preview=await send('local/preview',packagePreview,{token:input.token,index:input.index})
      if (preview.index!==input.index) throw Error('TARGET_CHANGED')
      return {preview}
    }
    case 'packageInstall': {
      if(input.kind==='skill' && input.credentials)throw Error('INVALID_INPUT')
      const {op,...fields}=input
      const result=await send('local/install',z.object({id,kind:z.literal(input.kind),token:z.literal(input.token)}),fields)
      return {saved:result.id}
    }
    case 'mcpRegister': {
      const {op,source,...fields}=input
      let command:string|undefined
      if(source.transport==='stdio') {
        if(!pick)throw Error('CAPABILITY_UNSUPPORTED')
        command=await pick()
        if(!command)return {}
        if(!/^[a-z]:[\\/].+\.exe$/i.test(command) || /[\x00-\x1f:]/.test(command.slice(2)) ||
            !host.online || !host.local || host.scope!==scope || host.readOnly || !host.controlWrite ||
            !host.controls || !serverId || serverId!==api.serverID) throw Error('TARGET_CHANGED')
      }
      const reply=await send('local/mcp-register',saved.extend({requestId:z.literal(input.requestId),needsAuth:z.boolean()}),
        {...fields,source:command?{...source,command}:source})
      return {saved:reply.id,needsAuth:reply.needsAuth}
    }
    case 'mcpCredentials': {
      const {op,...fields}=input
      return confirm((await send('local/mcp-credentials',saved.extend({token:z.literal(input.token)}),fields)).id,input.id)
    }
    case 'botCredentials': {
      const {op,...fields}=input
      const result=await send('local/bot-credentials',saved.extend({cleanupPending:z.boolean()}),fields)
      return {...confirm(result.id,input.id),cleanupPending:result.cleanupPending}
    }
    case 'formDraft': {
      const {op,...fields}=input
      const draft=await send('local/form',draftResult,fields)
      if (draft.requestId!==input.requestId || draft.formType!==input.formType ||
          Object.keys(draft.fields).sort().join()!==Object.keys(input.currentValues).sort().join()) throw Error('TARGET_CHANGED')
      return {draft}
    }
    case 'cancelDraft': {
      await send('local/cancel-form',z.object({requestId:z.literal(input.requestId)}),{requestId:input.requestId})
      return {}
    }
    case 'addGatewayFolder':
    case 'removeGatewayFolder': {
      const {revision}=input
      const current=(await send('gateway',gateway)).folders
      if(!current || current.revision!==revision)throw Error('TARGET_CHANGED')
      const add=input.op==='addGatewayFolder'
      let body:object
      if (add) {
        if(!pick)throw Error('CAPABILITY_UNSUPPORTED')
        const path=await pick()
        if(!path)return {}
        if(!host.online || host.readOnly || !host.controlWrite || serverId!==api.serverID)throw Error('TARGET_CHANGED')
        body={operation:'add',path}
      } else {
        if(!current.paths[input.index])throw Error('TARGET_CHANGED')
        body={operation:'remove',index:input.index}
      }
      const after=await send('local/gateway-folder',gatewayFolders,{revision,...body,confirmed:true})
      if(!add && after.paths.includes(current.paths[input.index]))throw Error('TARGET_CHANGED')
      return {saved:after.revision}
    }
    case 'botOptions':
      return {botOptions:await send('local/bot-options',botOptions,{})}
    case 'botCreate': {
      const {op,...fields}=input
      const result=await send('local/bot-create',saved.extend({enabled:z.literal(false)}),fields)
        .catch(error=>{
          const code=error instanceof Error ? error.message : ''
          if (/^(?:FEISHU_PROFILE_EXISTS|FEISHU_CLI_MISSING|FEISHU_PROFILE_UNAVAILABLE|DEVICE_AUTH_CHANGED|TARGET_CHANGED|CONFIGURATION_BUSY)$/.test(code))
            throw Error(code)
          throw Error('FEISHU_SETUP_UNCONFIRMED')
        })
      return {saved:result.id}
    }
    case 'botBinding': {
      const {op,...fields}=input
      if (input.operation!=='pair') return confirm((await send('local/bot',saved,fields)).id,input.id)
      const pairing=await send('local/bot',botCode,fields)
      if (input.target!==null || pairing.id!==input.id || Date.parse(pairing.expiresAt)<=Date.now()) throw Error('TARGET_CHANGED')
      return {pairing}
    }
    case 'deleteRole': {
      return confirm((await send('roles/' + enc(input.id) + '/delete', saved, { expectedUpdatedAt:input.expectedUpdatedAt })).id, input.id)
    }
    case 'memoryJobs': return { jobs:await send('memory-jobs', z.array(z.object({ id, status:z.string(), updatedAt:z.string() }))) }
    case 'role': {
      const data = await send('roles/' + enc(input.id), role)
      confirm(data.id, input.id)
      return { role: data }
    }
    case 'newRole': {
      const { op, ...fields } = input
      return { saved: (await send('roles', saved, { ...fields, requestId: randomUUID() })).id }
    }
    case 'saveRole': {
      const { op, id, ...fields } = input
      return confirm((await send('roles/' + enc(id), saved, { ...fields, requestId: randomUUID() })).id, id)
    }
    case 'mcps': return { mcps: await send('mcps', z.array(enabled)) }
    case 'mcp': {
      const root = input.roleId ? 'roles/' + enc(input.roleId) + '/' : ''
      return confirm((await send(root + 'mcps/' + enc(input.id), saved, { enabled: input.enabled })).id, input.id)
    }
    case 'gateway': return { gateway: await send('gateway', gateway) }
    case 'bot': return confirm((await send('gateway/' + enc(input.id), bot, { enabled: input.enabled })).id, input.id)
    case 'proxy': return { proxy: await send('proxy', z.array(proxy)) }
    case 'saveProxy': return confirm((await send('proxy', proxy, input.profile)).id, input.profile.id)
    case 'newMemory': {
      const {op,...body} = input
      if ((body.ownerType === 'workerSession') !== !!body.sourceSessionId ||
          (body.ownerType === 'global' && body.ownerId !== 'user:local')) throw Error('TARGET_CHANGED')
      return {saved:(await send('memory',saved,body)).id}
    }
    case 'memoryHistory': {
      const audit = await send('memory/' + enc(input.id),history)
      if (input.id !== audit.id || input.expectedVersion !== audit.version) throw Error('TARGET_CHANGED')
      return {audit}
    }
    case 'mergeMemory': {
      const {op,...body} = input
      const ids = new Set(body.sources.map(s => s.id))
      if (!body.sources[0] || ids.size !== body.sources.length) throw Error('INVALID_INPUT')
      const result = await send('memory/' + enc(body.sources[0].id) + '/merge',saved,body)
      if (ids.has(result.id)) throw Error('TARGET_CHANGED')
      return {saved:result.id}
    }
    case 'restoreMemory':
    case 'undoMerge':
    case 'rollbackMemory': {
      const {op,id,...body} = input
      const path = op === 'restoreMemory' ? 'restore' : op === 'undoMerge' ? 'undo-merge' : 'rollback'
      return confirm((await send('memory/' + enc(id) + '/' + path,saved,body)).id,id)
    }
    case 'memory': {
      const query = new URLSearchParams({ status: input.status, query: input.query })
      if (input.cursor) query.set('cursor', input.cursor)
      if (input.roleId) query.set('roleId', input.roleId)
      if (input.owner) {
        if (input.roleId) throw Error('INVALID_INPUT')
        query.set('ownerType',input.owner.ownerType)
        query.set('ownerId',input.owner.ownerId)
      }
      if (input.kind) query.set('kind',input.kind)
      if (input.trustLevel) query.set('trustLevel',input.trustLevel)
      const page = await send('memory?' + query, memory)
      if (page.items.some(row => !!row.revoked !== (input.status === 'revoked') || (input.owner && (row.ownerType !== input.owner.ownerType || row.ownerId !== input.owner.ownerId)) ||
        (input.trustLevel && row.trustLevel !== input.trustLevel) || (input.kind && row.kind !== input.kind))) throw Error('TARGET_CHANGED')
      return { memory:page }
    }
    case 'edit':
    case 'review': {
      const { op, id, ...fields } = input
      return confirm((await send('memory/' + enc(id), saved, op === 'edit' ? { ...fields, action: 'edit' } : fields)).id, id)
    }
    case 'creation':
    case 'saveCreation': {
      const path = 'provider-settings/task-creation'
      const { op, ...body } = input
      const result = input.op === 'creation' ? await api.call(path + (input.providerId ? '?providerId=' + enc(input.providerId) : ''))
        : await api.put(path, { ...body, serverId })
      const row = checked(creationReply.parse(result))
      if (input.op === 'creation' && input.providerId && row.selectedProviderId !== input.providerId) throw Error('TARGET_CHANGED')
      return { creation: row }
    }
    case 'budget':
    case 'saveBudget': {
      const { op, ...body } = input
      const result = await api.call('settings/verification-budget', op === 'budget' ? undefined : { ...body, serverId })
      return { budget: checked(budgetReply.parse(result)) }
    }
    case 'foundation':
    case 'saveFoundation': {
      const path = 'provider-settings/foundation-model'
      const { op, ...body } = input
      const result = op === 'foundation' ? await api.call(path) : await api.put(path, { ...body, serverId })
      return { foundation: checked(backgroundReply.parse(result)) }
    }
    case 'quota': {
      const result = checked(z.object({serverId:id,groups:z.array(groupQuota)}).parse(await (input.refresh
        ? api.call('provider-settings/quotas/refresh',{serverId,providerId:input.id})
        : api.call('provider-settings/quotas'))))
      const quota = result.groups.find(g=>g.id===input.id)
      if (!quota) throw Error('ENGINE_CHANGED')
      return { quota }
    }
    case 'engineOptions':
    case 'pickProgram':
    case 'chooseEngine': {
      const endpoint = 'provider-settings/engines'
      const load = async () => {
        const result = checked(engineOptions.parse(await api.call(endpoint)))
        const row = result.engines.find(p=>p.id===input.id)
        if (!row) throw Error('ENGINE_CHANGED')
        return row
      }
      if (input.op === 'pickProgram' && (!pick || delegated || !host.local)) throw Error('CAPABILITY_UNSUPPORTED')
      const row = await load()
      if (input.op === 'engineOptions') return { options:row }
      if (input.op === 'pickProgram') {
        if (row.controlled) throw Error('CAPABILITY_UNSUPPORTED')
        const path = await pick!()
        if (!path) return {}
        if (!host.online || host.readOnly || serverId !== api.serverID) throw Error('TARGET_CHANGED')
        const result = checked(engineOptions.parse(await api.call(endpoint+'/programs',{serverId,providerId:row.id,path})))
        const options = result.engines.find(p=>p.id===row.id)
        if (!options || options.controlled || !options.programs.some(p=>p.id===result.pickedProgramId && p.state==='discovered'))
          throw Error('ENGINE_CHANGED')
        return {options,pickedProgramId:result.pickedProgramId}
      }
      const {field,before,value} = input
      if (row[field] !== before || value === before) throw Error('ENGINE_CHANGED')
      const valid = field==='programId' ? !row.controlled && row.programs.some(p=>p.id===value && p.state==='discovered')
        : field==='accountId' ? row.accounts.some(p=>p.id===value && p.selectable)
        : row.sources.some(p=>p.id===value && p.available)
      if (!valid) throw Error('ENGINE_SELECTION_INVALID')
      const reply = checked(engineOptions.extend({outcomes:z.array(z.object({providerId:id,field:engineField,
        state:z.enum(['applied','waiting','notApplied'])})).length(1)}).parse(await api.put(endpoint,{
        serverId,changes:[{providerId:row.id,before:{[field]:before},values:{[field]:value}}]
      })))
      const [receipt] = reply.outcomes
      const options = reply.engines.find(p=>p.id===row.id)
      if (receipt.providerId!==row.id || receipt.field!==field || options?.[field]!==value ||
        receipt.state==='notApplied' || (receipt.state==='waiting' && field!=='programId')) throw Error('ENGINE_NOT_APPLIED')
      return { options, saved:row.id, waiting:receipt.state==='waiting' }
    }
    case 'engine': {
      const row = z.object({ serverId: id, outcomes: z.array(z.object({ providerId: id, field: z.literal('enabled'),
        state: z.literal('applied') })).length(1) }).safeParse(await api.put('provider-settings/engines', {
          serverId, changes: [{ providerId: input.id, before: { enabled: !input.enabled }, values: { enabled: input.enabled } }]
        }))
      if (!row.success || row.data.serverId !== serverId) throw Error('ENGINE_NOT_APPLIED')
      return confirm(row.data.outcomes[0].providerId, input.id)
    }
  }
}

export const abilityList = z.object({ resourceVersion: z.int().nonnegative(),
  abilities: z.array(named.extend({ kind: z.enum(['skill','mcp']), disabled: z.boolean(), available: z.boolean() })) })
export const abilityChange = z.strictObject({ kind: z.enum(['skill','mcp']), id, disabled: z.boolean(),
  expectedResourceVersion: z.int().nonnegative() })
export type AbilityChange = z.infer<typeof abilityChange>
export async function changeAbility(api: Pick<Connection,'call'>, session: string, fields: AbilityChange) {
  const requestId = randomUUID()
  const reply = z.object({ requestId: id, status: z.string(), errorCode: z.string().nullish(),
    inspectorResult: z.object({ preferences: abilityList }).nullish() })
    .parse(await api.call(sessionPath(session) + 'inspector/commands', { action: 'abilities.update', requestId, fields }))
  if (reply.requestId !== requestId) throw Error('TARGET_CHANGED')
  if (reply.status !== 'completed' || !reply.inspectorResult) throw Error(reply.errorCode || 'INSPECTOR_OUTCOME_UNCERTAIN')
  const result = reply.inspectorResult.preferences
  if (result.resourceVersion !== fields.expectedResourceVersion + 1 ||
      !result.abilities.some(a => a.id === fields.id && a.kind === fields.kind && a.disabled === fields.disabled))
    throw Error('RESOURCE_VERSION_CONFLICT')
  return result
}

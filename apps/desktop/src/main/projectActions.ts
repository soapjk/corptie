import { z } from 'zod'
import type { Host } from '../bridge/api'
import { id } from '../client/session'
import type { Connection } from './connection'

const text = z.string().max(16000)
const metadata = z.strictObject({name:z.string().trim().min(1).max(512),description:text,tags:z.array(z.string().trim().min(1).max(128)).max(100)})
const action = z.object({available:z.boolean(),reason:z.string().nullish()})
const impact = z.object({stamp:z.string().regex(/^[a-f0-9]{64}$/),tasks:z.int().nonnegative(),archived:z.int().nonnegative()})
const project = z.object({schemaVersion:z.literal(1),project:z.object({...metadata.shape,id,maintenanceBranch:text.optional(),
  maintenanceEditable:z.boolean().optional(),deletionImpact:impact.optional()}),
  actions:z.object({edit:action,delete:action.optional(),repairLocalState:action.optional()})})
const branch = z.string().min(1).max(512).refine(s=>!s.startsWith('-') && !/[\x00-\x20]/.test(s))
const head = z.string().regex(/^[a-f0-9]{40,64}$/)
const maintenance = z.discriminatedUnion('mode',[
  z.strictObject({mode:z.literal('local'),branch,expectedHead:head}),
  z.strictObject({mode:z.literal('create'),branch,base:branch,expectedHead:head}),
  z.strictObject({mode:z.literal('remote'),branch,remote:branch,remoteBranch:branch,expectedHead:head})
])
const branches = z.object({schemaVersion:z.literal(1),git:z.boolean(),maintenanceBranch:branch.nullish(),
  branches:z.array(z.object({name:branch,headOid:head,disabledReason:text.optional()})),
  taskBranches:z.array(branch).optional(),remoteBranches:z.array(branch),remotes:z.array(branch),remoteTips:z.record(branch,head).optional()})
const switchReview = z.object({schemaVersion:z.literal(1),previewId:z.uuid(),from:text,to:branch,revision:z.int().nonnegative(),
  sessionCount:z.int().nonnegative(),planCount:z.int().nonnegative(),followCount:z.int().nonnegative()})
const confirmed = z.literal(true)
const requestId = z.uuid()
const owner = id.refine(value=>/^(logical|session):\S+$/.test(value))
const stamp = z.string().regex(/^[a-f0-9]{64}$/)
const identity = z.strictObject({logicalSessionId:owner,sessionId:id})
const selection = identity.extend({stamp,title:z.string().min(1).max(512)})
const intent = z.enum(['single','batch'])
export const projectOperation = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('read')}),
  z.strictObject({op:z.literal('branches')}),
  z.strictObject({op:z.literal('switchPreview'),maintenance}),
  z.strictObject({op:z.literal('switch'),maintenance,previewId:z.uuid(),requestId,confirmed}),
  z.strictObject({op:z.literal('deleteProject'),name:metadata.shape.name,expectedImpact:stamp,requestId,confirmed}),
  z.strictObject({op:z.literal('update'),before:metadata,patch:metadata,requestId,confirmed}),
  z.strictObject({op:z.literal('repair'),name:id,requestId,confirmed}),
  z.strictObject({op:z.literal('cleanup'),target:identity.optional(),cursor:id.optional()}),
  z.strictObject({op:z.literal('submit'),intent,name:z.string().min(1),selected:z.array(selection).min(1).max(100),requestId,confirmed}),
  z.strictObject({op:z.literal('progress'),requestId,owners:z.array(owner).min(1).max(100)})
])
export type ProjectOperation = z.infer<typeof projectOperation>
const item = z.object({workerSessionId:owner,logicalSessionId:owner,reason:id.nullish()})
const page = z.object({schemaVersion:z.literal(1),next:id.nullish(),items:z.array(item.extend({
  sessionId:id.optional(),title:z.string().optional(),stamp:stamp.nullish(),state:z.enum(['eligible','retained']),
  archived:z.boolean().optional(),pinned:z.boolean().optional()
})).max(100)})
const receipt = z.object({schemaVersion:z.literal(1),requestId,finished:z.boolean(),
  items:z.array(item.extend({state:z.enum(['pending','retained','attention','deleted'])})).max(100)})
function check(ok:unknown):asserts ok { if (!ok) throw Error('TARGET_CHANGED') }
const uncertain = (e:unknown) => /TIMEOUT|INVALID_RESPONSE|CONNECTION_FAILED|UNCERTAIN|ECONNRESET/.test(String(e))
const pair = (logicalSessionId:string) => ({logicalSessionId,workerSessionId:logicalSessionId})
type Target = z.infer<typeof identity>
export async function projectAction(api:Pick<Connection,'call'>, host:Host, projectId:string, input:ProjectOperation,
  authorized:()=>boolean, hasDraft:(session:string)=>boolean = () => false) {
  const current = () => check(host.online && !host.demo && !host.readOnly && authorized())
  current()
  const path = 'projects/' + encodeURIComponent(projectId) + '/'
  async function detail() {
    if (!host.projectManagement) throw Error('CAPABILITY_UNSUPPORTED')
    const info = project.parse(await api.call(path+'management'))
    current()
    check(info.project.id === projectId)
    return info
  }
  if (input.op === 'read') return {kind:'info',info:await detail()} as const
  if (input.op === 'branches' || input.op === 'switchPreview' || input.op === 'switch') {
    const info = await detail()
    check(info.project.maintenanceEditable && info.actions.edit.available)
    const git = 'projects/git/'
    if (input.op === 'branches') {
      const options = branches.parse(await api.call(git+'options',{projectId}))
      current()
      return {kind:'branches',options} as const
    }
    const {maintenance} = input
    if (input.op === 'switchPreview') {
      const result = switchReview.parse(await api.call(git+'switch-preview',{projectId,maintenance}))
      current()
      check(result.to === maintenance.branch && result.from === (info.project.maintenanceBranch ?? '未绑定'))
      return {kind:'switchPreview',result} as const
    }
    const result = await api.call(git+'switch',{projectId,maintenance,previewId:input.previewId,requestId:input.requestId})
      .catch(e=>{if (uncertain(e)) throw Error('COMMAND_OUTCOME_UNCERTAIN'); throw e})
    current()
    if (!z.object({ok:z.literal(true),schemaVersion:z.literal(1),revision:z.int().nonnegative()}).safeParse(result).success)
      throw Error('COMMAND_OUTCOME_UNCERTAIN')
    const refreshed = await detail()
    check(refreshed.project.maintenanceBranch === maintenance.branch)
    return {kind:'saved',state:undefined} as const
  }
  if (input.op === 'deleteProject') {
    const {project:entry,actions} = await detail()
    check(host.projectDeletion && actions.delete?.available && entry.name === input.name &&
      entry.deletionImpact?.stamp === input.expectedImpact)
    const result = await api.call(path+'delete',{requestId:input.requestId,expectedImpact:input.expectedImpact}).catch(async e=>{
      if (!uncertain(e)) throw e
      try {return await api.call('commands/'+input.requestId)} catch {throw Error('COMMAND_OUTCOME_UNCERTAIN')}
    })
    current()
    const parsed = z.object({requestId,status:id,errorCode:id.nullish(),entityResult:z.object({projectId:id}).nullish()}).safeParse(result)
    if (!parsed.success || parsed.data.requestId !== input.requestId) throw Error('COMMAND_OUTCOME_UNCERTAIN')
    if (parsed.data.status === 'rejected') throw Error(parsed.data.errorCode || 'REQUEST_DENIED')
    if (parsed.data.status !== 'completed' || parsed.data.entityResult?.projectId !== projectId) throw Error('COMMAND_OUTCOME_UNCERTAIN')
    return {kind:'deleted'} as const
  }
  if (input.op === 'update' || input.op === 'repair') {
    const {project:entry,actions} = await detail()
    const body:{requestId:string;name?:string;tags?:string[];description?:string} = {requestId:input.requestId}
    if (input.op === 'update') {
      check(actions.edit.available && entry.name === input.before.name && entry.description === input.before.description &&
        JSON.stringify(entry.tags) === JSON.stringify(input.before.tags))
      if (entry.name !== input.patch.name) body.name = input.patch.name
      if (entry.description !== input.patch.description) body.description = input.patch.description
      if (JSON.stringify(entry.tags) !== JSON.stringify(input.patch.tags)) body.tags = input.patch.tags
      check(Object.keys(body).length > 1)
    } else check(actions.repairLocalState?.available && input.name === entry.name)
    current()
    const response = await api.call(path+(input.op === 'repair' ? 'repair-local-state' : 'update'),body).catch(async e=>{
      if (!uncertain(e)) throw e
      try {return await api.call('commands/'+input.requestId)} catch {throw Error('COMMAND_OUTCOME_UNCERTAIN')}
    })
    const result = z.object({requestId,status:id,errorCode:id.nullish(),entityResult:z.object({projectId:id,state:id.optional()}).nullish()}).parse(response)
    check(result.requestId === input.requestId)
    if (result.status === 'rejected') throw Error(result.errorCode || 'REQUEST_DENIED')
    if (result.status !== 'completed') throw Error('COMMAND_OUTCOME_UNCERTAIN')
    check(result.entityResult?.projectId === projectId)
    return {kind:'saved',state:result.entityResult.state} as const
  }
  if (!host.sessionCleanup) throw Error('CAPABILITY_UNSUPPORTED')
  async function preview(intent:'single'|'batch', targets?:Target[], cursor?:string) {
    check(!cursor || !targets)
    const result = page.parse(await api.call('session-cleanups/preview',{projectId,intent,
      ...(intent === 'single' && {verify:true}),...(cursor && {cursor}),
      ...(targets && {targets:targets.map(t=>pair(t.logicalSessionId))})}))
    current()
    check((!result.next || (!targets && result.next !== cursor && result.next === result.items.at(-1)?.logicalSessionId)) &&
      new Set(result.items.map(r=>r.logicalSessionId)).size === result.items.length && (!targets || targets.length === result.items.length))
    for (const row of result.items) {
      const target = targets?.find(t=>t.logicalSessionId === row.logicalSessionId)
      check(row.workerSessionId === row.logicalSessionId && (!targets || (target && (!row.sessionId || row.sessionId === target.sessionId))))
      if (row.state === 'eligible') check(!row.reason && row.stamp && row.sessionId && row.title &&
        (intent === 'single' ? row.archived === true : !row.archived))
    }
    return result
  }
  if (input.op === 'cleanup') {
    const page = await preview(input.target?'single':'batch',input.target?[input.target]:undefined,input.cursor)
    for (const row of page.items) if (row.state === 'eligible' && row.sessionId && hasDraft(row.sessionId)) {
      row.state = 'retained'
      row.reason = 'SESSION_HAS_LOCAL_DRAFT'
    }
    return {kind:'preview',page} as const
  }
  const owners = input.op === 'progress' ? input.owners : input.selected.map(t=>t.logicalSessionId)
  check(new Set(owners).size === owners.length)
  const status = () => api.call('session-cleanups/'+input.requestId)
  let result:unknown
  if (input.op === 'progress') result = await status()
  else {
    check(input.intent !== 'single' || input.selected.length === 1)
    const {project} = await detail()
    check(project.name === input.name)
    const fresh = await preview(input.intent,input.selected)
    const targets = input.selected.map(t=>{
      const row = fresh.items.find(r=>r.logicalSessionId === t.logicalSessionId)
      check(row && row.state === 'eligible' && row.stamp === t.stamp && row.title === t.title && !row.pinned)
      return {...pair(t.logicalSessionId),stamp:t.stamp}
    })
    current()
    if (input.selected.some(t => hasDraft(t.sessionId))) throw Error('SESSION_HAS_LOCAL_DRAFT')
    result = await api.call('session-cleanups',{intent:input.intent,projectId,targets,requestId:input.requestId}).catch(async e=>{
      if (!uncertain(e)) throw e
      try {return await status()} catch {throw Error('COMMAND_OUTCOME_UNCERTAIN')}
    })
  }
  const data = receipt.parse(result)
  check(data.requestId === input.requestId && data.finished === data.items.every(i=>i.state !== 'pending') &&
    data.items.length === owners.length && new Set(data.items.map(i=>i.logicalSessionId)).size === owners.length &&
    data.items.every(i=>i.logicalSessionId === i.workerSessionId && owners.includes(i.logicalSessionId)))
  return {kind:'progress',receipt:data} as const
}
export type ProjectResult = Awaited<ReturnType<typeof projectAction>>

const directoryPath = z.string().min(1).max(4096).refine(path =>
  /^(\/|[A-Za-z]:\/)/.test(path) && !/[\x00-\x1f\\\u202a-\u202e\u2066-\u2069]/.test(path) &&
  !path.split('/').some(part => part === '..' || part === '.'))
const listing = z.object({schemaVersion:z.literal(1),path:directoryPath,parent:directoryPath.nullable(),
  directories:z.array(z.string().min(1).max(512)),gitRestriction:z.object({
    kind:z.enum(['subdirectory','linkedWorktree']),mainPath:directoryPath.optional()}).optional()})
const projectName = z.string().trim().min(1).max(100)
export const directoryOperation = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('roots')}),
  z.strictObject({op:z.literal('browse'),path:directoryPath}),
  z.strictObject({op:z.literal('create'),name:projectName,path:directoryPath,requestId,confirmed}),
  z.strictObject({op:z.literal('receipt'),name:projectName,requestId})
])
export type DirectoryOperation = z.infer<typeof directoryOperation>
const creationReceipt = z.object({requestId,status:id,kind:z.literal('project_create'),errorCode:id.nullish(),
  entityResult:z.object({projectId:id,name:z.string(),maintenanceBranch:text.optional(),maintenanceBranchIsMain:z.boolean().optional()}).nullish()})
type CreationIdentity = {name:string;requestId:string}
export async function createOrReadProject(api:Pick<Connection,'call'>,input:CreationIdentity,authorized:()=>boolean,directory?:string) {
  check(authorized())
  let receipt
  if (directory) {
    try {
      receipt = await api.call('projects/create',{requestId:input.requestId,name:input.name,directoryPath:directory})
    } catch (e) {
      // Node may report a dropped response as "socket hang up" without a protocol code.
      // Check the original operation before allowing another submission.
      if (!uncertain(e) && e instanceof Error && /^[A-Z_]{3,64}$/.test(e.message) &&
          !['OFFLINE','HOST_UNREACHABLE','OUTCOME_UNKNOWN'].includes(e.message)) throw e
    }
  }
  check(authorized())
  const parse = (value:unknown) => {
    const result = creationReceipt.safeParse(value)
    return result.success && result.data.requestId === input.requestId ? result.data : undefined
  }
  let result = parse(receipt)
  if (!result || (result.status !== 'completed' && result.status !== 'rejected')) {
    result = parse(await api.call('commands/'+input.requestId).catch(() => undefined))
    check(authorized())
  }
  if (result?.status === 'rejected') return {kind:'rejected',code:result.errorCode || 'REQUEST_DENIED'} as const
  if (result?.status !== 'completed' || !result.entityResult || result.entityResult.name !== input.name)
    return {kind:'unknown'} as const
  const {projectId,...project} = result.entityResult
  return {kind:'created',project:{...project,id:projectId}} as const
}
export async function projectDirectory(api:Pick<Connection,'call'>,host:Host,input:DirectoryOperation,authorized:()=>boolean) {
  const current = () => !!host.online && !host.demo && !host.readOnly && authorized()
  check(current())
  if (input.op === 'receipt') return createOrReadProject(api,input,current)
  // Local paths come only from the native picker. Remote paths are never passed to local filesystem APIs.
  if (host.local || !host.projectCreation) throw Error('CAPABILITY_UNSUPPORTED')
  if (input.op === 'roots') {
    const opts = z.object({schemaVersion:z.literal(1),directoryBrowsing:z.literal(true),directoryRoots:z.array(directoryPath).max(64)})
      .parse(await api.call('projects/create'))
    check(current())
    return {kind:'roots',roots:[...new Set(opts.directoryRoots)]} as const
  }
  const page = listing.parse(await api.call('projects/browse-directory',{path:input.path,checkProjectRoot:true}))
  check(current() && page.path === input.path)
  if (input.op === 'browse') {
    const names = [...new Set(page.directories.filter(name => !name.includes('/') && directoryPath.safeParse(page.path.replace(/\/$/,'')+'/'+name).success))]
    return {kind:'directory',page:{...page,directories:names}} as const
  }
  if (page.gitRestriction) throw Error('PROJECT_ROOT_REQUIRED')
  return createOrReadProject(api,input,current,page.path)
}
export type DirectoryResult = Awaited<ReturnType<typeof projectDirectory>>

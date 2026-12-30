import { z } from 'zod'
import type { Connection } from './connection'
import { id, page as messagePage } from '../client/session'
import { sessionPath } from './host'
import type { Session } from '../bridge/api'

const requestId = z.uuid()
const revision = z.int().nonnegative()
const recoveryRoute = z.object({sessionId:id,logicalSessionId:id,routingVersion:revision,schemaVersion:z.literal(1)})
const recoveryState = recoveryRoute.extend({
  token:z.uuid().nullable(),orphaned:z.boolean(),canRebuild:z.boolean(),originalBranchName:z.string().nullable(),originalPath:z.string().max(32767).nullable(),
  worktrees:z.array(z.object({worktreeId:id,path:z.string().min(1).max(32767),branchName:z.string().nullable(),isMain:z.boolean()}))
})
const cursor = z.string().min(1).max(1024).optional()
const title = z.string().trim().min(1).max(512)
const status = z.enum(['pending','inProgress','completed','blocked'])
const selection = z.object({
  workerSessionId: id, projectId: id, worktreeId: id.nullish(), branchName: z.string().nullish(),
  headOid: z.string().nullish(), directory: z.string().nullish(), sessionIds: z.array(id),
  artifactIds: z.array(id), childIds: z.array(id), jobIds: z.array(id)
})
const sourceType = z.enum(['channel','automation','background','system']).optional()
const mailFilter = z.enum(['pending','all','abnormal'])
const mail = z.object({ messageId:id, sourceType:id, senderSessionId:id.nullish(), intent:z.string().nullish(), preview:z.string(),
  body:z.string().optional(), state:id, read:z.boolean(), canHandle:z.boolean(), createdAt:z.string(), executionStatus:z.string().nullish(), errorMessage:z.string().nullish() })
const confirmed = z.literal(true)
const revisions = { hierarchyRevision: revision, bindingRevision: revision, requestId }
const child = z.object({ id, logicalSessionId:id.nullish(), projectId:id, parentWorkerSessionId:id.nullish(), parentLogicalSessionId:id.nullish(),
  title:z.string(), lifecycleState:z.string(), archived:z.boolean() })
const hierarchy = z.object({ schemaVersion:z.literal(1), scope:z.object({ projectId:id, parentLogicalSessionId:id.nullish(), parentWorkerSessionId:id.nullish(), mode:z.literal('children') }),
  workerSessions:z.array(child).max(50), hasMore:z.boolean(), nextCursor:cursor.nullable() })
const statusInfo = z.object({ workerSessionId:id, logicalSessionId:id, state:id, receiptId:id.nullish(), testedHeadOid:id.nullish(),
  canPromote:z.boolean(), reason:z.string().nullish(), approvalSource:id.nullish(), automatedVerification:id.nullish(),
  acceptedHeadOid:id.nullish(), currentHeadOid:id.nullish(), parentTaskTitle:z.string().nullish(), hierarchyRevision:revision.nullish(),
  bindingRevision:revision.nullish(), manualAcceptance:z.boolean().optional(), hasUnintegratedChildren:z.boolean().optional() })
const approval = z.object({ intentId:id, parentWorkerSessionId:id, parentLogicalSessionId:id, parentTaskTitle:z.string(), snapshotId:id,
  parentHeadOid:id, expiresAt:z.string(), automatedVerification:z.enum(['passed','failed','unknown']), confirmationToken:z.string().min(1).max(512) })
export type PendingApproval = z.infer<typeof approval>
const historyHeader = z.object({schemaVersion:z.literal(1),readOnly:z.literal(true),logicalSessionId:id,nextBefore:id.nullable()})
const workspaceList = historyHeader.extend({history:z.array(z.object({bindingId:id,providerId:id,branchName:z.string().nullish(),
  availability:z.string().nullish(),createdAt:z.string()})).max(40)})
const sandbox = z.enum(['read-only','workspace-write','danger-full-access'])
const policy = z.enum(['on-request','ask-risky','on-failure','never'])
const permissionRoute = z.object({schemaVersion:z.literal(1),sessionId:id,logicalSessionId:id,routingVersion:revision})
const permissionControl = z.strictObject({mode:z.enum(['custom','preset']),revision:z.string().regex(/^[a-f0-9]{64}$/)})
const permissionState = permissionRoute.extend({providerId:id,permissionControl,sandbox:sandbox.nullable(),approvalPolicy:policy.nullable()})
export const sessionOperation = z.discriminatedUnion('op', [
  z.strictObject({op:z.literal('permissions')}),
  z.strictObject({op:z.literal('setPermissions'),before:permissionState.strict(),sandbox,approvalPolicy:policy,confirmed}),
  z.strictObject({op:z.literal('workspaceRecovery')}),
  z.strictObject({op:z.literal('recoverWorkspace'),before:recoveryRoute.extend({token:z.uuid()}).strict(),
    choice:z.discriminatedUnion('action',[
      z.strictObject({action:z.literal('rebuild')}),
      z.strictObject({action:z.literal('switch'),targetWorktreeId:id})
    ]),confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('workspaceHistory'),binding:id.optional(),before:id.optional()}),
  z.strictObject({ op: z.literal('queue'), after: cursor }),
  z.strictObject({ op: z.literal('pause'), paused: z.boolean(), generation: revision }),
  z.strictObject({ op: z.literal('catalog') }),
  z.strictObject({ op: z.literal('slash'), name: z.string().regex(/^[a-z][a-z0-9-]*$/).max(80), arguments: z.string().max(16000), confirmed, requestId }),
  z.strictObject({ op: z.literal('forkPreview'), itemId: id }),
  z.strictObject({ op: z.literal('fork'), itemId: id, sourceBindingId: id, title, requestId, confirmed }),
  z.strictObject({ op: z.literal('task') }),
  z.strictObject({ op: z.literal('editTask'), title, expectedTitle:title, mainAgentId:id.nullable(), expectedAgent:id.nullable(), requestId, confirmed }),
  z.strictObject({ op: z.literal('pin'), pinned: z.boolean(), requestId }),
  z.strictObject({ op: z.literal('autoTitle'), expectedTitle:title, enabled:z.boolean(), confirmed, requestId }),
  z.strictObject({ op: z.literal('coordination'), enabled: z.boolean(), confirmed, requestId }),
  z.strictObject({ op: z.literal('restart'), confirmed, requestId }),
  z.strictObject({ op: z.literal('deletion') }),
  z.strictObject({ op: z.literal('delete'), selection: selection.strict(), title, confirmed, requestId }),
  z.strictObject({ op: z.literal('plan') }),
  z.strictObject({ op:z.literal('continuation'), planId:id, expectedRevision:revision, generation:revision,
    action:z.enum(['pause','resume']), operationId:requestId, confirmed }),
  z.strictObject({ op: z.literal('step'), planId: id, expectedRevision: revision, operationId: requestId,
    itemId: id, status, reason: z.string().max(2000) }),
  z.strictObject({ op: z.literal('budgets') }),
  z.strictObject({ op: z.literal('budget'), instructionId: id, revision, action: z.enum(['extend','stop']), requestId, confirmed }),
  z.strictObject({ op:z.literal('mailbox'), filter:mailFilter.optional(), sourceType, cursor }),
  z.strictObject({ op:z.literal('mailDetail'), messageId:id }),
  z.strictObject({ op:z.literal('mailPause'), paused:z.boolean(), before:z.boolean(), confirmed }),
  z.strictObject({ op:z.literal('mailAction'), action:z.enum(['read','ignore','process']), messageId:id, confirmed }),
  z.strictObject({ op:z.literal('channels'), cursor }),
  z.strictObject({ op:z.literal('channelHistory'), channelId:id, cursor }),
  z.strictObject({ op: z.literal('children'), cursor }),
  z.strictObject({ op: z.literal('acceptance') }),
  z.strictObject({ op: z.literal('prepareApproval'), ...revisions }),
  z.strictObject({ op: z.literal('snapshot'), ...revisions, confirmed }),
  z.strictObject({ op: z.literal('approve'), intentId:id, snapshotId:id, head:id, acknowledgedAutomatedFailure:z.boolean(), requestId, confirmed }),
  z.strictObject({ op:z.literal('delivery'), childId:id }),
  z.strictObject({ op:z.literal('prepareDelivery'), childId:id, title, requestId }),
  z.strictObject({ op:z.literal('acceptDelivery'), childId:id, title, requestId, confirmed }),
  z.strictObject({ op:z.literal('retryDelivery'), childId:id, operationId:id, revision, confirmed }),
  z.strictObject({ op:z.literal('withdrawDelivery'), childId:id, operationId:id, revision, withdrawalVersion:id, confirmed }),
  z.strictObject({ op:z.literal('requestRevision'),childId:id,dispatchId:id,revision:z.hash('sha256'),
    reason:z.string().trim().min(1).max(4000),title,requestId,confirmed }),
  z.strictObject({ op:z.literal('retryReview'), childId:id, dispatchId:id, confirmed }),
  z.strictObject({ op:z.literal('reclamation'), cursor }),
  z.strictObject({ op:z.literal('resolveRequest'),childId:id,action:z.enum(['retry_creation','cancel_amendment','reconcile_history','request_reclamation']),
    dispatchId:id.optional(),updatedAt:z.string().min(1).max(80).optional(),title,cursor,confirmed }),
  z.strictObject({ op: z.literal('deliveries'), cursor })
])
export type SessionOperation = z.infer<typeof sessionOperation>
const queue = z.object({ schemaVersion: z.literal(1), generation: revision, revision, paused: z.boolean(), count: revision })
const queuePage = queue.extend({ items: z.array(z.object({ operationId: id, text: z.string(), imageCount: z.int().min(0).max(8) })).max(40), next: id.nullish() })
const catalog = z.object({ schemaVersion: z.literal(1), sessionId: id, commands: z.array(z.object({
  name: id, summary: z.string(), usage: z.string(), available: z.boolean(), reason: z.string().nullish(),
  requiresConfirmation: z.boolean(), canMutate: z.boolean() })) })
const fork = z.object({ schemaVersion: z.literal(1), sourceSessionId: id, sourceItemId: id, sourceBindingId: id,
  suggestedTitle: z.string(), sourceExcerpt: z.string(), sourceSessionTitle: z.string(), providerName: z.string(), hasWorktree: z.boolean() })
const action = z.object({ available: z.boolean(), reason: z.string().nullish() })
const task = z.object({ agents:z.array(z.object({id,name:title})).optional(),workerSession: z.object({ id, title, projectId: id, mainAgentId:id.nullish(), archived: z.boolean(), autoTitleEnabled:z.boolean().optional(), coordinationEnabled: z.boolean().optional() }),
  actions: z.object({ restart: action, delete: action, edit: action }) })
const risk = z.object({ code: z.string(), message: z.string() })
const deletion = z.object({ workerSessionId: id, status: z.enum(['safe','risky','blocked']), selection: selection.nullish(),
  associatedSessionCount: revision, childWorkerSessionIds: z.array(id), artifacts: z.array(z.object({ id, title: z.string() })),
  risks: z.array(risk), blockers: z.array(risk), worktree: z.object({ branchName: z.string().nullish(), dirty: z.boolean() }).nullish() })
const plan = z.object({ logicalSessionId: id.nullish(), writesAllowed: z.boolean().optional(),
  checklist: z.object({ planId: id, logicalSessionId: id, revision, fixed: z.boolean().optional(), closed: z.boolean().optional(),
    continuation:z.object({mode:id, state:id, generation:revision, reason:z.string().nullish(), pauseReason:z.string().nullish(),
      canPause:z.boolean(),canResume:z.boolean()}).nullish(),
    steps: z.array(z.object({ stepId: id, text: z.string(), condition: z.string().nullish(), status: z.string(), reason: z.string().nullish() })) }).nullish() })
const budget = z.object({ instructionId: id, workerSessionId: id, sessionId: id, enabled: z.boolean(), revision,
  used: revision, limit: revision, paused: z.boolean(), stopped: z.boolean(), running: z.boolean(),
  remaining: revision.nullable(), status: z.string(), pauseReason: z.string().nullish(),
  runs: z.array(z.object({ executionId: id, status: z.string() })) })
const budgets = z.object({ budgets: z.array(budget) })
const artifact = z.object({ artifactId:id, title:z.string(), version:z.int().positive(),
  contentHash:z.string().regex(/^[0-9a-f]{64}$/).nullish(), referenceId:id.nullish() })
const delivery = z.object({ operationId:id, workerSessionId:id, parentWorkerSessionId:id, revision:revision.optional(),
  logicalSessionId:id.nullish(), title:z.string(), state:z.string(), phase:z.string(), errorMessage:z.string().nullish(),
  gitJobId:id.nullish(), deliveredGit:z.object({headOid:id,targetBranch:z.string().nullish()}).nullish(),
  cleanupPending:z.boolean().optional(), canRetry:z.boolean().optional(), withdrawalVersion:id.nullish(), artifacts:z.array(artifact) })
const deliveries = z.object({ items:z.array(delivery), nextCursor:cursor.nullable() })
const childStatus = z.object({ workerSessionId:id, logicalSessionId:id, parentWorkerSessionId:id, parentLogicalSessionId:id,
  revisionOffer:z.object({dispatchId:id,finalMessageId:id,revision:z.hash('sha256')}).optional(),
  title:z.string(), operation:delivery.nullish(), retryReviewId:id.nullish(), canPreviewArtifacts:z.boolean().optional() })
const reclamation = z.object({logicalSessionId:id,nextCursor:cursor.nullable(),items:z.array(z.object({
  workerSessionId:id,title,logicalSessionId:id.nullish(),disposition:id,operationId:id.nullish(),requestId:id.nullish(),phase:id.nullish(),
  createId:id.nullish(),createUpdatedAt:z.string().nullish(),amendmentId:id.nullish(),amendmentUpdatedAt:z.string().nullish(),
  amendmentPreview:z.string().nullish(),completedAt:z.string().nullish(),gitJobId:id.nullish()
})).max(50)})
const intent = z.object({ requestId, intentToken:z.string().min(1).max(512), workerSessionId:id, logicalSessionId:id,
  parentLogicalSessionId:id, projectId:id, expiresAt:z.string(), receiptId:id, purpose:z.literal('child_delivery') })
const preview = z.object({ logicalSessionId:id, parentLogicalSessionId:id, deliverables:z.array(artifact),
  counts:z.object({deliver:revision,retain:revision,purge:revision,legacy:revision}) })
export type PendingDelivery = z.infer<typeof intent> & {title:string; version:string; key:string}
const result = z.object({ requestId: id, status: z.string(), errorCode: z.string().nullish(), sessionId: id.nullish(),
  entityResult: z.object({ workerSessionId: id.nullish(), logicalSessionId: id.nullish() }).nullish() })

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('TARGET_CHANGED')
}
type Target = Session & { archived: boolean }
export async function sessionAction(connection: Pick<Connection,'call'>, key: string, input: SessionOperation,
  resolve: () => Target | undefined, approvals = new Map<string,PendingApproval>(), local = false, pending = new Map<string,PendingDelivery>(), recovery = false) {
  const base = sessionPath(key)
  const row = resolve()
  const same = () => {
    const fresh = resolve()
    check(fresh && row && fresh.id === key && fresh.logicalSessionId === row.logicalSessionId &&
      fresh.workerSessionId === row.workerSessionId && fresh.projectId === row.projectId &&
      fresh.parentLogicalSessionId === row.parentLogicalSessionId && !fresh.shadowOwnerSessionId && !fresh.archived && fresh.sessionPurpose !== 'coordinationShadow')
  }
  const commands = async () => {
    const menu = catalog.parse(await connection.call(base + 'conversation-commands'))
    check(menu.sessionId === key)
    return menu.commands
  }
  const inspectFork = async (itemId: string) => {
    const item = fork.parse(await connection.call(base + 'fork?' + new URLSearchParams({ itemId })))
    check(item.sourceSessionId === key && item.sourceItemId === itemId)
    return item
  }
  const submit = async (route: string, body: { requestId: string } & Record<string,unknown>) => {
    const reply = result.parse(await connection.call(route, body).catch(async error => {
      if (!/TIMEOUT|CONNECTION_FAILED|ECONNRESET|INVALID_RESPONSE|UNCERTAIN/.test(String(error))) throw error
      try { return await connection.call('commands/' + body.requestId) } catch { throw Error('COMMAND_OUTCOME_UNCERTAIN') }
    }))
    check(reply.requestId === body.requestId)
    if (reply.status === 'rejected') throw Error(reply.errorCode || 'REQUEST_DENIED')
    if (!['completed','accepted'].includes(reply.status)) throw Error('COMMAND_OUTCOME_UNCERTAIN')
    return reply
  }
  switch (input.op) {
    case 'permissions':
    case 'setPermissions': {
      same()
      check(row?.logicalSessionId && row.sessionPurpose !== 'temporaryProcessing')
      const current = permissionState.parse(await connection.call(base + 'capabilities'))
      same()
      check(current.logicalSessionId === row.logicalSessionId && (current.sessionId === key || current.logicalSessionId === key))
      if (input.op === 'permissions') return { kind:'permissions', current } as const
      const {before,sandbox,approvalPolicy} = input
      if (before.sessionId !== current.sessionId || before.logicalSessionId !== current.logicalSessionId ||
          before.routingVersion !== current.routingVersion || before.providerId !== current.providerId) throw Error('STALE_SESSION_ROUTE')
      if (before.permissionControl.mode !== current.permissionControl.mode || before.permissionControl.revision !== current.permissionControl.revision ||
          before.sandbox !== current.sandbox || before.approvalPolicy !== current.approvalPolicy) throw Error('SESSION_PERMISSIONS_CHANGED')
      if (current.permissionControl.mode === 'preset' && approvalPolicy !== (sandbox === 'danger-full-access' ? 'never' : 'on-request'))
        throw Error('CAPABILITY_UNSUPPORTED')
      if (sandbox === current.sandbox && approvalPolicy === current.approvalPolicy) throw Error('INVALID_CONFIGURATION')
      const ack = permissionRoute.extend({sandbox:z.literal(sandbox),approvalPolicy:z.literal(approvalPolicy)}).parse(
        await connection.call(sessionPath(current.logicalSessionId) + 'composer', {
          permissions:{sandbox,approvalPolicy}, expectedRoutingVersion:current.routingVersion,
          expectedPermissionRevision:current.permissionControl.revision
        }))
      same()
      check(ack.sessionId === current.sessionId && ack.logicalSessionId === current.logicalSessionId && ack.routingVersion === current.routingVersion)
      return { kind:'changed' } as const
    }
    case 'workspaceHistory': {
      same()
      check(row?.logicalSessionId)
      const params = new URLSearchParams()
      if (input.binding) params.set('binding',input.binding)
      if (input.before) params.set('before',input.before)
      const data = await connection.call(base+'workspace-history'+(params.size ? '?'+params : ''))
      same()
      if (!input.binding) {
        const result=workspaceList.parse(data)
        check(result.logicalSessionId===row.logicalSessionId && (!result.nextBefore ||
          (result.nextBefore!==input.before && result.nextBefore===result.history.at(-1)?.bindingId)))
        return {kind:'workspaceList',rows:result.history,before:result.nextBefore} as const
      }
      const header=historyHeader.extend({bindingId:id}).parse(data)
      check(header.logicalSessionId===row.logicalSessionId && header.bindingId===input.binding)
      const {items,before}=messagePage(data)
      check(items.length<=40 && (!before || (before!==input.before && before===items[0]?.id)))
      return {kind:'workspaceHistory',binding:header.bindingId,before,items:items.map(
        ({id,type,text,createdAt,withdrawn,steps,plan,tool,attachments,audio})=>({
          id,type,text,createdAt,withdrawn,steps,plan,tool,files:(attachments?.length??0)+(audio?.length??0)
        }))} as const
    }
    case 'queue': {
      const page = queuePage.parse(await connection.call(base + 'message-queue' + (input.after ? '?' + new URLSearchParams({ after: input.after }) : '')))
      check(page.generation <= page.revision && page.count >= page.items.length &&
        (!page.next || (page.next !== input.after && page.next === page.items.at(-1)?.operationId)))
      return { kind: 'queue', page } as const
    }
    case 'pause': {
      const value = queue.parse(await connection.call(base + 'message-queue', { generation: input.generation, paused: input.paused }))
      check(value.paused === input.paused && value.generation >= input.generation)
      return { kind: 'changed' } as const
    }
    case 'catalog': return { kind: 'catalog', commands: await commands() } as const
    case 'slash': {
      check((await commands()).some(c => c.name === input.name && c.available))
      const { op, ...body } = input
      const receipt = await submit(base + 'conversation-commands', body)
      check(!receipt.sessionId || receipt.sessionId === key)
      return { kind: 'command', status: receipt.status } as const
    }
    case 'forkPreview': return { kind: 'forkPreview', preview: await inspectFork(input.itemId) } as const
    case 'fork': {
      const { op, confirmed, ...body } = input
      check((await inspectFork(input.itemId)).sourceBindingId === input.sourceBindingId)
      const { sessionID } = z.object({ sessionID: id }).parse(await connection.call(base + 'fork', body))
      check(sessionID !== key)
      return { kind: 'fork', sessionID } as const
    }
  }
  same()
  const owner = row?.logicalSessionId
  check(owner && /^(logical|session):/.test(owner) && (!row?.workerSessionId || row.workerSessionId === owner))
  const path = sessionPath(id.parse(owner))
  const localMailbox = async (data: Record<string,string|boolean>, write = false) => {
    if (!local) throw Error('CAPABILITY_UNSUPPORTED')
    const url = base + 'local-collaboration'
    const envelope = { owner, ...data }
    const response = write ? await connection.call(url,envelope) :
      await connection.call(url + '?' + new URLSearchParams(envelope as Record<string,string>))
    const target = z.object({schemaVersion:z.literal(1),logicalSessionId:id}).parse(response)
    check(target.logicalSessionId === owner)
    same()
    return response
  }
  switch (input.op) {
    case 'workspaceRecovery':
    case 'recoverWorkspace': {
      if (!recovery || row?.sessionPurpose==='temporaryProcessing') throw Error('CAPABILITY_UNSUPPORTED')
      const url=base+'workspace-recovery'
      const belongs=(target:z.infer<typeof recoveryRoute>)=>target.logicalSessionId===owner &&
        (target.sessionId===key || target.logicalSessionId===key)
      if (input.op==='workspaceRecovery') {
        const state=recoveryState.parse(await connection.call(url+'?'+new URLSearchParams({owner})))
        same()
        check(belongs(state) && !!state.token===(state.canRebuild || state.worktrees.length>0) &&
          (!state.token || state.orphaned) && new Set(state.worktrees.map(t=>t.worktreeId)).size===state.worktrees.length)
        return {kind:'workspaceRecovery',state} as const
      }
      check(belongs(input.before) && input.confirmed)
      const response=await connection.call(url,{owner,token:input.before.token,...input.choice,confirmed:true})
        .catch(error=>{
          if (/TIMEOUT|CONNECTION_FAILED|ECONNRESET|INVALID_RESPONSE|UNCERTAIN/.test(String(error)))
            throw Error('WORKSPACE_RECOVERY_UNCERTAIN')
          throw error
        })
      same()
      const receipt=recoveryRoute.extend({outcome:z.enum(['waiting','recovered'])}).safeParse(response)
      if (!receipt.success || !belongs(receipt.data) || receipt.data.sessionId!==input.before.sessionId ||
          receipt.data.routingVersion!==input.before.routingVersion) throw Error('WORKSPACE_RECOVERY_UNCERTAIN')
      return {kind:'workspaceRecoveryReceipt',outcome:receipt.data.outcome} as const
    }
    case 'mailbox': {
      const filter = input.filter ?? 'pending'
      const page = z.object({ messages:z.array(mail).max(30), next:cursor.nullable(), unread:revision, pending:revision,
        paused:z.boolean(), writable:z.boolean() }).parse(await localMailbox({op:input.op,filter,...(input.sourceType && {sourceType:input.sourceType}),...(input.cursor && {cursor:input.cursor})}))
      check((!page.next || page.next !== input.cursor) && (!input.sourceType || page.messages.every(m => m.sourceType === input.sourceType)))
      return { kind:'mailbox',page,filter,sourceType:input.sourceType } as const
    }
    case 'mailDetail': {
      const { message } = z.object({message:mail}).parse(await localMailbox({op:input.op,messageId:input.messageId}))
      check(message.messageId === input.messageId)
      return { kind:'mailDetail',message } as const
    }
    case 'mailAction': {
      const {message} = z.object({message:mail}).parse(await localMailbox({op:input.op,action:input.action,messageId:input.messageId},true))
      check(message.messageId === input.messageId)
      return {kind:'changed'} as const
    }
    case 'mailPause': {
      check(input.before !== input.paused)
      const {paused} = z.object({paused:z.boolean()}).parse(await localMailbox({op:input.op,paused:input.paused,before:input.before},true))
      check(paused === input.paused)
      return {kind:'changed'} as const
    }
    case 'channels': {
      const page = z.object({ channels:z.array(z.object({channelId:id,peer:id,status:id})).max(30), next:cursor.nullable() })
        .parse(await localMailbox({op:input.op,...(input.cursor && {cursor:input.cursor})}))
      check(!page.next || page.next !== input.cursor)
      return {kind:'channels',page} as const
    }
    case 'channelHistory': {
      const page = z.object({channelId:id,next:cursor.nullable(),messages:z.array(z.object({
        messageId:id,senderSessionId:id,deliveryIntent:id,body:z.string(),createdAt:z.string(),status:id.nullish()
      })).max(20)}).parse(await localMailbox({op:input.op,channelId:input.channelId,...(input.cursor && {cursor:input.cursor})}))
      check(page.channelId === input.channelId && (!page.next || page.next !== input.cursor))
      return {kind:'channelHistory',page,owner} as const
    }
  }
  if (input.op === 'pin') {
    const reply = await submit(path + 'update', { requestId: input.requestId, pinned: input.pinned })
    check(reply.entityResult?.logicalSessionId === owner)
    return { kind: 'changed' } as const
  }
  check(row?.workerSessionId === owner && row.projectId)
  const worker = 'worker-sessions/' + encodeURIComponent(owner) + '/'
  const getTask = async () => {
    const info = task.parse(await connection.call(worker + 'management'))
    check(info.workerSession.id === owner && info.workerSession.projectId === row.projectId && !info.workerSession.archived)
    return info
  }
  const inspectDelete = async () => {
    const info = deletion.parse(await connection.call(path + 'deletion'))
    check(info.workerSessionId === owner && (!info.selection || (info.selection.workerSessionId === owner && info.selection.projectId === row.projectId)))
    return info
  }
  const currentPlan = async () => {
    const info = plan.parse(await connection.call(path + 'execution-checklist'))
    check((!info.logicalSessionId || info.logicalSessionId === owner) && (!info.checklist || info.checklist.logicalSessionId === owner))
    return info
  }
  const acceptance = async () => {
    const info = statusInfo.parse(await connection.call(path + 'integration-acceptance'))
    check(info.workerSessionId === owner && info.logicalSessionId === owner)
    return info
  }
  const limits = async () => budgets.parse(await connection.call(path + 'verification-budgets')).budgets
  switch (input.op) {
    case 'task': return { kind: 'task', info: await getTask() } as const
    case 'deletion': return { kind: 'deletion', info: await inspectDelete() } as const
    case 'editTask': {
      const {workerSession:task,agents,actions} = await getTask()
      check(actions.edit.available && task.title === input.expectedTitle && task.mainAgentId === input.expectedAgent)
      const renamed = task.title !== input.title
      const reassigned = input.mainAgentId !== task.mainAgentId
      check((renamed || reassigned) && (!reassigned || !!agents?.some(a=>a.id===input.mainAgentId)))
      same()
      const reply = await submit(path + 'update',{requestId:input.requestId,
        ...(renamed && {title:input.title,titleSessionId:key,autoTitleEnabled:false}),
        ...(reassigned && {mainAgentId:input.mainAgentId})})
      check(reply.entityResult?.logicalSessionId === owner)
      return {kind:'changed'} as const
    }
    case 'autoTitle':
    case 'coordination':
    case 'restart':
    case 'delete': {
      const info = await getTask()
      const { requestId } = input
      if (input.op === 'delete') {
        const preview = await inspectDelete()
        check(info.actions.delete.available && preview.status === 'safe' && !preview.blockers.length && !preview.risks.length &&
          input.title === info.workerSession.title && JSON.stringify(preview.selection) === JSON.stringify(input.selection))
      } else check(input.op === 'restart' ? info.actions.restart.available : info.actions.edit.available)
      if (input.op === 'autoTitle') check(info.workerSession.title === input.expectedTitle &&
        info.workerSession.autoTitleEnabled === !input.enabled)
      if (input.op === 'coordination') check(info.workerSession.coordinationEnabled === !input.enabled)
      same()
      const reply = input.op === 'delete' ? await submit(path + 'delete', { requestId, selection: input.selection,
        mode: 'safe', deleteWorktree: false, artifactDisposition: 'retain' }) :
        input.op === 'restart' ? await submit(worker + 'restart', { requestId }) :
        input.op === 'autoTitle' ? await submit(path + 'update', { requestId, autoTitleEnabled: input.enabled }) :
          await submit(path + 'update', { requestId, coordinationEnabled: input.enabled })
      check((reply.entityResult?.logicalSessionId ?? reply.entityResult?.workerSessionId) === owner)
      return { kind: 'changed' } as const
    }
    case 'plan': return { kind: 'plan', info: await currentPlan() } as const
    case 'continuation': {
      const {planId,expectedRevision,operationId,action} = input
      const info = await currentPlan()
      const current = info.checklist?.continuation
      check(info.writesAllowed && info.checklist?.planId === planId && !info.checklist.closed &&
        info.checklist.revision === expectedRevision && current?.generation === input.generation &&
        (action === 'pause' ? current.canPause : current.canResume))
      same()
      const updated = plan.parse(await connection.call(path + 'execution-checklist',{planId,expectedRevision,operationId,action}))
      check(updated.checklist?.logicalSessionId === owner && updated.checklist.planId === planId &&
        updated.checklist.revision > expectedRevision && updated.checklist.continuation &&
        updated.checklist.continuation.generation > input.generation)
      return { kind:'changed' } as const
    }
    case 'step': {
      const { op, ...command } = input
      const info = await currentPlan()
      check(info.writesAllowed && info.checklist?.planId === input.planId && !info.checklist.closed &&
        info.checklist.revision === input.expectedRevision && info.checklist.steps.some(s => s.stepId === input.itemId))
      same()
      const updated = plan.parse(await connection.call(path + 'execution-checklist', { ...command, action: 'status' }))
      check(updated.checklist?.logicalSessionId === owner && updated.checklist.planId === input.planId)
      return { kind: 'changed' } as const
    }
    case 'budgets': return { kind: 'budgets', budgets: await limits(), owner } as const
    case 'budget': {
      const current = (await limits()).find(b => b.instructionId === input.instructionId)
      check(current && current.sessionId === owner && current.workerSessionId === owner && current.instructionId === owner &&
        current.revision === input.revision && current.enabled && !current.stopped && (input.action === 'stop' || current.paused))
      same()
      const reply = z.object({ budget }).parse(await connection.call(path + 'verification-budgets/' + encodeURIComponent(owner) +
        '/' + input.action, { requestId: input.requestId, amount: 1 }))
      check(reply.budget.instructionId === owner && reply.budget.workerSessionId === owner)
      return { kind: 'changed' } as const
    }
    case 'children': {
      const query = new URLSearchParams({ parentLogicalSessionId:owner, includeCompleted:'true', includeArchived:'false', limit:'50' })
      if (input.cursor) query.set('cursor',input.cursor)
      const page = hierarchy.parse(await connection.call('projects/' + encodeURIComponent(row.projectId) + '/session-hierarchy?' + query))
      const valid = (worker?:string|null, logical?:string|null) => (worker ?? logical) === owner && (!logical || logical === owner)
      check(page.scope.projectId === row.projectId && valid(page.scope.parentWorkerSessionId,page.scope.parentLogicalSessionId) &&
        page.workerSessions.every(t => t.projectId === row.projectId && !t.archived && t.id !== owner &&
          (!t.logicalSessionId || t.id === t.logicalSessionId) && valid(t.parentWorkerSessionId,t.parentLogicalSessionId)) &&
        new Set(page.workerSessions.map(t => t.id)).size === page.workerSessions.length &&
        (page.hasMore ? page.workerSessions.length && page.nextCursor && page.nextCursor !== input.cursor : !page.nextCursor))
      return { kind:'children', page } as const
    }
    case 'acceptance': return { kind:'acceptance', info:await acceptance() } as const
    case 'snapshot':
    case 'prepareApproval': {
      const info = await acceptance()
      check(info.hierarchyRevision === input.hierarchyRevision && info.bindingRevision === input.bindingRevision &&
        info.state !== 'not_applicable' && !info.hasUnintegratedChildren)
      same()
      const body = { requestId:input.requestId, expectedHierarchyRevision:input.hierarchyRevision, expectedBindingRevision:input.bindingRevision }
      if (input.op === 'snapshot') {
        const item = z.object({ parentWorkerSessionId:id, parentLogicalSessionId:id, snapshotId:id, parentHeadOid:id })
          .parse(await connection.call(path + 'integration-snapshots',body))
        check(item.parentWorkerSessionId === owner && item.parentLogicalSessionId === owner)
        return { kind:'snapshot', item } as const
      }
      check(info.manualAcceptance && !info.canPromote)
      const item = approval.parse(await connection.call(path + 'integration-acceptance-intents',body))
      same()
      check(item.parentWorkerSessionId === owner && item.parentLogicalSessionId === owner && Date.parse(item.expiresAt) > Date.now() &&
        (!info.currentHeadOid || item.parentHeadOid === info.currentHeadOid))
      for (const [k,v] of approvals) if (Date.parse(v.expiresAt) <= Date.now()) approvals.delete(k)
      if (approvals.size >= 32) approvals.delete(approvals.keys().next().value!)
      approvals.set(owner,item)
      // The server token never enters the web contents or persistent storage.
      const { confirmationToken, ...details } = item
      return { kind:'approval', details } as const
    }
    case 'approve': {
      const item = approvals.get(owner)
      check(item && item.intentId === input.intentId && item.snapshotId === input.snapshotId && item.parentHeadOid === input.head &&
        Date.parse(item.expiresAt) > Date.now() && (item.automatedVerification !== 'failed' || input.acknowledgedAutomatedFailure))
      approvals.delete(owner)
      same()
      const info = statusInfo.parse(await connection.call(path + 'integration-acceptance-confirmations',{
        requestId:input.requestId, snapshotId:input.snapshotId, confirmationToken:item.confirmationToken,
        acknowledgedAutomatedFailure:input.acknowledgedAutomatedFailure
      }))
      check(info.workerSessionId === owner && info.logicalSessionId === owner && info.approvalSource === 'manual_user' &&
        info.acceptedHeadOid === item.parentHeadOid && info.state === 'passed' && info.receiptId)
      return { kind:'changed' } as const
    }
    case 'delivery':
    case 'prepareDelivery':
    case 'acceptDelivery':
    case 'requestRevision':
    case 'retryReview':
    case 'retryDelivery':
    case 'withdrawDelivery': {
      const childId = input.childId
      const isSelf = childId === owner
      const parent = isSelf ? row.parentLogicalSessionId : owner
      check(parent && parent !== childId && /^(logical|session):/.test(childId))
      const childPath = sessionPath(childId)
      const status = async () => {
        const current = childStatus.parse(await connection.call(childPath + 'child-delivery'))
        check(current.workerSessionId === childId && current.logicalSessionId === childId &&
          current.parentWorkerSessionId === parent && current.parentLogicalSessionId === parent)
        const operation = current.operation
        check(!operation || (operation.workerSessionId === childId && operation.parentWorkerSessionId === parent &&
          (!operation.logicalSessionId || operation.logicalSessionId === childId)))
        same()
        return current
      }
      const info = await status()
      if (input.op === 'delivery') return {kind:'delivery',info:isSelf ? {...info,revisionOffer:undefined} : info} as const
      if (input.op === 'requestRevision') {
        check(!isSelf && parent===owner && input.title===info.title && info.revisionOffer?.dispatchId===input.dispatchId &&
          input.revision===info.revisionOffer.revision && (!info.operation || info.operation.state==='withdrawn'))
        pending.delete(childId)
        const ack = z.object({workerSessionId:z.literal(childId),logicalSessionId:z.literal(childId),
          parentLogicalSessionId:z.literal(parent),parentWorkerSessionId:z.literal(parent),requestId:z.literal(input.requestId),
          dispatchId:id,reviewedDispatchId:z.literal(input.dispatchId),status:z.literal('accepted')})
          .parse(await connection.call(childPath+'child-delivery',{action:'request_revision',parentLogicalSessionId:parent,
            requestId:input.requestId,dispatchId:input.dispatchId,revision:input.revision,reason:input.reason,confirmed:true}))
        same()
        check(ack.dispatchId!==input.dispatchId)
        return {kind:'revisionReceipt',dispatchId:ack.dispatchId} as const
      }
      if (input.op === 'retryReview') {
        check(info.retryReviewId === input.dispatchId)
        const result = z.object({workerSessionId:id}).parse(await connection.call(childPath+'child-delivery',
          {action:'retry_review',dispatchId:input.dispatchId}))
        check(result.workerSessionId === childId)
        return {kind:'changed'} as const
      }
      const op = info.operation
      if (input.op === 'retryDelivery' || input.op === 'withdrawDelivery') {
        const withdraw = input.op === 'withdrawDelivery'
        check(op && op.operationId === input.operationId && op.revision === input.revision &&
          (withdraw ? op.withdrawalVersion === input.withdrawalVersion : op.canRetry))
        const route = 'child-deliveries/' + encodeURIComponent(op.operationId)
        const result = delivery.parse(await connection.call(route + (withdraw ? '/withdraw' : '/retry'),
          withdraw ? {withdrawalVersion:input.withdrawalVersion} : {}))
        check(result.workerSessionId === childId && result.operationId === op.operationId && result.parentWorkerSessionId === parent)
        return {kind:'changed'} as const
      }
      check(info.canPreviewArtifacts && input.title === info.title && (!op || op.state === 'completed' || op.state === 'withdrawn'))
      const readPreview = async () => {
        const result = preview.parse(await connection.call(childPath + 'child-delivery?preview=artifacts'))
        check(result.logicalSessionId === childId && result.parentLogicalSessionId === parent)
        same()
        return result
      }
      if (input.op === 'prepareDelivery') {
        pending.delete(childId)
        const req = intent.parse(await connection.call(childPath + 'child-acceptance-intents',{
          requestId:input.requestId, interactionId:input.requestId, uiSurface:'child_delivery_confirmation',
          displayedWorkerSessionId:childId, displayedTaskTitle:info.title }))
        check(req.logicalSessionId === childId && req.workerSessionId === childId && req.parentLogicalSessionId === parent &&
          req.requestId === input.requestId && req.projectId === row.projectId && Date.parse(req.expiresAt) > Date.now())
        const files = await readPreview()
        if (pending.size >= 32) pending.delete(pending.keys().next().value!)
        pending.set(childId,{...req,key,title:info.title,version:JSON.stringify([op?.operationId,op?.revision,files])})
        return {kind:'deliveryPreview', files, title:info.title, childId, requestId:input.requestId, expiresAt:req.expiresAt} as const
      }
      const saved = pending.get(childId)
      check(saved && saved.key === key && saved.title === input.title && saved.requestId === input.requestId &&
        saved.projectId === row.projectId && saved.parentLogicalSessionId === parent && Date.parse(saved.expiresAt) > Date.now())
      pending.delete(childId)
      const files = await readPreview()
      check(Date.parse(saved.expiresAt) > Date.now() && saved.version === JSON.stringify([op?.operationId,op?.revision,files]))
      const envelope = z.object({childDelivery:z.object({workerSessionId:id,parentWorkerSessionId:id,operationId:id})})
        .parse(await connection.call(childPath+'child-acceptance-confirmations',{
          intentToken:saved.intentToken,requestId:saved.requestId,idempotencyKey:'child-acceptance:'+saved.requestId}))
      check(envelope.childDelivery.workerSessionId === childId && envelope.childDelivery.parentWorkerSessionId === parent)
      return {kind:'deliveryReceipt',operationId:envelope.childDelivery.operationId} as const
    }
    case 'reclamation':
    case 'resolveRequest': {
      const params = new URLSearchParams({preview:'history'})
      if (input.cursor) params.set('cursor',input.cursor)
      const page = reclamation.parse(await connection.call(path+'child-deliveries?'+params))
      same()
      check(page.logicalSessionId===owner && (!page.nextCursor || page.nextCursor===page.items.at(-1)?.workerSessionId && page.nextCursor!==input.cursor)
        && new Set(page.items.map(t=>t.workerSessionId)).size===page.items.length &&
        page.items.every(child=>child.workerSessionId!==owner && (!child.logicalSessionId || child.logicalSessionId===child.workerSessionId)))
      if (input.op==='reclamation') return {kind:'reclamation',page} as const
      const {action,childId,dispatchId,updatedAt} = input
      const child = page.items.find(c=>c.workerSessionId===childId)
      check(child && child.title===input.title)
      if (action==='request_reclamation') {
        check(!dispatchId && !updatedAt && child.logicalSessionId===childId && child.disposition==='no_reclamation_request')
        const result = z.object({operationId:id.nullable(),workerSessionId:id,skipped:z.boolean().optional()}).parse(
          await connection.call(sessionPath(childId)+'child-delivery',{action,parentLogicalSessionId:owner}))
        check(result.workerSessionId===childId)
        if (!result.operationId || result.skipped) throw Error('CHILD_RECLAMATION_SKIPPED')
      } else if (action==='reconcile_history') {
        check(dispatchId && dispatchId===child.requestId && child.disposition==='request_only')
        const result = z.object({results:z.array(z.object({id,handled:z.boolean()})).length(1)}).parse(
          await connection.call(path+'child-deliveries',{action,requestIds:[dispatchId]}))
        check(result.results[0].id===dispatchId)
        if (!result.results[0].handled) throw Error('CHILD_REQUEST_CHANGED')
      } else {
        check(dispatchId && updatedAt && (action==='retry_creation'
          ? child.disposition==='not_started' && child.createId===dispatchId && child.createUpdatedAt===updatedAt
          : child.amendmentId===dispatchId && child.amendmentUpdatedAt===updatedAt))
        const result = z.object({dispatchId:id,status:id}).parse(await connection.call(path+'child-deliveries',{action,dispatchId,updatedAt}))
        check(result.dispatchId===dispatchId && (action!=='cancel_amendment' || result.status==='cancelled'))
      }
      same()
      return {kind:'changed'} as const
    }
    case 'deliveries': {
      const page = deliveries.parse(await connection.call(path + 'child-deliveries' +
        (input.cursor ? '?' + new URLSearchParams({ cursor: input.cursor }) : '')))
      check(page.items.every(d => d.parentWorkerSessionId === owner && d.workerSessionId !== owner &&
        (!d.logicalSessionId || d.logicalSessionId === d.workerSessionId)) && (!page.nextCursor || page.nextCursor !== input.cursor))
      return { kind: 'deliveries', page } as const
    }
  }
}
export type SessionResult = Awaited<ReturnType<typeof sessionAction>>

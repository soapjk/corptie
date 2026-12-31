import { deliveryOperations, localDelivery, type DeliveryConfirmation } from './localDelivery'
import { z } from 'zod'
import { id } from '../client/session'
import type { Host } from '../bridge/api'
import type { Connection } from './connection'
import type { Inventory } from '../bridge/management'

const text = z.string().min(1).max(1024)
const confirmed = z.literal(true)
const jobTarget = { jobId:id, status:id, fingerprint:text, confirmed }
const rollbackTarget = z.object({ worktreeId:id, branchName:text, baselineHead:id, currentHead:id, mode:id,
  changedFiles:z.array(z.string()), ownedCommits:z.array(id), additionalCommits:z.array(id),
  requiresPreservation:z.boolean(), published:z.boolean().optional(), restoresLocalChanges:z.boolean().optional() })
const rollback = z.object({ id:z.uuid(), jobId:id, targets:z.array(rollbackTarget) })
export function canRollback(targets:z.infer<typeof rollbackTarget>[]) {
  return targets.length > 0 && targets.every(t => ['restore_baseline','already_restored'].includes(t.mode) &&
    !t.requiresPreservation && !t.published && !t.additionalCommits.length && !t.changedFiles.length)
}
const collision = z.object({
  fingerprint:text, draftRevision:z.int().nonnegative(), total:z.int().positive(), selectedCount:z.int().nonnegative(),
  offset:z.int().nonnegative(), differentFiles:z.array(z.string()).max(100),
  selections:z.record(z.string(),z.enum(['parent','source','merged']))
})
const collisionTarget = { jobId:id, fingerprint:text, review:text, draftRevision:z.int().nonnegative(), offset:z.int().nonnegative().multipleOf(100) }
const collisionFile = z.string().min(1).max(4096).refine(p =>
  !/[\\\x00-\x1f:]/.test(p) && !p.split('/').some(part => !part || part === '.' || part === '..'))
const documentAction = z.enum(['ignore','delete'])
const decisions = z.array(z.strictObject({path:collisionFile,action:documentAction})).min(1).max(500)
  .refine(items => new Set(items.map(f=>f.path)).size === items.length)
const documents = z.array(z.object({path:collisionFile,supportedActions:z.array(z.string()).default([]),
  appliedAction:z.string().nullish()}))
const choice = z.union([
  z.strictObject({path:collisionFile,choice:z.enum(['parent','source'])}),
  z.strictObject({path:collisionFile,choice:z.literal('merged'),text:z.string().max(131072)
    .refine(t => !t.includes('\0') && Buffer.byteLength(t) <= 131072)})
])
const tip = z.strictObject({ name: text, headOid: id })
const target = { tree: id, head: id, branch: text }
const serviceStatus = z.object({ state:z.string(), freshness:z.string(),
  running:z.boolean().nullish(), runningBranch:z.string().nullish(), healthy:z.boolean().nullish() })
const integration = { sourceWorktreeIds: z.array(id).min(1).max(64), targetWorktreeId: id,
  operationType: z.enum(['integrate','one_way_sync','converge']) }
export const repositoryOperation = z.discriminatedUnion('op', [
  ...deliveryOperations,
  z.strictObject({ op:z.literal('files'), tree:id }),
  z.strictObject({ op:z.literal('diff'), tree:id, path: z.string().min(1).max(4096)
    .refine(path => !/[\\\x00-\x1f]/.test(path) && !path.split('/').some(part => !part || part === '.' || part === '..')) }),
  z.strictObject({ op:z.literal('compare'), branch:text }),
  z.strictObject({ op:z.literal('checkout'), tip, confirmed }),
  z.strictObject({ op:z.literal('cleanup'), tip, target:tip, confirmed }),
  z.strictObject({ op:z.literal('review'), ...target }),
  z.strictObject({ op:z.literal('generate'), ...target }),
  z.strictObject({ op:z.literal('commit'), ...target, reviewId:id, decisions:decisions.optional(), privateFilesDecision:z.enum(['ignore','include']).optional(), commitMessage:z.string().trim().min(1).max(16000), confirmed }),
  z.strictObject({ op:z.literal('candidate'), ...integration }),
  z.strictObject({ op:z.literal('integrate'), ...integration, candidateId:id, candidateFingerprint:text,
    idempotencyKey:z.uuid(), confirmed }),
  z.strictObject({ op:z.literal('job'), jobId:id }),
  z.strictObject({ op:z.literal('collisionPage'), ...collisionTarget, path:collisionFile.optional() }),
  z.strictObject({ op:z.literal('collisionSave'), ...collisionTarget, file:choice, confirmed }),
  z.strictObject({ op:z.literal('collisionApply'), ...collisionTarget, confirmed }),
  z.strictObject({ op:z.literal('rollbackPreview'), ...jobTarget }),
  z.strictObject({ op:z.literal('rollback'), ...jobTarget, reviewId:z.uuid() }),
  z.strictObject({ op:z.literal('prepareDocuments'), ...jobTarget,updatedAt:text }),
  z.strictObject({ op:z.literal('resolveDocuments'), ...jobTarget,updatedAt:text,blockerId:id,version:z.int().positive(),decisions }),
  z.strictObject({ op:z.literal('keepIgnored'), ...jobTarget,updatedAt:text,residueId:id,paths:z.array(collisionFile).min(1).max(500) }),
  z.strictObject({ op:z.literal('jobAction'), ...jobTarget, updatedAt:text, phase:text, action:z.enum(['retry','cancel','resume','resolve-conflict']) }),
  z.strictObject({ op:z.literal('state'), tree:id }),
  z.strictObject({ op:z.literal('repair'), tree:id, confirmed }),
  z.strictObject({ op:z.literal('service') }),
  z.strictObject({ op:z.literal('serviceAction'), action:z.enum(['start','stop','restart']), expected:serviceStatus.strict(), confirmed }),
  z.strictObject({ op:z.literal('pushStatus'), tree:id })
])
export type RepositoryOperation = z.infer<typeof repositoryOperation>
const file = z.object({ path:z.string(), status:z.string(), original:z.string().nullish() })
const patch = z.object({ text:z.string(), truncated:z.boolean() }).nullish()
const branch = z.object({ name:text, headOid:id, worktreeId:id.nullish(), worktreePath:z.string().nullish(),
  pendingIntegration:z.boolean(), canDeleteMerged:z.boolean().optional(),
  mainComparison:z.object({ target:text, targetHeadOid:id, ahead:z.int(), behind:z.int() }).nullish() })
const compare = z.object({ name:text, ahead:z.int(), behind:z.int(), isProjectMaintenance:z.boolean().optional() })
const service = z.object({ repositoryId:id, service:serviceStatus,
  toolset:z.object({ installed:z.boolean(), configured:z.boolean(), compatible:z.boolean() }) })
const review = z.object({ reviewId:id, protectedPaths:z.array(z.string()), requiresDecision:z.boolean(), localSymlinkPaths:z.array(z.string()).default([]),
  commitPolicyBlocker:z.object({id,files:documents}).nullish() })
const plan = z.object({ operationType:z.string().nullish(), blockingRisks:z.array(z.object({ code:z.string(), message:z.string().optional() })),
  items:z.array(z.object({ worktreeId:id, branchName:z.string().nullish(), statusSummary:z.string(), dirty:z.boolean(),
    changedFiles:z.array(z.string()) })) })
const job = z.object({ id, repositoryId:id, status:id, phase:z.string(), planFingerprint:text, plan,
  commitPolicyBlocker:z.object({id,worktreeId:id,version:z.int().positive(),files:documents}).nullish(),
  commitPolicyResidue:z.object({id,worktreeId:id,paths:z.array(collisionFile),supportedActions:z.array(z.string())}).nullish(),
  collisionReview:collision.nullish(), conflictResolution:z.object({ status:z.string().nullish() }).nullish(),
  availableActions:z.array(z.string()).nullish(), errorSummary:z.string().nullish(), updatedAt:z.string() })
const candidate = z.object({ id, repositoryId:id, planFingerprint:text, operationType:z.string(),
  sourceWorktreeIds:z.array(id), targetWorktreeId:id, plan, noWorkRequired:z.boolean() })
const key = encodeURIComponent
function check(ok: unknown): asserts ok { if (!ok) throw Error('WORKTREE_HEAD_CHANGED') }

export async function repositoryAction(transport: Pick<Connection,'call'>, host: Host, repository:string,
  input:RepositoryOperation, inventory:()=>Promise<Inventory>, confirm?:DeliveryConfirmation) {
  if (!host.online || host.readOnly || !host.controls || !host.controlWrite || !host.worktrees) throw Error('CAPABILITY_UNAVAILABLE')
  const call = transport.call.bind(transport)
  const root = 'worktrees/repositories/' + key(id.parse(repository))
  const path = 'tree' in input ? root + '/worktrees/' + key(input.tree) : root
  const list = async () => z.object({ branches:z.array(branch) }).parse(await call(root + '/branches')).branches
  const readJob = (value:unknown, expected?:string) => {
    const data = z.object({ job }).parse(value).job
    check(data.repositoryId === repository && (!expected || expected === data.id))
    return { kind:'job', job:data } as const
  }
  switch (input.op) {
    case 'reviewCommit':
    case 'reviewPush':
    case 'reviewJobFiles':
    case 'applyDelivery': {
      if (!host.local || !host.localDelivery || host.demo) throw Error('CAPABILITY_UNAVAILABLE')
      const value=await localDelivery(transport,host.scope,repository,input,confirm)
      return value.kind==='jobResponse' ? readJob(value.raw,value.jobId) : value
    }
    case 'files': return { kind:'files', ...z.object({ files:z.array(file) }).parse(await call(path + '/diff')) } as const
    case 'diff': return { kind:'diff', diff:z.object({ staged:patch, working:patch, kind:z.string().optional() })
      .parse(await call(path + '/diff?' + new URLSearchParams({ path:input.path }))) } as const
    case 'state':
    case 'repair': return { kind:'state', info:z.object({ state:z.string(), code:z.string().nullish() })
      .parse(await call(path + '/local-state', input.op === 'repair' ? {} : undefined)) } as const
    case 'compare': {
      const [rows, comparisons] = await Promise.all([list(), call(root + '/branches?' + new URLSearchParams({ comparisonTarget:input.branch }))])
      const counts = new Map(z.array(compare).parse(comparisons).map(c => [c.name,c]))
      return { kind:'compare', rows:rows.map(({ name,headOid,worktreePath,worktreeId,canDeleteMerged,mainComparison:main,pendingIntegration }) => ({
        name, headOid, comparison:counts.get(name), attached:!!(worktreePath || worktreeId),
        cleanup:canDeleteMerged && !worktreePath && !worktreeId && !pendingIntegration && main?.ahead === 0 &&
          main.target !== name && main.behind >= 0 ? { name:main.target, headOid:main.targetHeadOid } : undefined
      })) } as const
    }
    case 'checkout':
    case 'cleanup': {
      const selected = (await list()).find(r => r.name === input.tip.name)
      check(selected && !selected.worktreeId && !selected.worktreePath && selected.headOid === input.tip.headOid && !selected.pendingIntegration)
      if (input.op === 'cleanup') {
        const main = selected.mainComparison
        check(selected.canDeleteMerged && main && main.target !== selected.name && main.ahead === 0 && main.behind >= 0 &&
          main.target === input.target.name && main.targetHeadOid === input.target.headOid)
        const result = z.object({ deleted:z.array(text) }).parse(await call(root + '/branches',
          { action:'delete_merged', target:input.target, branches:[input.tip] }))
        check(result.deleted.length === 1 && result.deleted[0] === selected.name)
      } else z.object({ worktreeId:id }).parse(await call(root + '/branches', { action:'checkout', branch:selected.name }))
      return { kind:'done' } as const
    }
    case 'pushStatus': return { kind:'pushStatus', info:z.object({ gitHubPush:z.object({
      available:z.boolean(), pending:z.boolean(), branch:z.string().nullish(), unpushedCommitCount:z.int() }).nullish() })
      .parse(await call(path + '/github-push-status')).gitHubPush } as const
    case 'serviceAction':
    case 'service': {
      const readService=async()=>{
        const info=service.parse(await call(root + '/development-service'))
        check(info.repositoryId===repository)
        return info
      }
      const before=await readService()
      if (input.op==='service') return {kind:'service',info:before} as const
      if (!before.toolset.configured || !before.toolset.compatible ||
          JSON.stringify(before.service)!==JSON.stringify(input.expected) ||
          before.service.running!==(input.action!=='start')) throw Error('DEV_SERVICE_CHANGED')
      await call(root + '/development-service/actions/' + input.action, {}).catch(()=>{
        throw Error('DEV_SERVICE_UNCONFIRMED')
      })
      const info=await readService()
      if (input.action==='stop' ? info.service.running!==false :
        info.service.running!==true || info.service.healthy===false) throw Error('DEV_SERVICE_UNCONFIRMED')
      return { kind:'service', info } as const
    }
    case 'review':
    case 'generate':
    case 'commit': {
      const data = await inventory()
      const current = data.trees.find(t => t.id === input.tree)
      check(data.writable && current?.dirty && !current.managed && current.availability === 'available' &&
        current.headOid === input.head && current.branchName === input.branch)
      const action = input.op === 'generate' ? 'commit-message' : input.op === 'review' ? 'commit-prepare' : 'commit'
      const raw = await call(root + '/workspaces/' + key(input.tree) + '/actions/' + action,
        input.op === 'commit' ? { reviewId:input.reviewId, commitMessage:input.commitMessage, expectedBranchName:input.branch,
          ...(input.decisions && {decisions:input.decisions}),
          ...(input.privateFilesDecision && {privateFilesDecision:input.privateFilesDecision}) } : {})
      const envelope = z.object({ repositoryId:z.literal(repository), workspaceId:z.literal(input.tree),
        action:z.literal(action), result:z.unknown() }).parse(raw)
      if (input.op === 'generate') return { kind:'generate', message:z.object({ commitMessage:z.string() }).parse(envelope.result).commitMessage } as const
      if (input.op === 'review') {
        const info = review.parse(envelope.result)
        if (info.commitPolicyBlocker) check(info.commitPolicyBlocker.id===info.reviewId)
        const diff = z.object({files:z.array(file)}).parse(await call(path + '/diff'))
        check(diff.files.length > 0)
        return { kind:'review', info, files:diff.files } as const
      }
      return { kind:'done' } as const
    }
    case 'candidate':
    case 'integrate': {
      const { sourceWorktreeIds:sources, targetWorktreeId:destination, operationType } = input
      const data = await inventory()
      check(data.writable && new Set(sources).size === sources.length && !sources.includes(destination))
      const attached = [destination,...sources].map(id => data.trees.find(t => t.id === id))
      check(attached.every(t => t && !t.managed && t.availability === 'available' && !!t.headOid && !!t.branchName) &&
        attached.slice(1).every(t => !t?.maintenance))
      const plan = { sourceWorktreeIds:sources, targetWorktreeId:destination, operationType }
      if (input.op === 'candidate') {
        const item = z.object({ candidate }).parse(await call(root + '/integration-candidates', plan)).candidate
        check(item.repositoryId === repository && item.targetWorktreeId === destination &&
          item.operationType === operationType && item.sourceWorktreeIds.length === sources.length && sources.every(s => item.sourceWorktreeIds.includes(s)))
        return { kind:'candidate', item } as const
      }
      return readJob(await call(root + '/integration-jobs', { ...plan, candidateId:input.candidateId,
        candidateFingerprint:input.candidateFingerprint, idempotencyKey:input.idempotencyKey, commitProtectionDecisions:[] }))
    }
    case 'collisionPage':
    case 'collisionSave':
    case 'collisionApply': {
      const base = 'worktrees/jobs/' + key(input.jobId)
      const {job:current} = readJob(await call(base),input.jobId)
      const review = current.collisionReview
      check(current.planFingerprint === input.fingerprint && current.status === 'paused' &&
        current.conflictResolution?.status !== 'running' && review && review.fingerprint === input.review &&
        review.draftRevision === input.draftRevision && input.offset < review.total)
      const args = { fingerprint:review.fingerprint, draftRevision:review.draftRevision, offset:input.offset }
      const endpoint = base + '/actions/decide-collision'
      if (input.op === 'collisionApply') {
        check(review.selectedCount === review.total)
        return readJob(await call(endpoint,{ ...args, mode:'apply', files:[] }),input.jobId)
      }
      const name = input.op === 'collisionSave' ? input.file.path : input.path
      if (name) {
        const visible = input.offset === review.offset ? review :
          readJob(await call(endpoint,{ ...args, mode:'page' }),input.jobId).job.collisionReview
        check(visible && visible.offset === input.offset && visible.fingerprint === args.fingerprint &&
          visible.draftRevision === args.draftRevision && visible.differentFiles.includes(name))
      }
      const response = await call(endpoint,input.op === 'collisionSave' ? { ...args, mode:'save', files:[input.file] }
        : name ? { ...args, mode:'text', path:name } : { ...args, mode:'page' })
      const value = readJob(response,input.jobId)
      const updated = value.job.collisionReview
      check(value.job.status === 'paused' && value.job.planFingerprint === input.fingerprint &&
        updated && updated.fingerprint === args.fingerprint && updated.offset === args.offset &&
        updated.draftRevision === args.draftRevision + (input.op === 'collisionSave' ? 1 : 0))
      if (input.op === 'collisionSave') check(updated.selections[input.file.path] === input.file.choice)
      if (input.op === 'collisionPage' && name) {
        const {mergeText} = z.object({mergeText:z.object({parent:z.string().max(65536),source:z.string().max(65536),
          merged:z.string().max(131072).optional()})}).parse((response as {job:unknown}).job)
        return { ...value, editor:{ path:name,...mergeText } } as const
      }
      return value
    }
    case 'job':
    case 'rollbackPreview':
    case 'rollback':
    case 'prepareDocuments':
    case 'resolveDocuments':
    case 'keepIgnored':
    case 'jobAction': {
      const base = 'worktrees/jobs/' + key(input.jobId)
      const value = readJob(await call(base), input.jobId)
      if (input.op === 'job') {
        if (value.job.phase !== 'outcome_unknown') return value
        const current = await inventory()
        const confirmed = readJob(await call(base),input.jobId)
        check(confirmed.job.updatedAt === value.job.updatedAt && confirmed.job.phase === value.job.phase &&
          confirmed.job.planFingerprint===value.job.planFingerprint)
        return {...confirmed,outcome:value.job.plan.items.map(item=>{
          const tree = current.trees.find(t=>t.id===item.worktreeId)
          return {id:item.worktreeId,branch:tree?.branchName,head:tree?.headOid,dirty:tree?.dirty,availability:tree?.availability}
        })} as const
      }
      check(value.job.status === input.status && input.fingerprint === value.job.planFingerprint)
      if (input.op === 'rollbackPreview') {
        check(value.job.availableActions?.some(a => a === 'cancel' || a === 'rollback') &&
          !['awaiting_confirmation','canceled'].includes(value.job.status))
        const response = await call(base + '/actions/cancel-preview',{})
        const current = readJob(response,input.jobId)
        const { rollback:review } = z.object({ rollback:rollback.nullish() }).parse(response)
        if (!review) return current
        check(review.jobId === input.jobId && current.job.phase === 'rollback_review' && current.job.status === 'paused')
        return {kind:'rollbackPreview', job:current.job, review, allowed:canRollback(review.targets)} as const
      }
      if (input.op === 'rollback') {
        check(value.job.availableActions?.includes('rollback') && value.job.phase === 'rollback_review')
        // Never opt into destroying uncommitted changes, published history or
        // unrelated commits. The server checks every target again under lock.
        return readJob(await call(base + '/actions/rollback',{ reviewId:input.reviewId, confirmed:true,
          discardChanges:false,includeAdditionalCommits:false }),input.jobId)
      }
      const current = value.job
      check(current.updatedAt === input.updatedAt && host.online && !host.readOnly && host.controlWrite && host.worktrees)
      if (input.op === 'prepareDocuments' || input.op === 'resolveDocuments') {
        check(current.status==='paused' && current.availableActions?.includes('resolve_commit_policy'))
        const blocker=current.commitPolicyBlocker
        if (input.op === 'prepareDocuments') {
          check(!blocker)
          return readJob(await call(base+'/actions/commit-policy-prepare',{}),input.jobId)
        }
        check(blocker && current.phase==='awaiting_commit_policy_resolution' && input.blockerId===blocker.id && input.version===blocker.version)
        const choices=new Map(input.decisions.map(item=>[item.path,item.action]))
        check(choices.size===blocker.files.length && blocker.files.every(file=>{
          const choice=choices.get(file.path)
          return !!choice && file.supportedActions.includes(choice) && (!file.appliedAction || file.appliedAction===choice)
        }))
        return readJob(await call(base+'/actions/commit-policy-decisions',{
          blockerId:blocker.id,version:blocker.version,decisions:input.decisions
        }),input.jobId)
      }
      if (input.op === 'keepIgnored') {
        const residue=current.commitPolicyResidue
        check(current.status==='paused' && current.availableActions?.includes('resolve_commit_policy_residue') &&
          residue && input.residueId===residue.id && residue.supportedActions.includes('keep_ignore') &&
          residue.paths.length === input.paths.length && residue.paths.every((p,i)=>p===input.paths[i]))
        return readJob(await call(base+'/actions/commit-policy-residue',{
          decisions:residue.paths.map(path=>({path,action:'keep_ignore'}))
        }),input.jobId)
      }
      check(input.phase===current.phase && current.availableActions?.includes(
        input.action==='resolve-conflict' ? 'resolve_conflict_with_agent' : input.action))
      return readJob(await call(base + '/actions/' + input.action, input.action === 'cancel' ? { replan:false } : {}), input.jobId)
    }
  }
}
export type RepositoryResult = Awaited<ReturnType<typeof repositoryAction>>

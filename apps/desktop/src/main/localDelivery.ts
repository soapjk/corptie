import { uiText } from '../bridge/locale'
import { z } from 'zod'
import { id } from '../client/session'
import type { Connection } from './connection'

const name = z.string().min(1).max(1024).regex(/^[^\x00-\x1f\u202a-\u202e\u2066-\u2069]+$/)
const path = z.string().min(1).max(4096).refine(value =>
  !/[\\:\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value) && !value.split('/').some(p=>!p || p==='.' || p==='..'))
const target = { tree:id, head:id, branch:name }
const decision = z.enum(['ignore','delete','artifact','track','keep_ignore'])
const documents = {decisions:z.array(z.strictObject({path,action:decision})).max(500),projectId:id.optional()}
const choice = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('commit'),...documents,message:z.string().trim().min(1).max(16000),
    privateFilesDecision:z.enum(['ignore','include']).optional()}),
  z.strictObject({kind:z.enum(['integration','residue']),...documents}),
  z.strictObject({kind:z.literal('push')})
])
export const deliveryOperations = [
  z.strictObject({op:z.literal('reviewCommit'),...target}),
  z.strictObject({op:z.literal('reviewPush'),...target}),
  z.strictObject({op:z.literal('reviewJobFiles'),jobId:id,fingerprint:name,updatedAt:name,blockerId:id}),
  z.strictObject({op:z.literal('applyDelivery'),token:z.uuid(),choice,confirmed:z.literal(true)})
] as const
type Operation = z.infer<typeof deliveryOperations[number]>
const policy = {
  branch:name,files:z.array(z.object({path,contentHash:z.string().regex(/^[0-9a-f]{64}$/),
    appliedAction:decision.nullish(),supportedActions:z.array(decision)})).max(500),
  owners:z.array(z.object({projectId:id,title:z.string(),sessionId:id.nullish()}))
}
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const review = z.discriminatedUnion('mode',[
  z.object({mode:z.literal('commit'),token:z.uuid(),...policy,commit:z.object({requiresDecision:z.boolean(),
    protectedPaths:z.array(z.string()),localSymlinkPaths:z.array(z.string()),
    changes:z.array(z.object({path:z.string(),status:z.string()})).min(1)})}),
  z.object({mode:z.enum(['integration','residue']),token:z.uuid(),...policy,jobId:id,destination:name.nullish()}),
  z.object({mode:z.literal('push'),token:z.uuid(),summary:z.object({head:sha,branch:name,repo:name,remote:name,upstream:name,
    login:name,base:sha,objectCount:z.int().nonnegative(),commits:z.array(z.object({sha,subject:z.string().max(256)})).max(256)})})
])
export type DeliveryReview = z.infer<typeof review>
export type DeliveryChoice = z.infer<typeof choice>
export type DeliveryConfirmation = (message:string,detail:string,accept:string)=>Promise<boolean>
type Transport = Pick<Connection,'call'>
const previews = new WeakMap<Transport,Map<string,{scope:string;repository:string;value:DeliveryReview}>>()
function check(value:unknown):asserts value {
  if (!value) throw Error('COMMIT_REVIEW_CHANGED')
}
const labels = {ignore:uiText('忽略', "Ignore"),keep_ignore:uiText('保留忽略', "Keep ignored"),delete:uiText('删除', "Delete"),artifact:uiText('归档并移除原件', "Archive and remove original"),track:uiText('归档并允许 Git 跟踪', "Archive and allow Git tracking")}

async function confirmReviewed(value:DeliveryReview,input:DeliveryChoice,confirm:DeliveryConfirmation) {
  check(input.kind===value.mode)
  if (value.mode==='push') {
    const s=value.summary
    check(s.commits.length && s.commits.at(-1)?.sha===s.head)
    return confirm(uiText('用 ', "Use ")+s.login+uiText(' 推送 ', " to push ")+s.commits.length+uiText(' 个已有提交？', " existing commits?"),
      [s.branch+' → '+s.repo+' / '+s.upstream+' ('+s.remote+')',s.base+' → '+s.head,
        uiText('会先将对象上传至 GitHub。即使分支更新失败，已上传的对象也可能保留。不会提交工作区改动或强制更新分支。', "Objects uploaded to GitHub may remain even if the branch update fails. This does not commit workspace changes or force an update.")].join('\n'),uiText('推送', "Push"))
  }
  check(input.kind!=='push' && input.decisions.length===value.files.length)
  const byPath=new Map(input.decisions.map(d=>[d.path,d.action]))
  check(byPath.size===value.files.length)
  const lines:string[]=[]
  let needsOwner=false
  for (const f of value.files) {
    const action=byPath.get(f.path)
    check(action && f.supportedActions.includes(action) && (!f.appliedAction || f.appliedAction===action))
    if (f.appliedAction) continue
    if (action==='track'||action==='artifact') needsOwner=true
    lines.push(labels[action]+' · '+f.path+'\n'+f.contentHash)
  }
  const owner=value.owners.find(o=>o.projectId===input.projectId)
  check(needsOwner ? owner : input.projectId===undefined)
  if (owner) lines.unshift(uiText('归属项目 ', "Owning project ")+owner.projectId+(owner.sessionId?uiText(' · 会话 ', " · Session ")+owner.sessionId:''))
  let accept:string=uiText('继续集成', "Resume integration")
  if (value.mode==='commit') {
    check(input.kind==='commit')
    const c=value.commit
    check(c.requiresDecision ? input.privateFilesDecision==='ignore' ||
      (input.privateFilesDecision==='include' && !c.localSymlinkPaths.length) : !input.privateFilesDecision)
    if (input.privateFilesDecision) lines.unshift((input.privateFilesDecision==='include'?uiText('包含本地配置', "Include local settings"):uiText('忽略本地配置', "Ignore local settings"))+' · '+c.protectedPaths.join('、'))
    lines.unshift(uiText('已审阅 ', "Reviewed ")+c.changes.length+uiText(' 项改动。此操作不会推送。', " changes. This will not push."))
    accept=uiText('提交', "Commit")
  } else lines.unshift(uiText('作业 ', "Job ")+value.jobId+uiText(' · 目标 ', " · Target ")+(value.destination ?? uiText('当前集成计划', "Current integration plan"))+uiText('。跟踪授权覆盖本次计划的集成目标。', ". Tracking includes the integration targets in this plan."))
  return confirm(uiText('确认对「', "Confirm actions on 「")+value.branch+uiText('」执行以下操作并', "」 and ")+accept+'？',lines.join('\n'),accept)
}

export async function localDelivery(transport:Transport,scope:string,repository:string,input:Operation,confirm?:DeliveryConfirmation) {
  const send=()=>transport.call('worktrees/local',{repositoryId:repository,...input})
  let pending=previews.get(transport)
  if (!pending) { pending=new Map(); previews.set(transport,pending) }
  if (input.op!=='applyDelivery') {
    const value=review.parse(await send())
    if (input.op==='reviewPush') check(value.mode==='push' && value.summary.head===input.head && value.summary.branch===input.branch)
    else if (input.op==='reviewCommit') check(value.mode==='commit' && value.branch===input.branch)
    else check('jobId' in value && value.jobId===input.jobId)
    if (pending.size>=64) pending.delete(pending.keys().next().value!)
    pending.set(value.token,{scope,repository,value})
    return {kind:'delivery',review:value} as const
  }
  const prior=pending.get(input.token)
  check(prior && prior.scope===scope && prior.repository===repository && confirm)
  const value=prior.value
  if (!await confirmReviewed(value,input.choice,confirm)) return {kind:'deliveryCancelled'} as const
  check(pending.delete(input.token))
  const raw=await send()
  if ('jobId' in value) return {kind:'jobResponse',raw,jobId:value.jobId} as const
  if (value.mode==='push') {
    check(z.object({published:sha}).parse(raw).published===value.summary.head)
    return {kind:'delivered',message:uiText('已推送到 ', "Pushed to ")+value.summary.repo+' / '+value.summary.upstream} as const
  }
  return {kind:'delivered',message:z.object({committed:z.boolean()}).parse(raw).committed ?
    uiText('提交已完成。需要推送时，请单独审阅远端。', "Commit complete. Review the remote separately before pushing."):uiText('文档已处理，没有剩余改动需要提交。', "Documents processed. No remaining changes to commit.")} as const
}

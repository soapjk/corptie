import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {repositoryAction,repositoryOperation} from '../src/main/repository'
import {DocumentReview,PushReview} from '../src/renderer/features/management/RepositoryActions'
import type {DeliveryConfirmation,DeliveryReview} from '../src/main/localDelivery'

const host={scope:randomUUID(),name:'local',online:true,chat:true,tasks:true,demo:false,local:true,
  controls:true,controlWrite:true,worktrees:true,localDelivery:true}
const no=async():Promise<never>=>assert.fail('unexpected call')
const target={tree:'tree',head:'1'.repeat(40),branch:'dev/ui'}
const doc={path:'release.md',contentHash:'4'.repeat(64),supportedActions:['ignore','delete','artifact','track'] as const}
const ticket:Extract<DeliveryReview,{mode:'commit'}>={mode:'commit',token:randomUUID(),branch:target.branch,
  commit:{changes:[{path:doc.path,status:'A'}],requiresDecision:true,protectedPaths:['preferences'],localSymlinkPaths:[]},
  files:[{...doc,supportedActions:[...doc.supportedActions]}],owners:[{projectId:'p',title:'My Work'}]}
const review={op:'reviewCommit',...target}
const choice={kind:'commit',decisions:[{path:doc.path,action:'track'}],projectId:'p',privateFilesDecision:'ignore',message:'Reviewed'}
const apply={op:'applyDelivery',confirmed:true,token:ticket.token,choice}
function setup(value:DeliveryReview=ticket) {
  const writes:unknown[]=[]
  const transport={call:async(path:string,body?:unknown)=>{
    assert.equal(path,'worktrees/local')
    const input=body as {repositoryId:string;op:string}
    assert.equal(input.repositoryId,'r')
    if(input.op!=='applyDelivery')return structuredClone(value)
    writes.push(input)
    if(value.mode==='push')return {published:value.summary.head}
    if(value.mode==='commit')return {committed:true}
    return {job:{id:value.jobId,repositoryId:'r',phase:'resume',status:'queued',planFingerprint:'plan',
      plan:{blockingRisks:[],items:[]},updatedAt:'today'}}
  }}
  const run=(input:unknown,confirm:DeliveryConfirmation=no,owner=host,repo='r')=>
    repositoryAction(transport,owner,repo,repositoryOperation.parse(input),no,confirm)
  return {run,writes}
}
test('desktop delivery requires local ownership, matching ticket and explicit native approval, including after cancellation',async()=>{
  const {run,writes}=setup()
  for(const override of [{local:false},{localDelivery:false},{demo:true},{controlWrite:false}])
    await assert.rejects(run(review,no,{...host,...override}),/CAPABILITY_UNAVAILABLE/)
  await assert.rejects(run(apply),/COMMIT_REVIEW_CHANGED/)
  const result=await run(review)
  assert.equal(result.kind,'delivery')
  await assert.rejects(run(apply,no,{...host,scope:randomUUID()}),/COMMIT_REVIEW_CHANGED/)
  await assert.rejects(run(apply,no,host,'another'),/COMMIT_REVIEW_CHANGED/)
  for (const patch of [{projectId:'other'},{decisions:[]},{decisions:[{path:'new.md',action:'track'}]},{privateFilesDecision:undefined}])
    await assert.rejects(run({...apply,choice:{...choice,...patch}}),/COMMIT_REVIEW_CHANGED/)
  assert.equal((await run(apply,async()=>false)).kind,'deliveryCancelled')
  assert.equal(writes.length,0)
  const approved=await run(apply,async(title,detail,accept)=>{
    assert.match(title,/dev\/ui/)
    assert.ok(detail.includes('归档并允许 Git 跟踪 · '+doc.path) && detail.includes(doc.contentHash))
    assert.match(detail,/忽略本地配置/)
    assert.equal(accept,'提交')
    return true
  })
  assert.equal(approved.kind,'delivered')
  await assert.rejects(run(apply),/COMMIT_REVIEW_CHANGED/)
  assert.equal(writes.length,1)
  assert.equal(repositoryOperation.safeParse({...apply,choice:{...choice,actorId:'forged'}}).success,false)
  assert.equal(repositoryOperation.safeParse({...apply,confirmed:false}).success,false)
})
test('desktop delivery binds integration review to exact job and residue decisions',async()=>{
  const {run,writes}=setup({mode:'residue',jobId:'job',branch:'topic',token:ticket.token,
    files:[{...doc,supportedActions:['track','keep_ignore']}],owners:ticket.owners,destination:'main'})
  const input={op:'reviewJobFiles',fingerprint:'fp',updatedAt:'today',blockerId:'b',jobId:'job'}
  await assert.rejects(run({...input,jobId:'other'}),/COMMIT_REVIEW_CHANGED/)
  await run(input)
  await assert.rejects(run(apply),/COMMIT_REVIEW_CHANGED/)
  const out=await run({...apply,choice:{kind:'residue',projectId:'p',decisions:choice.decisions}},
    async(_,detail)=>detail.includes('目标 main'))
  assert.equal(out.kind,'job')
  assert.equal(writes.length,1)
})
const push:Extract<DeliveryReview,{mode:'push'}>={mode:'push',token:randomUUID(),summary:{
  branch:target.branch,head:target.head,remote:'origin',repo:'team/repo',upstream:'main',login:'alice',base:'0'.repeat(40),
  objectCount:4,commits:[{sha:target.head,subject:'review'}]}}
test('desktop push needs separate approval and never accepts caller URLs, commands or force',async()=>{
  const {run,writes}=setup(push)
  const submit={...apply,token:push.token,choice:{kind:'push'}}
  for(const bad of [{url:'example'},{command:'x'},{force:true}])
    assert.equal(repositoryOperation.safeParse({...submit,choice:{...submit.choice,...bad}}).success,false)
  await assert.rejects(run({op:'reviewPush',...target,head:'wrong'}),/COMMIT_REVIEW_CHANGED/)
  await run({op:'reviewPush',...target})
  await assert.rejects(run({...apply,token:push.token}),/COMMIT_REVIEW_CHANGED/)
  assert.equal(writes.length,0)
  const out=await run(submit,async(title,detail,accept)=>title.includes('alice') && detail.includes('team/repo') &&
    detail.includes(target.head) && detail.includes('main') && accept==='推送')
  assert.equal(out.kind,'delivered')
  assert.equal(writes.length,1)
})
test('document and push views keep long reviews paged and reserve tracking for local reviews',()=>{
  const files=Array.from({length:500},(_,i)=>({...ticket.files[0],path:'doc-'+i+'.md'}))
  const local=renderToStaticMarkup(createElement(DocumentReview,{review:{...ticket,files},submit:()=>null}))
  assert.match(local,/归档并跟踪/)
  assert.match(local,/下一页/)
  assert.equal(local.match(/SHA-256/g)?.length,30)
  assert.ok(!local.includes('doc-30.md'))
  const paired=renderToStaticMarkup(createElement(DocumentReview,{files,submit:()=>null}))
  assert.ok(!paired.includes('归档并跟踪'))
  const html=renderToStaticMarkup(createElement(PushReview,{summary:push.summary,submit:()=>{}}))
  assert.match(html,/alice/)
  assert.match(html,/确认推送范围/)
  const synced=renderToStaticMarkup(createElement(PushReview,{summary:{...push.summary,commits:[]},submit:()=>{}}))
  assert.ok(synced.includes('已同步') && !synced.includes('确认推送范围'))
})
test('development service checks the displayed running branch and verifies restart health',async()=>{
  const expected={runningBranch:'main',state:'running',healthy:true,running:true,freshness:'current'}
  const op=repositoryOperation.parse({op:'serviceAction',action:'restart',confirmed:true,expected})
  let calls=0
  const invoke=(runningBranch:string,healthy:boolean)=>repositoryAction({call:async(path)=>{
    if(path.endsWith('/restart')){calls++;return {}}
    return {repositoryId:'r',service:{...expected,runningBranch,healthy:calls===0 || healthy},
      toolset:{installed:true,compatible:true,configured:true}}
  }},host,'r',op,no)
  await assert.rejects(invoke('other',true),/DEV_SERVICE_CHANGED/)
  assert.equal(calls,0)
  await assert.rejects(invoke('main',false),/DEV_SERVICE_UNCONFIRMED/)
  assert.equal(calls,1)
  assert.equal((await invoke('main',true)).kind,'service')
  assert.equal(calls,2)
})

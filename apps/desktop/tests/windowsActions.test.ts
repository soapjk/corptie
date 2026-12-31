import { JobWatches } from '../src/main/desktopEvents'
import {roleAvatar,roleAvatars} from '../src/bridge/roleAvatar'
import { compactBounds, expandBounds, ballRegion, ballSize } from '../src/main/bounds'
import { preferenceAction, preferences } from '../src/main/preferences'
import { repositoryAction, repositoryOperation } from '../src/main/repository'
import { readCollaboration } from '../src/main/collaboration'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { actions, page } from '../src/client/session'
import { messageAction, messageOperation } from '../src/main/messageActions'
import { projectAction, projectOperation } from '../src/main/projectActions'
import { sessionAction } from '../src/main/sessionOperations'

const caps={send:{available:true},stop:{available:false},withdrawUnreceivedMessage:true,deleteUnreceivedMessage:true,
  inlineTurnChanges:true,routingVersion:0}
const row={id:'m',type:'userMessage',withdrawalAvailable:true,deletionAvailable:true}
const requestId=randomUUID(), stamp='c'.repeat(64)
const host={scope:'local',name:'local',chat:true,tasks:true,online:true,demo:false,projectManagement:true,projectDeletion:true}
const info={schemaVersion:1,project:{id:'p',name:'P',description:'',tags:[],maintenanceEditable:true,
  maintenanceBranch:'main',deletionImpact:{stamp,tasks:2,archived:1}},
  actions:{edit:{available:true},delete:{available:true}}}
const current=()=>true
const unused=async ():Promise<never>=>assert.fail('unexpected transport')
function source(item:object, invoke:(path:string,body?:unknown)=>Promise<unknown>) {
  return {media:unused,deleteUnreceived:unused,call:async(path:string,body?:unknown)=>
    path.endsWith('capabilities') ? caps : path.includes('messages?') ? {items:[item]} : invoke(path,body)}
}

test('withdrawal rechecks eligibility, exact target and reply without resubmitting on uncertainty',async()=>{
  const op=messageOperation.parse({op:'withdraw',itemId:'m',confirmed:true})
  assert.ok(!messageOperation.safeParse({...op,path:'arbitrary'}).success)
  let count=0
  const transport=source(row,async path=>{
    assert.equal(path,'sessions/s/messages/m/withdraw'); count++
    return {schemaVersion:1,messageId:'another',status:'withdrawn'}
  })
  await assert.rejects(messageAction(transport,'s',op,current),/COMMAND_OUTCOME_UNCERTAIN/)
  assert.equal(count,1)
  await assert.rejects(messageAction(source({...row,withdrawalAvailable:false},unused),'s',op,current),/TARGET_CHANGED/)
  await assert.rejects(messageAction(transport,'s',op,()=>false),/TARGET_CHANGED/)
  assert.equal(count,1)
  const deletion={...transport,deleteUnreceived:async (s:string,m:string)=>({schemaVersion:1,messageId:m,status:'deleted'})}
  assert.equal((await messageAction(deletion,'s',{op:'delete',itemId:'m',confirmed:true},current)).kind,'deleted')
})

test('withdrawn contents require explicit restore, strip host paths and drop images after authorization changes',async()=>{
  const item={...row,withdrawn:true,text:'private'}
  assert.equal(page({items:[item]}).items[0].text,'')
  const api=source(item,async()=>({schemaVersion:1,messageId:'m',text:'draft',images:[{managedPath:'private',referenceId:'r',
    contentHash:stamp,artifactId:'a',version:7}]}))
  let allowed=true
  const transport={...api,media:async(path:string)=>{
    assert.ok(path.includes('version=7') && path.includes('contentHash='+stamp))
    return {dataBase64:'AAAA',mime:'image/png'}
  }}
  const restore={op:'restore',itemId:'m'} as const
  const draft=await messageAction(transport,'s',restore,()=>allowed)
  assert.equal(draft.kind,'draft')
  assert.equal(JSON.stringify(draft).includes('private'),false)
  await assert.rejects(messageAction({...transport,media:async(path:string)=>{allowed=false;return transport.media(path)}},'s',restore,()=>allowed),/TARGET_CHANGED/)
})

test('turn review requires supported provider and exact route including route zero',async()=>{
  assert.equal(actions({...caps,inlineTurnChanges:false}).changeRoute,undefined)
  const final={id:'a',type:'agentMessage',turnId:'t',turnStatus:'succeeded',presentationRole:'final_answer'}
  const api=source(final,async(path,body)=>{
    assert.deepEqual(body,{expectedRoutingVersion:0})
    assert.equal(path,'sessions/s/turns/t/changes/preview')
    return {schemaVersion:1,turnId:'t',action:'preview',paths:['x'],diff:'delta',changeRevision:stamp,historical:false,truncated:false}
  })
  const op={op:'preview',itemId:'a',turnId:'t',route:0} as const
  const result = await messageAction(api,'s',op,current)
  assert.equal(result.kind,'preview')
  assert.equal(result.kind==='preview' && result.result.undoAvailable,false)
  await assert.rejects(messageAction(api,'s',{...op,route:1},current),/TARGET_CHANGED/)
  await assert.rejects(messageAction(api,'s',{...op,turnId:'other'},current),/TARGET_CHANGED/)
  assert.equal(messageOperation.safeParse({...op,op:'undo-reviewed',confirmed:true}).success,false)
})

test('maintenance switch binds the reviewed head and project, only safe branch modes are accepted',async()=>{
  const maintenance={mode:'create',branch:'next',base:'main',expectedHead:'a'.repeat(40)} as const
  const previewId=randomUUID()
  let switched=false
  const transport={call:async(path:string,body?:unknown)=>{
    if(path.endsWith('/management')) return switched ? {...info,project:{...info.project,maintenanceBranch:'next'}} : info
    if(path.endsWith('switch-preview')) return {schemaVersion:1,previewId,from:'main',to:'next',revision:2,sessionCount:3,planCount:1,followCount:0}
    assert.deepEqual(body,{projectId:'p',previewId,requestId,maintenance})
    switched=true
    return {schemaVersion:1,ok:true,revision:3}
  }}
  const invoke=(input:unknown)=>projectAction(transport,host,'p',projectOperation.parse(input),current)
  assert.equal((await invoke({op:'switchPreview',maintenance})).kind,'switchPreview')
  assert.ok(!projectOperation.safeParse({op:'switchPreview',maintenance:{...maintenance,mode:'publish'}}).success)
  assert.equal((await invoke({op:'switch',previewId,requestId,maintenance,confirmed:true})).kind,'saved')
})

test('deleting a project checks impact again, and only reads the original receipt after response loss',async()=>{
  let writes=0
  const transport={call:async(path:string)=>{
    if(path.endsWith('management'))return info
    if(path==='commands/'+requestId)return {requestId,status:'completed',entityResult:{projectId:'p'}}
    writes++;throw Error('TIMEOUT')
  }}
  const op={op:'deleteProject',name:'P',confirmed:true,requestId,expectedImpact:stamp} as const
  await assert.rejects(projectAction(transport,host,'p',{...op,expectedImpact:'a'.repeat(64)},current),/TARGET_CHANGED/)
  assert.equal(writes,0)
  assert.equal((await projectAction(transport,host,'p',op,current)).kind,'deleted')
  assert.equal(writes,1)
})

test('task edits check role membership and retain the logical owner and session binding',async()=>{
  const owner='logical:a', target={id:'session:a',logicalSessionId:owner,workerSessionId:owner,projectId:'p',title:'A',archived:false}
  const transport={call:async(path:string,body?:unknown)=>{
    if(path.endsWith('management')) return {workerSession:{...target,id:owner,mainAgentId:'old'},agents:[{id:'new',name:'New'}],
      actions:{edit:{available:true},restart:{available:false},delete:{available:false}}}
    assert.deepEqual(body,{requestId,mainAgentId:'new',title:'B',autoTitleEnabled:false,titleSessionId:'session:a'})
    return {requestId,status:'completed',entityResult:{logicalSessionId:owner}}
  }}
  const op={op:'editTask',title:'B',expectedTitle:'A',mainAgentId:'new',expectedAgent:'old',confirmed:true,requestId} as const
  await assert.rejects(sessionAction(transport,target.id,{...op,mainAgentId:'absent'},()=>target),/TARGET_CHANGED/)
  assert.equal((await sessionAction(transport,target.id,op,()=>target)).kind,'changed')
})

test('desktop channel reader rejects non-local devices and non-advancing history',async()=>{
  await assert.rejects(readCollaboration({local:false,call:unused},{op:'overview'}),/LOCAL_USER_REQUIRED/)
  const api={local:true,call:async()=>({schemaVersion:1,channelId:'c',messages:[],next:'20'})}
  await assert.rejects(readCollaboration(api,{op:'history',channelId:'other'}),/TARGET_CHANGED/)
  await assert.rejects(readCollaboration(api,{op:'history',channelId:'c',cursor:'20'}),/TARGET_CHANGED/)
  assert.equal((await readCollaboration(api,{op:'history',channelId:'c',cursor:'40'})).kind,'history')
})

test('pending child requests re-read membership and require the displayed revision',async()=>{
  const owner='logical:p', child='logical:c', target={id:'s',logicalSessionId:owner,workerSessionId:owner,projectId:'p',title:'Test',archived:false}
  let writes=0
  const transport={call:async(path:string,body?:unknown)=>{
    if(!body) return {logicalSessionId:owner,nextCursor:null,items:[{workerSessionId:child,title:'C',logicalSessionId:child,
      disposition:'not_started',createId:'d',createUpdatedAt:'v1'}]}
    writes++
    assert.deepEqual(body,{dispatchId:'d',updatedAt:'v1',action:'retry_creation'})
    return {dispatchId:'d',status:'pending'}
  }}
  const op={op:'resolveRequest',childId:child,title:'C',action:'retry_creation',dispatchId:'d',updatedAt:'v1',confirmed:true} as const
  await assert.rejects(sessionAction(transport,'s',{...op,updatedAt:'stale'},()=>target),/TARGET_CHANGED/)
  await assert.rejects(sessionAction(transport,'s',{...op,childId:'other'},()=>target),/TARGET_CHANGED/)
  assert.equal((await sessionAction(transport,'s',op,()=>target)).kind,'changed')
  assert.equal(writes,1)
})

test('conflict drafts only apply the reviewed file list on the right repository and current revision',async()=>{
  const target={jobId:'j',fingerprint:'plan',review:'fp',offset:0,draftRevision:1}
  const input={op:'collisionSave',...target,file:{path:'子目录/文',choice:'source'},confirmed:true}
  assert.equal(repositoryOperation.safeParse({...input,file:{...input.file,path:'../other'}}).success,false)
  assert.equal(repositoryOperation.safeParse({...input,file:{...input.file,choice:'merged',text:'字'.repeat(50000)}}).success,false)
  const review={fingerprint:'fp',differentFiles:['子目录/文'],draftRevision:1,selections:{},selectedCount:0,total:1,offset:0}
  const job={id:'j',repositoryId:'r',planFingerprint:'plan',phase:'collision',status:'paused',
    plan:{blockingRisks:[],items:[]},updatedAt:'today',collisionReview:review}
  const owner={...host,controls:true,controlWrite:true,worktrees:true}
  const calls:unknown[]=[]
  const transport={call:async (route:string,body?:unknown)=>{
    if(!body) return {job}
    calls.push(body)
    assert.equal(route,'worktrees/jobs/j/actions/decide-collision')
    if ((body as {mode:string}).mode==='text') return {job:{...job,mergeText:{parent:'ours',source:'theirs',secret:'omitted'}}}
    if ((body as {mode:string}).mode==='apply') return {job:{...job,status:'queued',collisionReview:null}}
    return {job:{...job,collisionReview:{...review,draftRevision:2,selectedCount:1,selections:{'子目录/文':'source'}}}}
  }}
  const run=(data:unknown,repo='r')=>repositoryAction(transport,owner,repo,repositoryOperation.parse(data),unused)
  await assert.rejects(run(input,'wrong'),/HEAD_CHANGED/)
  await assert.rejects(run({...input,draftRevision:0}),/HEAD_CHANGED/)
  await assert.rejects(run({...input,file:{...input.file,path:'other'}}),/HEAD_CHANGED/)
  await assert.rejects(run({op:'collisionApply',...target,confirmed:true}),/HEAD_CHANGED/)
  assert.equal(calls.length,0)
  const page=await run({op:'collisionPage',...target,path:input.file.path})
  assert.deepEqual('editor' in page && page.editor,{path:input.file.path,parent:'ours',source:'theirs'})
  const saved=await run(input)
  assert.equal(saved.kind==='job' && saved.job.collisionReview?.draftRevision,2)
  assert.deepEqual(calls[1],{fingerprint:'fp',mode:'save',offset:0,draftRevision:1,files:[input.file]})
  Object.assign(review,{selectedCount:1,draftRevision:2,selections:{'子目录/文':'source'}})
  const applied=await run({op:'collisionApply',...target,draftRevision:2,confirmed:true})
  assert.equal(applied.kind==='job' && applied.job.status,'queued')
  assert.deepEqual(calls[2],{fingerprint:'fp',mode:'apply',offset:0,draftRevision:2,files:[]})
})

const engine = { id:'engine',name:'Engine',controlled:false,programId:null,accountId:null,sourceId:null,
  programs:[{id:'bin',state:'discovered',path:'C:/engine.exe',selected:false,recommended:true,effective:false,file:'PRIVATE'}],
  sources:[{id:'src',available:true,selected:false,name:'Model',value:'PRIVATE'}],
  accounts:[{id:'acct',current:false,selectable:true,name:'Account',token:'PRIVATE'}]}
test('engine picker takes native input only, rejects delegation and separates registration from application',async()=>{
  const input={op:'pickProgram',id:engine.id} as const
  assert.ok(!preferenceAction.safeParse({...input,path:'bad'}).success)
  const local={...host,local:true}
  const writes:unknown[]=[]
  const api={serverID:'s',call:async(path:string,body?:object)=>{
    if(body) writes.push(body)
    return {serverId:'s',engines:[engine],pickedProgramId:body?'bin':undefined}
  },put:unused}
  await assert.rejects(preferences(api,local,'local',true,input,'other',unused),/UNSUPPORTED/)
  await assert.rejects(preferences(api,host,'local',false,input,undefined,unused),/UNSUPPORTED/)
  assert.deepEqual(await preferences(api,local,'local',false,input,undefined,async()=>undefined),{})
  const result=await preferences(api,local,'local',false,input,undefined,async()=>'C:/engine.exe')
  assert.equal(result.pickedProgramId,'bin')
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.deepEqual(writes,[{providerId:'engine',path:'C:/engine.exe',serverId:'s'}])
})

test('provider, account and source selection check current options and exact receipt including waiting programs',async()=>{
  for(const [field,value] of [['programId','bin'],['accountId','acct'],['sourceId','src']] as const){
    const input={op:'chooseEngine',id:engine.id,field,before:null,value,confirmed:true} as const
    const api={serverID:'s',call:async()=>({serverId:'s',engines:[engine]}),put:async(path:string,body:unknown)=>{
      assert.equal(path,'provider-settings/engines')
      assert.deepEqual(body,{serverId:'s',changes:[{providerId:'engine',before:{[field]:null},values:{[field]:value}}]})
      return {serverId:'s',engines:[{...engine,[field]:value}],outcomes:[{providerId:'engine',field,state:field==='programId'?'waiting':'applied'}]}
    }}
    await assert.rejects(preferences({...api,put:unused},host,'local',false,{...input,before:'old'}),/ENGINE_CHANGED/)
    await assert.rejects(preferences({...api,put:unused},host,'local',false,{...input,value:'other'}),/ENGINE_SELECTION_INVALID/)
    const result=await preferences(api,host,'local',false,input)
    assert.equal(result.waiting,field==='programId')
    assert.equal(result.saved,engine.id)
    assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  }
})

test('quotas distinguish zero, missing and unavailable, refresh only the selected engine on the bound host',async()=>{
  const input={op:'quota',id:'engine',refresh:true} as const
  const call=async (path:string,body?:object)=>{
    assert.equal(path,'provider-settings/quotas/refresh')
    assert.deepEqual(body,{providerId:'engine',serverId:'s'})
    return {serverId:'s',groups:[{id:'engine',name:'Engine',state:'available',accounts:[
      {id:'a',name:'A',current:true,state:'ready',usage:{available:true,rateLimits:{primary:{usedPercent:0},secondary:{usedPercent:null}}}},
      {id:'b',name:'B',current:false,state:'failed',token:'PRIVATE'}]}]}
  }
  const api={call,put:unused,serverID:'s'}
  const {quota}=await preferences(api,host,'local',false,input)
  assert.equal(quota?.accounts[0].usage?.rateLimits?.primary?.usedPercent,0)
  assert.equal(quota?.accounts[0].usage?.rateLimits?.secondary?.usedPercent,null)
  assert.ok(!JSON.stringify(quota).includes('PRIVATE'))
  await assert.rejects(preferences({...api,call:unused},{...host,readOnly:true},'local',false,input),/UNSUPPORTED/)
})

test('floating window restores expanded size on the active monitor and the compact shape fits inside it',()=>{
  const area={x:-1500,y:-100,width:1500,height:1000}
  const original={x:-1300,y:0,width:520,height:650}
  const ball=compactBounds(original,area)
  assert.equal(ball.width,ballSize)
  assert.deepEqual(expandBounds(ball,original,area),original)
  const second={x:0,y:0,width:1024,height:650}
  const moved=compactBounds(ball,second)
  assert.equal(moved.x,0)
  assert.deepEqual(expandBounds(moved,original,second),{x:0,y:0,width:520,height:650})
  const mask=ballRegion()
  assert.equal(mask.length,ballSize)
  assert.ok(mask.every((r,i)=>r.x>=0 && r.x*2+r.width===ballSize && r.y===i && r.height===1 && r.width>0))
  assert.equal(mask[0].width,mask.at(-1)?.width)
  assert.equal(mask[ballSize/2].width,ballSize)
})

test('history shows only the chosen read-only binding, strips actions and rejects stale target or cursor',async()=>{
  const target={id:'s',title:'T',logicalSessionId:'l',archived:false}
  const base={schemaVersion:1,logicalSessionId:'l',bindingId:'b',readOnly:true,
    items:[{id:'m',type:'userMessage',text:'hi',withdrawalAvailable:true,secret:'PRIVATE'}],nextBefore:'m'}
  const op={op:'workspaceHistory',binding:'b',before:'n'} as const
  const load=(reply:object)=>sessionAction({call:async(path:string,body?:unknown)=>{
    assert.equal(path,'sessions/s/workspace-history?binding=b&before=n')
    assert.equal(body,undefined)
    return reply
  }},'s',op,()=>target)
  const result=await load(base)
  assert.equal(result.kind==='workspaceHistory' && result.items[0].text,'hi')
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|withdrawalAvailable/)
  for(const invalid of [{readOnly:false},{bindingId:'x'},{logicalSessionId:'y'},{nextBefore:'n'}])
    await assert.rejects(load({...base,...invalid}))
})

test('role avatars use only the approved local images and leave unedited references alone',async()=>{
  const role={op:'newRole',name:'Maker',description:'',systemPrompt:'',skillIds:[]}
  for (const {reference,url} of roleAvatars) {
    assert.equal(roleAvatar(reference),url)
    assert.equal(preferenceAction.safeParse({...role,avatarReference:reference}).success,true)
  }
  for (const value of ['file:///other','https://example.invalid/', 'corptie-role-avatar://v1/../private']) {
    assert.equal(roleAvatar(value),undefined)
    assert.equal(preferenceAction.safeParse({...role,avatarReference:value}).success,false)
  }
  assert.equal('avatarReference' in preferenceAction.parse(role),false)
})

test('integration notifications survive closing progress, deduplicate reads, ignore late replies and stop after revocation',async()=>{
  const watches=new JobWatches(1)
  const notices:string[]=[]
  const show=(outcome:string)=>{notices.push(outcome)}
  let pending!:(value:string)=>void
  let begin!:()=>void
  const reading=new Promise<void>(resolve=>{begin=resolve})
  const read=()=>new Promise<string>(resolve=>{pending=resolve;begin()})
  watches.observe('local','a','running',true,read,show)
  await reading
  watches.observe('local','a','completed',false,unused,show)
  watches.observe('local','a','completed',false,unused,show)
  pending('failed')
  watches.observe('remote','a','queued',true,async()=>'failed',show)
  watches.clear('remote')
  await new Promise<void>(resolve=>watches.observe('local','b','queued',true,async()=>'paused',state=>{show(state);resolve()}))
  watches.observe('local','b','completed',true,unused,show)
  watches.clear()
  assert.deepEqual(notices,['completed','waiting','completed'])
})

test('document decisions bind blocked paths and revisions without granting Git tracking or authorizing a new file',async()=>{
  const owner={...host,controls:true,controlWrite:true,worktrees:true}
  const common={jobId:'job',fingerprint:'plan',status:'paused',confirmed:true,updatedAt:'time'}
  const files=[{path:'文档.md',supportedActions:['track','artifact','delete','ignore']},
    {path:'b.md',supportedActions:['ignore'],appliedAction:'ignore'}]
  const job={id:'job',repositoryId:'r',planFingerprint:'plan',phase:'awaiting_commit_policy_resolution',status:'paused',
    plan:{blockingRisks:[],items:[]},updatedAt:'time',availableActions:['resolve_commit_policy'],
    commitPolicyBlocker:{id:'block',worktreeId:'tree',version:2,files}}
  const writes:unknown[]=[]
  const run=(op:unknown,current:object=job)=>repositoryAction({call:async(path,body)=>{
    if(body)writes.push([path,body])
    return {job:current}
  }},owner,'r',repositoryOperation.parse(op),unused)
  const decisions=files.map(f=>({path:f.path,action:'ignore'}))
  const op={op:'resolveDocuments',...common,version:2,blockerId:'block',decisions}
  for(const action of ['track','artifact'])assert.equal(repositoryOperation.safeParse({...op,decisions:[{path:'a.md',action}]}).success,false)
  await assert.rejects(run({...op,decisions:[decisions[0]]}),/HEAD_CHANGED/)
  await assert.rejects(run({...op,decisions:[decisions[0],{path:'b.md',action:'delete'}]}),/HEAD_CHANGED/)
  await assert.rejects(run({...op,version:1}),/HEAD_CHANGED/)
  await assert.rejects(run({...op,updatedAt:'other'}),/HEAD_CHANGED/)
  assert.equal(writes.length,0)
  await run(op)
  assert.deepEqual(writes,[['worktrees/jobs/job/actions/commit-policy-decisions',{blockerId:'block',version:2,decisions}]])
  const residue={...job,commitPolicyBlocker:null,availableActions:['resolve_commit_policy_residue'],
    commitPolicyResidue:{id:'residue',worktreeId:'tree',paths:['a.md'],supportedActions:['keep_ignore','track']}}
  const keep={...common,op:'keepIgnored',residueId:'residue',paths:['a.md']}
  await assert.rejects(run({...keep,paths:['different.md']},residue),/HEAD_CHANGED/)
  await run(keep,residue)
  assert.deepEqual(writes[1],['worktrees/jobs/job/actions/commit-policy-residue',{decisions:[{path:'a.md',action:'keep_ignore'}]}])
})

test('unknown integration outcomes inspect both job and repository without replaying the operation',async()=>{
  const owner={...host,controls:true,controlWrite:true,worktrees:true}
  let changed=false, reads=0
  const job={id:'job',repositoryId:'r',planFingerprint:'plan',phase:'outcome_unknown',status:'paused',availableActions:['cancel'],
    plan:{blockingRisks:[],items:[{worktreeId:'tree',statusSummary:'waiting',dirty:false,changedFiles:[]}]}}
  const read=()=>repositoryAction({call:async(path,body)=>{
    assert.equal(path,'worktrees/jobs/job')
    assert.equal(body,undefined)
    reads++
    return {job:{...job,updatedAt:changed?String(reads):'time'}}
  }},owner,'r',{op:'job',jobId:'job'},async()=>({writable:true,trees:[
    {id:'tree',headOid:'current',availability:'available',isMain:false,branchName:'main',state:'ready',dirty:false}]}))
  const result=await read()
  assert.equal('outcome' in result && result.outcome[0].head,'current')
  changed=true
  await assert.rejects(read(),/HEAD_CHANGED/)
})

test('standalone document choices use the approved commit review and preserve explicit local-file policy',async()=>{
  const owner={...host,controls:true,controlWrite:true,worktrees:true}
  const decisions=[{path:'notes.md',action:'ignore'}]
  const op={op:'commit',tree:'tree',head:'head',branch:'branch',confirmed:true,reviewId:'review',commitMessage:'Review',decisions}
  assert.equal(repositoryOperation.safeParse({...op,decisions:[{path:'../notes.md',action:'delete'}]}).success,false)
  assert.equal(repositoryOperation.safeParse({...op,decisions:[{path:'a.md',action:'track'}]}).success,false)
  const result=await repositoryAction({call:async(path,body)=>{
    assert.equal(path,'worktrees/repositories/r/workspaces/tree/actions/commit')
    assert.deepEqual(body,{reviewId:'review',commitMessage:'Review',expectedBranchName:'branch',decisions})
    return {repositoryId:'r',workspaceId:'tree',action:'commit',result:{}}
  }},owner,'r',repositoryOperation.parse(op),async()=>({writable:true,trees:[
    {id:'tree',headOid:'head',availability:'available',isMain:false,branchName:'branch',state:'ready',dirty:true}]}))
  assert.equal(result.kind,'done')
})

test('reviewed comparisons never accept paths and verify tool, file and reply before reporting success',async()=>{
  const row={id:'a',type:'agentMessage',turnId:'t',turnStatus:'succeeded',presentationRole:'final_answer'}
  const op={op:'compare-reviewed',itemId:'a',turnId:'t',route:0,changeRevision:stamp,tool:'vscode',fileIndex:0,confirmed:true} as const
  for(const update of [{fileIndex:200},{fileIndex:-1},{tool:'Code.exe'},{path:'file.txt'},{confirmed:false}])
    assert.equal(messageOperation.safeParse({...op,...update}).success,false)
  let calls=0
  const api=source(row,async(path,body)=>{
    calls++
    assert.equal(path,'sessions/s/turns/t/changes/compare-reviewed')
    assert.deepEqual(body,{expectedRoutingVersion:0,expectedChangeRevision:stamp,fileIndex:0,tool:'vscode',confirmed:true})
    return {schemaVersion:1,action:'compare-reviewed',turnId:'t',fileIndex:calls-1,tool:'vscode'}
  })
  await assert.rejects(messageAction(api,'s',{...op,route:1},current),/TARGET_CHANGED/)
  assert.deepEqual(await messageAction(api,'s',op,current),{kind:'compared'})
  await assert.rejects(messageAction(api,'s',op,current),/COMMAND_OUTCOME_UNCERTAIN/)
  assert.equal(calls,2)
})

test('stopping a merge uses cancel without rollback preview or a replacement plan', async () => {
  const owner = {...host, controls:true, controlWrite:true, worktrees:true}
  const job = {id:'job', repositoryId:'r', planFingerprint:'plan', phase:'conflict', status:'paused',
    updatedAt:'time', availableActions:['cancel'], plan:{operationType:'merge', blockingRisks:[], items:[]}}
  const writes:object[] = []
  await repositoryAction({call:async (path, body) => {
    if (!body) return {job}
    writes.push({path,body})
    return {job:{...job,status:'canceled'}}
  }}, owner, 'r', {op:'jobAction',jobId:'job',status:'paused',phase:'conflict',fingerprint:'plan',
    updatedAt:'time',confirmed:true,action:'cancel'}, async () => ({writable:true,trees:[]}))
  assert.deepEqual(writes, [{path:'worktrees/jobs/job/actions/cancel',body:{replan:false}}])
})

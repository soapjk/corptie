import {createOrReadProject,projectDirectory,directoryOperation,projectAction,projectOperation} from '../src/main/projectActions'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { RemoteManagement, readHealth } from '../src/main/management'
import { artifactPin } from '../src/bridge/management'
import { behavior, defaults, DesktopEvents } from '../src/main/desktopEvents'
import { sessionAction, sessionOperation, type PendingApproval, type PendingDelivery } from '../src/main/sessionOperations'
import { repositoryAction, repositoryOperation, canRollback } from '../src/main/repository'
import { dockBounds, fitBounds } from '../src/main/bounds'
import { arrange, positions } from '../src/renderer/features/console/cardLayout'

const host = {scope:'local', name:'Local', online:true, demo:false, chat:true, tasks:true, resources:true, worktrees:true,
  controls:true, controlWrite:true}
const owner = 'logical:one'
const target = {id:'runtime',title:'One',projectId:'work:a',archived:false,logicalSessionId:owner,workerSessionId:owner}
const resolve = () => target
const requestId = randomUUID()

test('capabilities keep host, read-only and opt-in controls distinct',async () => {
  const options = { service:'corptie',inventoryLists:true,messages:true,projectDiscussion:true,projectCreation:true,
    projectManagement:true,projectDeletion:true,sessionCleanup:true,localCollaboration:true,localWorkspaceRecovery:true,automationOptions:true,
    controlWrite:true,resourceNameSort:true,realtime:{operationNotifications:{schemaVersion:1}} }
  const active = await readHealth({call:async () => options})
  assert.ok(active.operationNotifications && active.automationOptions && active.projectDiscussion && active.localCollaboration && active.localWorkspaceRecovery)
  const locked = await readHealth({call:async () => ({...options,readOnly:true})})
  assert.equal(locked.controlWrite || locked.automationOptions || locked.projectDiscussion || locked.sessionCleanup || locked.localCollaboration || locked.localWorkspaceRecovery,false)
})

test('desktop events are opt in, scope isolated, private and edge triggered',() => {
  const events = new DesktopEvents()
  const options = behavior.parse({...defaults,notifications:true})
  const row = (executionStatus:string) => ({id:'r',title:'private',executionStatus})
  assert.deepEqual(events.observe('a',[row('running')],options),[])
  assert.deepEqual(events.observe('b',[row('completed')],options),[])
  assert.deepEqual(events.observe('a',[row('completed')],options),[{key:'a/r',body:'会话已完成'}])
  assert.deepEqual(events.observe('a',[row('idle')],options),[])
  assert.deepEqual(events.observe('a',[row('waiting')],defaults),[])
  assert.deepEqual(events.observe('a',[row('waiting_for_user')],options),[])
  assert.deepEqual(events.observe('a',[row('failed')],{...options,failed:false}),[])
  events.remove('a')
  assert.deepEqual(events.observe('a',[row('waiting')],options),[])
  assert.deepEqual(events.observe('b',[row('failed')],options),[{key:'b/r',body:'会话执行失败'}])
  assert.deepEqual(events.observe('a',[{...row('failed'),sessionPurpose:'coordinationShadow'}],options),[])
  assert.equal(behavior.safeParse({...options,token:'x'}).success,false)
})

test('card layout preserves pinned cells and resolves overlaps for 10k projects',() => {
  const keys = Array.from({length:10000},(_,i) => 'p'+i)
  const saved = positions('{"p2":{"x":1,"y":0},"p3":{"x":1,"y":0},"p5":{"x":-1,"y":2}}')
  assert.equal(saved.p5,undefined)
  const cells = arrange(keys,saved,3)
  assert.deepEqual(cells.get('p2'),{x:1,y:0})
  assert.equal(new Set([...cells.values()].map(c => c.x + '/' + c.y)).size,keys.length)
  assert.deepEqual(arrange(keys.reverse(),saved,1).get('p3'),{x:1,y:0})
})

test('fixed artifact links reject duplicate arguments, invalid references and lost hash binding',async () => {
  const bytes = Buffer.from('89504e470d0a1a0a','hex')
  const hash = createHash('sha256').update(bytes).digest('hex')
  const link = 'artifact:work:abc?version=3&hash=' + hash + '&referenceId=ref%3Aone'
  const pin = artifactPin(link)!
  assert.deepEqual(pin,{id:'artifact:work:abc',version:3,hash,referenceId:'ref:one'})
  for (const bad of [link+'&version=3',link+'#frag',link+'&x=1',link.replace('ref%3Aone','bad%2Fscope'),
    link.replace('version=3','version=-1'),link.replace(hash,'hash'),'https://test.invalid/'+link]) assert.equal(artifactPin(bad),undefined)
  let stale = false
  let corrupt = false
  const calls:string[] = []
  const client = new RemoteManagement({ async call(path) {
    calls.push(path)
    const query = new URLSearchParams(path.split('?')[1])
    assert.equal(query.get('referenceId'),pin.referenceId)
    assert.equal(query.get('version'),'3')
    if (!path.includes('/read?')) return {
      resource:{id:pin.id,title:'Image',status:'active',revision:6,currentVersion:6,capabilities:['read']},
      references:[{id:'ref:one',version:3}],
      versions:[{version:3,mimeType:'image/png',contentHash:hash,byteLength:bytes.length,isKept:false}] }
    const offset = Number(query.get('offset'))
    const part = corrupt ? Buffer.alloc(4) : bytes.subarray(offset,offset+4)
    return {artifactId:pin.id,version:3,referenceId:stale ? 'ref:other' : pin.referenceId,contentHash:hash,
      encoding:'base64',content:part.toString('base64'),complete:offset === 4,range:{offset,byteLength:4,nextOffset:offset ? null : 4}}
  } },host)
  assert.equal(await client.resourceImage(pin,()=>true),'data:image/png;base64,'+bytes.toString('base64'))
  assert.equal(calls.length,3)
  stale = true
  await assert.rejects(client.resourceImage(pin,()=>true),/TARGET_CHANGED/)
  stale = false; corrupt = true
  await assert.rejects(client.resourceImage(pin,()=>true),/TARGET_CHANGED/)
  await assert.rejects(client.resourceImage(pin,()=>false),/TARGET_CHANGED/)
})

test('checklist writes use the original plan, owner, revision and operation ID',async () => {
  const scope = 'sessions/logical%3Aone/execution-checklist'
  const command = {op:'step' as const,planId:'p',expectedRevision:5,operationId:requestId,itemId:'i',status:'completed' as const,reason:'done'}
  let writes = 0
  const transport = { async call(path:string,body?:unknown) {
    assert.equal(path,scope)
    if (body) {
      const {op,...data} = command
      assert.deepEqual(body,{...data,action:'status'})
      writes++
    }
    return {writesAllowed:true,logicalSessionId:owner,checklist:{planId:'p',logicalSessionId:owner,revision:body ? 6 : 5,
      steps:[{stepId:'i',text:'Review',status:'pending'}]}}
  } }
  for (const patch of [{expectedRevision:4},{planId:'another'},{itemId:'obsolete'}]) {
    await assert.rejects(sessionAction(transport,target.id,{...command,...patch},resolve),/TARGET_CHANGED/)
  }
  await assert.rejects(sessionAction(transport,target.id,command,()=>({...target,sessionPurpose:'coordinationShadow'})),/TARGET_CHANGED/)
  assert.equal(writes,0)
  assert.equal((await sessionAction(transport,target.id,command,resolve)).kind,'changed')
  assert.equal(writes,1)
})

test('unrelated budgets are read-only; repeats and crossing inbox scopes fail closed',async () => {
  const transport = { async call(_path:string,body?:unknown) {
    assert.equal(body,undefined)
    return {budgets:[{instructionId:'logical:other',sessionId:owner,workerSessionId:owner,enabled:true,
      revision:5,used:3,limit:3,paused:true,stopped:false,running:false,remaining:0,status:'paused',runs:[]}]}
  } }
  await assert.rejects(sessionAction(transport,target.id,{op:'budget',instructionId:'logical:other',revision:5,
    requestId,action:'extend',confirmed:true},resolve),/TARGET_CHANGED/)
  await assert.rejects(sessionAction(transport,target.id,{op:'mailbox'},resolve),/CAPABILITY_UNSUPPORTED/)
  await assert.rejects(sessionAction({call:async()=>({schemaVersion:1,logicalSessionId:'logical:other'})},
    target.id,{op:'mailbox'},resolve,new Map(),true),/TARGET_CHANGED/)
  const queue = {schemaVersion:1,revision:4,generation:4,paused:true,count:1,next:'cursor',items:[{operationId:'cursor',text:'x',imageCount:0}]}
  await assert.rejects(sessionAction({call:async()=>queue},target.id,{op:'queue',after:'cursor'},resolve),/TARGET_CHANGED/)
  assert.equal(sessionOperation.safeParse({op:'pause',paused:true,generation:-1}).success,false)
  assert.equal(sessionOperation.safeParse({op:'mailAction',messageId:'m',action:'process'}).success,false)
})

test('uncertain pin reads the original receipt once and refuses mismatched owner',async () => {
  const paths:string[] = []
  const result = await sessionAction({async call(path,body) {
    paths.push(path)
    if (body) throw Error('TIMEOUT')
    return {requestId,status:'completed',entityResult:{logicalSessionId:owner}}
  }},target.id,{op:'pin',requestId,pinned:true},resolve)
  assert.equal(result.kind,'changed')
  assert.deepEqual(paths,['sessions/logical%3Aone/update','commands/'+requestId])
  await assert.rejects(sessionAction({call:async()=>({requestId,status:'completed',entityResult:{logicalSessionId:'logical:other'}})},
    target.id,{op:'pin',requestId,pinned:true},resolve),/TARGET_CHANGED/)
})

test('manual acceptance needs the same snapshot, explicit failure acknowledgement, and a single-use token',async () => {
  const approvals = new Map<string,PendingApproval>()
  const info = {workerSessionId:owner,logicalSessionId:owner,hierarchyRevision:6,bindingRevision:3,state:'failed',manualAcceptance:true,
    canPromote:false,currentHeadOid:'head'}
  const transport = {async call(path:string,body?:unknown) {
    if (!body) return info
    if (path.endsWith('-intents')) return {parentWorkerSessionId:owner,parentLogicalSessionId:owner,parentTaskTitle:'One',
      intentId:'intent',confirmationToken:'private',expiresAt:new Date(Date.now()+60000).toISOString(),parentHeadOid:'head',
      snapshotId:'snapshot',automatedVerification:'failed'}
    assert.equal((body as {confirmationToken:string}).confirmationToken,'private')
    return {...info,state:'passed',approvalSource:'manual_user',acceptedHeadOid:'head',receiptId:'accepted'}
  }}
  const result = await sessionAction(transport,target.id,{op:'prepareApproval',requestId,hierarchyRevision:6,bindingRevision:3},resolve,approvals)
  assert.equal(result.kind,'approval')
  assert.ok(!JSON.stringify(result).includes('private'))
  const command = {op:'approve',intentId:'intent',snapshotId:'snapshot',head:'head',acknowledgedAutomatedFailure:true,
    confirmed:true,requestId:randomUUID()} as const
  for (const patch of [{snapshotId:'other'},{head:'moved'},{acknowledgedAutomatedFailure:false}]) {
    await assert.rejects(sessionAction(transport,target.id,{...command,...patch},resolve,approvals),/TARGET_CHANGED/)
  }
  assert.equal((await sessionAction(transport,target.id,command,resolve,approvals)).kind,'changed')
  await assert.rejects(sessionAction(transport,target.id,command,resolve,approvals),/TARGET_CHANGED/)
})

test('repository writes reject forged paths, changed heads, managed trees and destructive rollback overrides',async () => {
  const tree = {id:'t',headOid:'new',branchName:'feature',availability:'available',dirty:true,managed:false,state:'ready',isMain:false}
  const inventory = async () => ({writable:true,trees:[tree]})
  const api = {call:async () => { throw Error('unexpected dispatch') }}
  assert.equal(repositoryOperation.safeParse({op:'diff',tree:'t',path:'../private'}).success,false)
  assert.equal(repositoryOperation.safeParse({op:'rollback',jobId:'j',reviewId:randomUUID(),status:'paused',fingerprint:'f',confirmed:true,discardChanges:true}).success,false)
  const review = {op:'review',tree:'t',branch:'feature',head:'old'} as const
  await assert.rejects(repositoryAction(api,host,'r',review,inventory),/WORKTREE_HEAD_CHANGED/)
  tree.managed = true
  await assert.rejects(repositoryAction(api,host,'r',{...review,head:'new'},inventory),/WORKTREE_HEAD_CHANGED/)
  const safe = {worktreeId:'t',branchName:'feature',currentHead:'new',baselineHead:'old',mode:'restore_baseline',
    requiresPreservation:false,changedFiles:[],ownedCommits:['new'],additionalCommits:[]}
  assert.ok(canRollback([safe]))
  for (const patch of [{published:true},{requiresPreservation:true},{additionalCommits:['changed']},{mode:'review_diverged_history'}])
    assert.ok(!canRollback([safe,{...safe,...patch}]))
})

test('delivery confirmation is bound to the visible child and version and can be consumed only once',async () => {
  const childId = 'logical:child'
  const pending = new Map<string,PendingDelivery>()
  const info = {workerSessionId:childId,logicalSessionId:childId,parentWorkerSessionId:owner,parentLogicalSessionId:owner,
    title:'Build',operation:null,canPreviewArtifacts:true}
  let version = 1
  let sent = 0
  let latest = ''
  const transport = {async call(path:string,body?:unknown) {
    assert.match(path,/^sessions\/logical%3Achild\//)
    if (path.endsWith('child-delivery')) return info
    if (path.endsWith('child-acceptance-intents')) {
      latest = (body as {requestId:string}).requestId
      assert.deepEqual(body,{requestId:latest,interactionId:latest,uiSurface:'child_delivery_confirmation',
        displayedWorkerSessionId:childId,displayedTaskTitle:info.title})
      return {...info,projectId:target.projectId,purpose:'child_delivery',requestId:latest,intentToken:'private',
        receiptId:'intent',expiresAt:new Date(Date.now()+60000).toISOString()}
    }
    if (path.endsWith('child-delivery?preview=artifacts')) return {...info,counts:{deliver:1,retain:0,purge:0,legacy:0},
      deliverables:[{artifactId:'artifact:one',version,title:'File',contentHash:'a'.repeat(64),referenceId:'ref:one'}]}
    assert.ok(path.endsWith('child-acceptance-confirmations'))
    assert.deepEqual(body,{intentToken:'private',requestId:latest,idempotencyKey:'child-acceptance:'+latest})
    sent++
    return {childDelivery:{...info,operationId:'op:1'}}
  }}
  const run = (op:'prepareDelivery'|'acceptDelivery',rid:string,title='Build') =>
    sessionAction(transport,target.id,sessionOperation.parse({op,childId,title,requestId:rid,
      ...(op === 'acceptDelivery' && {confirmed:true})}),resolve,new Map(),false,pending)
  const preview = await run('prepareDelivery',requestId)
  assert.ok(preview.kind === 'deliveryPreview' && preview.files.deliverables[0].version === 1)
  assert.ok(!JSON.stringify(preview).includes('private'))
  await assert.rejects(run('acceptDelivery',randomUUID()),/TARGET_CHANGED/)
  await assert.rejects(run('acceptDelivery',requestId,'Other'),/TARGET_CHANGED/)
  version++
  await assert.rejects(run('acceptDelivery',requestId),/TARGET_CHANGED/)
  version--
  await assert.rejects(run('acceptDelivery',requestId),/TARGET_CHANGED/)
  const second = randomUUID()
  await run('prepareDelivery',second)
  assert.equal(sent,0)
  assert.deepEqual(await run('acceptDelivery',second),{kind:'deliveryReceipt',operationId:'op:1'})
  await assert.rejects(run('acceptDelivery',second),/TARGET_CHANGED/)
  assert.equal(sent,1)
})

test('retry and withdrawal check the operation revision, current parent and withdrawal token',async () => {
  const childId = 'logical:child'
  const info = {workerSessionId:childId,logicalSessionId:childId,parentWorkerSessionId:owner,parentLogicalSessionId:owner,title:'Build'}
  const operation = {...info,operationId:'op:1',revision:3,withdrawalVersion:'withdraw:3',
    canRetry:true,state:'blocked',phase:'git',artifacts:[]}
  const writes:string[] = []
  const transport = {async call(path:string,body?:unknown) {
    if (!body) return {...info,operation}
    writes.push(path)
    assert.deepEqual(body,path.endsWith('/withdraw') ? {withdrawalVersion:operation.withdrawalVersion} : {})
    return operation
  }}
  const retry = {op:'retryDelivery' as const,childId,operationId:'op:1',revision:3,confirmed:true as const}
  const withdraw = {...retry,op:'withdrawDelivery' as const,withdrawalVersion:'withdraw:3'}
  await assert.rejects(sessionAction(transport,target.id,{...retry,revision:2},resolve),/TARGET_CHANGED/)
  await assert.rejects(sessionAction(transport,target.id,{...withdraw,withdrawalVersion:'withdraw:1'},resolve),/TARGET_CHANGED/)
  info.parentLogicalSessionId = 'logical:other'
  await assert.rejects(sessionAction(transport,target.id,retry,resolve),/TARGET_CHANGED/)
  info.parentLogicalSessionId = owner
  assert.equal(writes.length,0)
  await sessionAction(transport,target.id,retry,resolve)
  await sessionAction(transport,target.id,withdraw,resolve)
  assert.deepEqual(writes,['child-deliveries/op%3A1/retry','child-deliveries/op%3A1/withdraw'])
})

test('checklist continuation verifies generation and current permissions before sending a control',async () => {
  const input = {op:'continuation' as const,action:'resume' as const,confirmed:true as const,planId:'plan',
    operationId:requestId,expectedRevision:4,generation:7}
  let writes = 0
  const transport = {async call(_path:string,body?:unknown) {
    if (body) {
      assert.deepEqual(body,{action:'resume',planId:'plan',expectedRevision:4,operationId:requestId})
      writes++
    }
    return {writesAllowed:true,checklist:{planId:'plan',logicalSessionId:owner,revision:body?5:4,steps:[],
      continuation:{mode:'fixed',generation:body?8:7,state:body?'idle':'paused_user',canPause:!!body,canResume:!body}}}
  }}
  await assert.rejects(sessionAction(transport,target.id,{...input,action:'pause'},resolve),/TARGET_CHANGED/)
  await assert.rejects(sessionAction(transport,target.id,{...input,generation:6},resolve),/TARGET_CHANGED/)
  assert.equal(writes,0)
  await sessionAction(transport,target.id,input,resolve)
  assert.equal(writes,1)
})

test('mailbox navigation retains the selected source through the cursor',async () => {
  const input = {op:'mailbox' as const,filter:'all' as const,sourceType:'background' as const,cursor:'12'}
  const transport = {async call(path:string) {
    const params = new URLSearchParams(path.split('?')[1])
    assert.equal(params.get('sourceType'),input.sourceType)
    assert.equal(params.get('cursor'),input.cursor)
    return {schemaVersion:1,logicalSessionId:owner,messages:[],next:null,paused:false,writable:true,pending:0,unread:0}
  }}
  const result = await sessionAction(transport,target.id,input,resolve,new Map(),true)
  assert.ok(result.kind === 'mailbox' && result.sourceType === input.sourceType)
  assert.equal(sessionOperation.safeParse({...input,sourceType:'untrusted'}).success,false)
})

test('mute lasts across settings changes but never transfers to a different device or grant',() => {
  const events = new DesktopEvents()
  const options = {...defaults,notifications:true}
  const edge = (scope:string,executionStatus:string) => events.observe(scope,[{id:'one',title:'secret',executionStatus}],options)
  assert.equal(events.mute('a/one',true),true)
  for (const scope of ['a','b']) edge(scope,'running')
  assert.deepEqual(edge('a','failed'),[])
  assert.equal(edge('b','failed').length,1)
  events.reset()
  assert.equal(events.mute('a/one'),true)
  events.remove('a')
  assert.equal(events.mute('a/one'),false)
  assert.equal(defaults.assistantShortcut,false)
  assert.equal(behavior.safeParse({...options,assistantShortcut:'true'}).success,false)
})

test('floating windows dock and refit to work areas with negative offsets and different scale',() => {
  const side = {x:-1920,y:-200,width:1920,height:1080}
  const original = {x:-1300,y:655,width:480,height:640}
  assert.deepEqual(dockBounds(original,side),{...original,x:-1920,y:240})
  assert.deepEqual(dockBounds({...original,x:-520},side),{...original,x:-480,y:240})
  assert.deepEqual(fitBounds(original,{x:0,y:20,width:1280,height:700},true),{...original,x:0,y:80})
})

test('resource version pages reject repeated and out-of-order host cursors',async () => {
  let next = 2
  let ids = [3,2]
  const remote = new RemoteManagement({async call(path) {
    assert.equal(path,'resources/artifact%3Aone?beforeVersion=4')
    return {resource:{id:'artifact:one',title:'Book',status:'active',revision:5,currentVersion:5,capabilities:['read']},
      versionsTruncated:true,nextBeforeVersion:next,versions:ids.map(version=>({version,byteLength:5,mimeType:'text/plain',isKept:false}))}
  }},host)
  const page = await remote.resource('artifact:one',undefined,4)
  assert.equal(page.nextBeforeVersion,2)
  next = 4
  await assert.rejects(remote.resource('artifact:one',undefined,4),/TARGET_CHANGED/)
  next = 2; ids = [3,4,2]
  await assert.rejects(remote.resource('artifact:one',undefined,4),/TARGET_CHANGED/)
  await assert.rejects(remote.resource('artifact:one',{id:'artifact:one',version:2},4),/INVALID_INPUT/)
})

const editable = {...host,online:true,sessionCleanup:true,projectManagement:true}
const fields = {name:'A',description:'before',tags:['1']}
const projectResponse = {schemaVersion:1,project:{id:'work:a',...fields},actions:{edit:{available:true}}}

test('project edits compare the displayed fields, send only changes and read one original receipt',async()=>{
  const calls:string[] = []
  const transport = {async call(path:string,body?:unknown){
    calls.push(path)
    if (path.endsWith('/management')) return projectResponse
    if (path.endsWith('/update')) {
      assert.deepEqual(body,{requestId,description:'after'})
      throw Error('TIMEOUT')
    }
    assert.equal(path,'commands/'+requestId)
    return {requestId,status:'completed',entityResult:{projectId:'work:a'}}
  }}
  const run = (before:typeof fields) => projectAction(transport,editable,'work:a',{op:'update',requestId,
    confirmed:true,before,patch:{...fields,description:'after'}},()=>true)
  await assert.rejects(run({...fields,tags:[]}),/TARGET_CHANGED/)
  assert.equal((await run(fields)).kind,'saved')
  assert.equal(calls.filter(path=>path.endsWith('/update')).length,1)
  assert.equal(projectOperation.safeParse({op:'update',before:fields,patch:fields,requestId}).success,false)
})

test('single cleanup rejects a restored task, changed stamp, pinned item, revoked scope, or mismatched receipt',async()=>{
  const entry = {logicalSessionId:'session:task',sessionId:'runtime:task',title:'Archive',stamp:'a'.repeat(64)}
  const workerSessionId = entry.logicalSessionId
  const item = {...entry,workerSessionId,archived:true,state:'eligible',pinned:false}
  let authorized = true, submitted = 0, wrong = false
  const transport = {async call(path:string,body?:unknown){
    if (path.endsWith('/management')) return projectResponse
    if (path.endsWith('/preview')) {
      assert.deepEqual(body,{projectId:'work:a',intent:'single',verify:true,targets:[{workerSessionId,logicalSessionId:workerSessionId}]})
      return {schemaVersion:1,items:[item],next:null}
    }
    if (path==='session-cleanups') {
      assert.deepEqual(body,{projectId:'work:a',intent:'single',targets:[{workerSessionId,logicalSessionId:workerSessionId,stamp:entry.stamp}],requestId})
      submitted++
      throw Error('CONNECTION_FAILED')
    }
    assert.equal(path,'session-cleanups/'+requestId)
    return {schemaVersion:1,requestId,finished:true,items:[{workerSessionId,logicalSessionId:wrong?'session:other':workerSessionId,state:'deleted'}]}
  }}
  const command = {op:'submit' as const,name:'A',intent:'single' as const,confirmed:true as const,requestId,selected:[entry]}
  const run = ()=>projectAction(transport,editable,'work:a',command,()=>authorized)
  item.archived = false
  await assert.rejects(run(),/TARGET_CHANGED/)
  item.archived = true; item.stamp = 'b'.repeat(64)
  await assert.rejects(run(),/TARGET_CHANGED/)
  item.stamp = entry.stamp; item.pinned = true
  await assert.rejects(run(),/TARGET_CHANGED/)
  item.pinned = false; authorized = false
  await assert.rejects(run(),/TARGET_CHANGED/)
  assert.equal(submitted,0)
  authorized = true
  assert.equal((await run()).kind,'progress')
  wrong = true
  await assert.rejects(projectAction(transport,editable,'work:a',{op:'progress',requestId,owners:[workerSessionId]},()=>true),/TARGET_CHANGED/)
  assert.equal(submitted,1)
})

test('cleanup protects unsent drafts in any window at preview and again immediately before submission',async()=>{
  const entry = {logicalSessionId:owner,sessionId:target.id,stamp:'a'.repeat(64),title:'One'}
  const main = new Set([entry.sessionId]), floating = new Set<string>()
  const protectedSession = (id:string) => main.has(id) || floating.has(id)
  for (const intent of ['single','batch'] as const) {
    let writes = 0, editing = false
    const transport = {async call(path:string) {
      if (path.endsWith('/management')) return projectResponse
      if (path.endsWith('/preview')) {
        if (editing) floating.add(entry.sessionId)
        return {schemaVersion:1,items:[{...entry,workerSessionId:owner,state:'eligible',archived:intent==='single'}]}
      }
      writes++
      throw Error('unexpected write')
    }}
    const preview = () => projectAction(transport,editable,'work:a',{op:'cleanup',
      target:intent==='single'?entry:undefined},()=>true,protectedSession)
    main.add(entry.sessionId)
    const first = await preview()
    assert.ok(first.kind==='preview' && first.page.items[0].state==='retained' &&
      first.page.items[0].reason==='SESSION_HAS_LOCAL_DRAFT')
    main.clear()
    const ready = await preview()
    assert.ok(ready.kind==='preview' && ready.page.items[0].state==='eligible')
    editing = true
    await assert.rejects(projectAction(transport,editable,'work:a',{op:'submit',intent,selected:[entry],
      name:'A',requestId,confirmed:true},()=>true,protectedSession),/SESSION_HAS_LOCAL_DRAFT/)
    assert.equal(writes,0)
    floating.clear()
  }
})

test('batch cleanup never broadens a single selected row and never includes reviewed-but-unselected rows',async()=>{
  const selected = [{logicalSessionId:owner,sessionId:target.id,stamp:'a'.repeat(64),title:'One'}]
  const pair = {logicalSessionId:owner,workerSessionId:owner}
  const transport = {async call(path:string,body?:unknown) {
    if (path.endsWith('/management')) return projectResponse
    if (path.endsWith('/preview')) {
      assert.deepEqual(body,{projectId:'work:a',intent:'batch',targets:[pair]})
      return {schemaVersion:1,items:[{...selected[0],...pair,state:'eligible'}],next:null}
    }
    assert.deepEqual(body,{projectId:'work:a',intent:'batch',requestId,targets:[{...pair,stamp:selected[0].stamp}]})
    return {schemaVersion:1,requestId,finished:false,items:[{...pair,state:'pending'}]}
  }}
  const result = await projectAction(transport,editable,'work:a',{op:'submit',intent:'batch',selected,name:'A',requestId,confirmed:true},()=>true)
  assert.ok(result.kind==='progress' && !result.receipt.finished)
})

test('task naming checks displayed title and current ownership and reconciles a lost response',async () => {
  const action = {op:'autoTitle' as const,expectedTitle:'One',enabled:true,confirmed:true as const,requestId}
  let changes = 0, title = 'Other', autoTitleEnabled = false, editable = true
  const transport = {async call(path:string,body?:object) {
    if (path === 'worker-sessions/logical%3Aone/management') {
      return {workerSession:{id:owner,projectId:target.projectId,title,autoTitleEnabled,archived:false},
        actions:{edit:{available:editable},restart:{available:false},delete:{available:false}}}
    }
    if (path === 'commands/' + requestId) return {requestId,status:'completed',entityResult:{logicalSessionId:owner}}
    assert.equal(path,'sessions/logical%3Aone/update')
    assert.deepEqual(body,{requestId,autoTitleEnabled:true})
    changes++
    throw Error('TIMEOUT')
  }}
  const run = () => sessionAction(transport,target.id,action,resolve)
  assert.equal(sessionOperation.safeParse({...action,confirmed:false}).success,false)
  await assert.rejects(run(),/TARGET_CHANGED/)
  title = 'One'; autoTitleEnabled = true
  await assert.rejects(run(),/TARGET_CHANGED/)
  autoTitleEnabled = false; editable = false
  await assert.rejects(run(),/TARGET_CHANGED/)
  editable = true
  assert.equal((await run()).kind,'changed')
  assert.equal(changes,1)
})

test('project directory browsing and creation stay on the remote host and only accept the reviewed path',async()=>{
  const remote = {...host,projectCreation:true,local:false}
  const root = 'D:/共享资料'
  const path = root + '/项目 一'
  let current = true, moved = false, restricted = true, writes = 0
  const transport = {async call(route:string,body?:unknown) {
    if (route === 'projects/browse-directory') {
      assert.deepEqual(body,{path,checkProjectRoot:true})
      return {schemaVersion:1,path:moved ? root : path,parent:root,directories:['正常','..','a/b','C:\\other','.', '正常'],
        ...(restricted && {gitRestriction:{kind:'subdirectory',mainPath:root}})}
    }
    assert.equal(route,'projects/create')
    if (!body) return {schemaVersion:1,directoryBrowsing:true,directoryRoots:[root,root]}
    assert.deepEqual(body,{requestId,name:'中文 项目',directoryPath:path})
    writes++
    return {kind:'project_create',requestId,status:'completed',entityResult:{name:'中文 项目',projectId:'work:remote'}}
  }}
  const create = {op:'create' as const,name:'中文 项目',path,requestId,confirmed:true as const}
  const run = () => projectDirectory(transport,remote,create,()=>current)
  const roots = await projectDirectory(transport,remote,{op:'roots'},()=>current)
  assert.deepEqual(roots,{kind:'roots',roots:[root]})
  const page = await projectDirectory(transport,remote,{op:'browse',path},()=>current)
  assert.ok(page.kind === 'directory')
  assert.deepEqual(page.page.directories,['正常'])
  for(const invalid of ['../out','D:/allowed/../out','file:///path','/a\\b','https://test']) {
    assert.equal(directoryOperation.safeParse({...create,path:invalid}).success,false)
  }
  assert.equal(directoryOperation.safeParse({...create,confirmed:false}).success,false)
  await assert.rejects(run(),/PROJECT_ROOT_REQUIRED/)
  moved = true; restricted = false
  await assert.rejects(run(),/TARGET_CHANGED/)
  moved = false
  for (const patch of [{local:true},{projectCreation:false},{readOnly:true},{demo:true}])
    await assert.rejects(projectDirectory(transport,{...remote,...patch},create,()=>true),/CAPABILITY_UNSUPPORTED|TARGET_CHANGED/)
  current = false
  await assert.rejects(run(),/TARGET_CHANGED/)
  current = true
  let checks = 0
  await assert.rejects(projectDirectory(transport,remote,create,()=>++checks === 1),/TARGET_CHANGED/)
  assert.equal(writes,0)
  assert.deepEqual(await run(),{kind:'created',project:{name:'中文 项目',id:'work:remote'}})
  assert.equal(writes,1)
})

test('a lost project receipt can only be recovered by the original request and matching name',async()=>{
  const fields = {name:'工作台',requestId}
  let writes = 0, reads = 0
  const receipt = {kind:'project_create',requestId,status:'completed',entityResult:{name:fields.name,projectId:'work:two'}}
  let response:object = {...receipt,requestId:randomUUID()}
  const transport = {async call(path:string,body?:unknown) {
    if (body) {assert.equal(path,'projects/create');writes++;throw Error('TIMEOUT')}
    assert.equal(path,'commands/'+requestId)
    reads++
    return response
  }}
  const check = () => projectDirectory(transport,{...host,local:true},{op:'receipt',...fields},()=>true)
  assert.equal((await createOrReadProject(transport,fields,()=>true,'C:\\Work Folder')).kind,'unknown')
  response = {...receipt,kind:'project_update'}
  assert.equal((await check()).kind,'unknown')
  response = {...receipt,entityResult:{...receipt.entityResult,name:'其他项目'}}
  assert.equal((await check()).kind,'unknown')
  response = receipt
  assert.deepEqual(await check(),{kind:'created',project:{id:'work:two',name:fields.name}})
  assert.equal(writes,1)
  assert.equal(reads,4)
})

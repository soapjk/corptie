import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionAction,sessionOperation } from '../src/main/sessionOperations'
import { messagePath,validExportName } from '../src/client/messagePath'
import { actions } from '../src/client/session'

const current = {schemaVersion:1,logicalSessionId:'logical',sessionId:'runtime',routingVersion:7,
  providerId:'p',sandbox:'workspace-write',approvalPolicy:'on-request',
  permissionControl:{mode:'custom',revision:'a'.repeat(64)}} as const
const target = {id:'runtime',title:'Current',logicalSessionId:'logical',archived:false}
const update = {op:'setPermissions',before:current,confirmed:true,sandbox:'read-only',approvalPolicy:'ask-risky'} as const
const access = {send:{available:true},stop:{available:true}}

test('session permission changes target the logical owner and require a matching receipt', async () => {
  assert.equal(actions({...access,...current}).permissions,true)
  assert.equal(actions(access).permissions,undefined)
  assert.equal(sessionOperation.safeParse({...update,confirmed:false}).success,false)
  const posted:unknown[] = []
  const host = {call:async(path:string,body?:unknown)=>{
    if (!body) {
      assert.equal(path,'sessions/runtime/capabilities')
      return {...current,secret:'private'}
    }
    assert.equal(path,'sessions/logical/composer')
    posted.push(body)
    return {...current,sandbox:'read-only',approvalPolicy:'ask-risky'}
  }}
  const read = await sessionAction(host,target.id,{op:'permissions'},()=>target)
  assert.deepEqual(read,{kind:'permissions',current})
  assert.equal((await sessionAction(host,target.id,update,()=>target)).kind,'changed')
  assert.deepEqual(posted,[{permissions:{sandbox:'read-only',approvalPolicy:'ask-risky'},
    expectedRoutingVersion:7,expectedPermissionRevision:current.permissionControl.revision}])
  await assert.rejects(sessionAction({call:async(_,body)=>body ? {...current,sessionId:'other',sandbox:'read-only',approvalPolicy:'ask-risky'} : current},
    target.id,update,()=>target),/TARGET_CHANGED/)
})

test('session permission conflicts, revocation and restricted devices cannot bypass the preset', async () => {
  let writes=0,revoked=false
  const host = {call:async (_:string,body?:unknown)=>{ if (body) writes++;return current }}
  for (const change of [{routingVersion:8},{providerId:'other'},{sessionId:'old'},
    {permissionControl:{mode:'custom' as const,revision:'b'.repeat(64)}}]) {
    await assert.rejects(sessionAction(host,target.id,{...update,before:{...current,...change}},()=>target))
  }
  const preset = {...current,permissionControl:{...current.permissionControl,mode:'preset' as const}}
  await assert.rejects(sessionAction({call:async(_,body)=>{ if(body) writes++;return preset }},target.id,
    {...update,before:preset},()=>target),/CAPABILITY_UNSUPPORTED/)
  await assert.rejects(sessionAction({call:async(_,body)=>{ if(body) writes++;revoked=true;return current }},target.id,
    update,()=>revoked?undefined:target),/TARGET_CHANGED/)
  assert.equal(writes,0)
  await assert.rejects(sessionAction({call:async(_,body)=>{if (body) {writes++;throw Error('CONNECTION_FAILED')};return current}},
    target.id,update,()=>target),/CONNECTION_FAILED/)
  assert.equal(writes,1)
})

test('Windows document destinations preserve drive, spaces, unicode and long names without shell links', () => {
  const long = 'D:/项目 空格/'+'长文件夹/'.repeat(70)+'readme.md'
  assert.equal(messagePath('file:///'+encodeURI(long)),long)
  assert.equal(messagePath('D:%5C中文%20项目%5Ca.txt'),'D:\\中文 项目\\a.txt')
  assert.equal(messagePath('file:///Users/work/a%20b.pdf'),'/Users/work/a b.pdf')
  for(const bad of ['C:rel.txt','file://host/share/test.pdf','//host/share/f','\\\\?\\C:\\a.txt',
    'C:/work/file.txt:stream','C:/work/%2e%2e/a.md','C:/NUL.txt','C:/aux.txt','C:/work/end.',
    'C:/bad%ZZ/a.txt','C:/bad%00/a.md','javascript:run()',long.repeat(16)]) assert.equal(messagePath(bad),'',bad)
  for(const name of ['nul.pdf','x:y','s/abc','lpt1.csv','COM¹.txt','a.','name ']) assert.equal(validExportName(name),false)
})

test('revision requests are tied to a specific result and a fresh child receipt',async()=>{
  const parent = 'session:parent', child = 'session:child'
  const target = {id:'runtime',logicalSessionId:parent,workerSessionId:parent,projectId:'p',archived:false,title:'Parent'}
  const status = {workerSessionId:child,logicalSessionId:child,parentWorkerSessionId:parent,parentLogicalSessionId:parent,
    title:'child',revisionOffer:{dispatchId:'prior',finalMessageId:'message',revision:'f'.repeat(64)}}
  const op = {op:'requestRevision',childId:child,title:'child',dispatchId:'prior',reason:'add tests',
    revision:'f'.repeat(64),confirmed:true,requestId:'ef7f6c40-16dd-4492-9932-a5d2988876ea'} as const
  let writes=0
  const host={call:async (path:string,body?:unknown)=>{
    assert.equal(path,'sessions/session%3Achild/child-delivery')
    if(!body) return status
    writes++
    assert.equal((body as {parentLogicalSessionId:string}).parentLogicalSessionId,parent)
    return {...status,dispatchId:'new',requestId:op.requestId,reviewedDispatchId:'prior',status:'accepted'}
  }}
  await assert.rejects(sessionAction(host,target.id,{...op,revision:'b'.repeat(64)},()=>target),/TARGET_CHANGED/)
  assert.deepEqual(await sessionAction(host,target.id,op,()=>target),{kind:'revisionReceipt',dispatchId:'new'})
  assert.equal(writes,1)
})

test('workspace recovery requires the local capability, a live owner and one strict confirmation',async()=>{
  const row={...target,logicalSessionId:'logical:owner'}
  const before={schemaVersion:1 as const,sessionId:row.id,logicalSessionId:row.logicalSessionId,routingVersion:7,
    token:'cb96f20e-9d4e-44ef-a7e3-e24f271f7197'}
  const option={worktreeId:'tree',path:'D:/项目',branchName:'dev',isMain:false}
  const action={op:'recoverWorkspace',choice:{action:'switch',targetWorktreeId:'tree'},before,confirmed:true} as const
  const actions:unknown[]=[]
  const connection={call:async(path:string,body?:unknown)=>{
    if(!body){
      assert.equal(path,'sessions/runtime/workspace-recovery?owner=logical%3Aowner')
      return {...before,canRebuild:false,orphaned:true,originalBranchName:'old',originalPath:'D:/old',worktrees:[{...option,key:'SECRET'}]}
    }
    assert.equal(path,'sessions/runtime/workspace-recovery')
    actions.push(body)
    return {...before,outcome:'recovered'}
  }}
  assert.ok(sessionOperation.safeParse(action).success)
  for (const other of [{...action,confirmed:false},{...action,choice:{action:'rebuild',targetWorktreeId:'tree'}},
    {...action,path:'D:/forged'}])assert.equal(sessionOperation.safeParse(other).success,false)
  await assert.rejects(sessionAction(connection,row.id,action,()=>row,undefined,true),/CAPABILITY_UNSUPPORTED/)
  const inspect=await sessionAction(connection,row.id,{op:'workspaceRecovery'},()=>row,undefined,false,undefined,true)
  assert.equal(inspect.kind,'workspaceRecovery')
  if(inspect.kind==='workspaceRecovery')assert.deepEqual(inspect.state.worktrees,[option])
  const submit=(service:Parameters<typeof sessionAction>[0],data:typeof action=action)=>
    sessionAction(service,row.id,data,()=>row,undefined,false,undefined,true)
  await assert.rejects(submit(connection,{...action,before:{...before,logicalSessionId:'logical:other'}}),/TARGET_CHANGED/)
  assert.deepEqual(await submit(connection),{kind:'workspaceRecoveryReceipt',outcome:'recovered'})
  assert.deepEqual(actions,[{owner:row.logicalSessionId,token:before.token,confirmed:true,action:'switch',targetWorktreeId:'tree'}])
  await assert.rejects(submit({call:async()=>({...before,routingVersion:8,outcome:'recovered'})}),/WORKSPACE_RECOVERY_UNCERTAIN/)
  let calls=0
  await assert.rejects(submit({call:async()=>{calls++;throw Error('TIMEOUT')}}),/WORKSPACE_RECOVERY_UNCERTAIN/)
  assert.equal(calls,1)
})

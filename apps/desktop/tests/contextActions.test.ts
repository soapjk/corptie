import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { contextAction,contextOperation,type ContextOperation } from '../src/main/contextActions'
import { readHealth } from '../src/main/management'

const key = 'session:runtime'
const owner = 'logical:one'
const current = {id:key,logicalSessionId:owner,workerSessionId:owner,archived:false,title:'One'}
const host = {name:'Direct',scope:'target',online:true,local:true,demo:false,tasks:true,chat:true,inspectorWrite:true}
const path = 'sessions/session%3Aruntime/inspector'
const identity = {referenceId:'ref:1',updatedAt:'2026-12-30T00:00:00Z'}
const reference = {...identity,ownerSessionId:key,targetType:'localFile',enabled:true,displayName:'reference.md',status:'available',
  locator:'/private',metadata:{private:true},snapshotText:'private'}
const snapshot = {schemaVersion:1,sessionId:key,resolvedSessionId:key,environment:{logicalSessionId:owner,routingVersion:5,provider:'one'},
  sections:{references:[reference],providers:[{id:'one',name:'First',available:true},{id:'two',name:'Second',available:true,private:'private'}]}}
const before = {logicalSessionId:owner,resolvedSessionId:key,routingVersion:5}
const mutation = {requestId:randomUUID(),confirmed:true as const,before}
const toggle = {op:'toggle' as const,...mutation,item:identity,enabled:false}
const pick = async()=>undefined

test('context requires an explicit writable host and projects only the named viewer data',async()=>{
  const health = (cap:object) => readHealth({call:async()=>({service:'corptie',inventoryLists:true,messages:true,...cap})})
  assert.equal((await health({})).inspectorWrite,false)
  assert.equal((await health({inspectorWrite:true,readOnly:true})).inspectorWrite,false)
  assert.equal((await health({inspectorWrite:true})).inspectorWrite,true)
  const api = {call:async()=>snapshot}
  const result = await contextAction(api,host,key,{op:'read'},()=>current,pick)
  assert.ok(result.kind === 'context')
  assert.equal(result.references?.[0].referenceId,identity.referenceId)
  assert.doesNotMatch(JSON.stringify(result),/private|metadata|locator|snapshotText/)
  await assert.rejects(contextAction(api,{...host,inspectorWrite:false},key,toggle,()=>current,pick),/TARGET_CHANGED/)
  await assert.rejects(contextAction(api,host,key,toggle,()=>({...current,sessionPurpose:'coordinationShadow'}),pick),/TARGET_CHANGED/)
  await assert.rejects(contextAction({call:async()=>({...snapshot,resolvedSessionId:'another'})},host,key,toggle,()=>current,pick),/TARGET_CHANGED/)
})

test('context commands compare route, reference revision, ownership and reconcile only the same mutation',async()=>{
  let writes = 0
  const api = {async call(route:string,body?:unknown) {
    if (route === path) return snapshot
    if (route === 'commands/'+mutation.requestId) return {kind:'inspector:reference.update',
      requestId:mutation.requestId,status:'completed',inspectorResult:{metadata:'private'}}
    assert.equal(route,path+'/commands')
    assert.deepEqual(body,{action:'reference.update',requestId:mutation.requestId,fields:{id:'ref:1',enabled:false}})
    writes++
    throw Error('TIMEOUT')
  }}
  const run = (action:ContextOperation)=>contextAction(api,host,key,action,()=>current,pick)
  for (const change of [{before:{...before,routingVersion:4}},{item:{...identity,updatedAt:'old'}},{enabled:true}])
    await assert.rejects(run({...toggle,...change}),/TARGET_CHANGED/)
  await assert.rejects(run({...mutation,op:'add',targetType:'session',targetId:key}),/TARGET_CHANGED/)
  assert.deepEqual(await run(toggle),{kind:'changed'})
  assert.equal(writes,1)
})

test('only the native picker supplies local paths and remote file operations cannot use the client disk',async()=>{
  const file = {...mutation,op:'file' as const,replace:identity}
  const api = {call:async()=>assert.fail('unexpected call')}
  assert.equal(contextOperation.safeParse({...file,locator:'/private'}).success,false)
  assert.equal(contextOperation.safeParse({...file,confirmed:false}).success,false)
  assert.deepEqual(await contextAction(api,host,key,file,()=>current,pick),{kind:'cancelled'})
  await assert.rejects(contextAction(api,{...host,local:false},key,file,()=>current,async()=>assert.fail()),/CAPABILITY_UNSUPPORTED/)
  let bound = true
  await assert.rejects(contextAction(api,host,key,file,()=>bound?current:undefined,async()=>{
    bound = false
    return '/selected-file'
  }),/TARGET_CHANGED/)
  for (const address of ['file:///sensitive','https://name:secret@example.invalid','data:text/plain,test']) {
    assert.equal(contextOperation.safeParse({...mutation,op:'web',address}).success,false)
  }
})

test('provider switches require a current available destination and distinguish deferred from committed results',async()=>{
  const action = {...mutation,op:'provider' as const,from:'one',providerId:'two'}
  let result:object = {status:'waitingForTurn',toProviderId:'two'}
  let writes = 0
  const api = {async call(route:string,body?:unknown) {
    if (route === path) return snapshot
    assert.deepEqual(body,{requestId:mutation.requestId,action:'provider.switch',fields:{expectedRoutingVersion:5,providerId:'two',confirmed:true}})
    writes++
    return {requestId:mutation.requestId,status:'completed',kind:'inspector:provider.switch',inspectorResult:result}
  }}
  const run = (input:ContextOperation) => contextAction(api,host,key,input,()=>current,pick)
  await assert.rejects(run({...action,from:'different'}),/TARGET_CHANGED/)
  await assert.rejects(run({...action,providerId:'unknown'}),/TARGET_CHANGED/)
  assert.equal(writes,0)
  assert.deepEqual(await run(action),{kind:'waiting'})
  const switched = {status:'committed',logicalSession:{logicalSessionId:owner,routingVersion:6,activeBinding:{providerId:'two',secret:'private'}}}
  result = {...switched,toolHostStatus:'ready'}
  assert.deepEqual(await run({...action,requestId:mutation.requestId}),{kind:'switched',ready:true})
  result = {...switched,logicalSession:{...switched.logicalSession,logicalSessionId:'another'}}
  await assert.rejects(run(action),/TARGET_CHANGED/)
})

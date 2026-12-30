import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { rootAction, type RootState } from '../src/bridge/dataRoot'
import { RootMigration } from '../src/main/dataRoot'

function fixture() {
  const controller=new RootMigration()
  const source='C:\\Users\\测试\\old', parent='D:\\新 目录'
  const container=parent+'\\CorptieData',target=container+'\\Data'
  const preview={source,container,target,token:randomUUID()}
  let state:RootState={source,target:null,phase:'idle',moving:false,restartRequired:false,error:null,operationId:null}
  const actions:object[]=[]
  const prepared:string[]=[], confirmations:string[]=[]
  let current=true,restarts=0
  const service={
    async call(input:object) {
      actions.push(input)
      if(!('action' in input))throw Error('unknown')
      if(input.action==='status')return state
      if(input.action==='preview')return preview
      assert.deepEqual(input,{action:'move',token:preview.token,confirmed:true})
      assert.equal(controller.moving,true)
      state={...state,target,phase:'restartRequired',restartRequired:true,operationId:randomUUID()}
      return state
    },
    async pick():Promise<string|undefined>{return parent},
    async prepare(path:string){prepared.push(path)},
    async confirm(_message:string,detail:string){confirmations.push(detail);return true},
    current:()=>current,
    restart:()=>{restarts++}
  }
  return {controller,source,parent,container,target,preview,actions,prepared,confirmations,service,
    changeTarget(){current=false},restarts:()=>restarts,rotate(){state={...state,operationId:randomUUID()}}}
}

test('only the native chooser and matching host preview can start the exact migration',async()=>{
  assert.equal(rootAction.safeParse({op:'choose',path:'C:\\forged'}).success,false)
  assert.equal(rootAction.safeParse({op:'move',confirmed:true}).success,false)
  const f=fixture()
  const result=await f.controller.perform({op:'choose'},f.service)
  assert.equal(result.phase,'restartRequired')
  assert.equal(f.controller.moving,false)
  assert.deepEqual(f.prepared,[f.container])
  assert.ok(f.confirmations[0].includes(f.source) && f.confirmations[0].includes(f.target))
  assert.deepEqual(f.actions[1],{action:'preview',path:f.parent})
  assert.equal(f.restarts(),0)
  await assert.rejects(f.controller.perform({op:'restart',operationId:'other'},f.service),/TARGET_CHANGED/)
  const restart={op:'restart' as const,operationId:result.operationId!}
  await f.controller.perform(restart,f.service)
  assert.equal(f.restarts(),1)
  f.service.confirm=async()=>{f.rotate();return true}
  await assert.rejects(f.controller.perform(restart,f.service),/TARGET_CHANGED/)
  assert.equal(f.restarts(),1)
})

test('cancel, redirected host paths and a stale device never create a destination',async()=>{
  for(const choice of ['picker','cancel','redirect','source','stale']) {
    const f=fixture()
    if(choice==='picker')f.service.pick=async()=>undefined
    if(choice==='cancel')f.service.confirm=async()=>false
    if(choice==='redirect')f.preview.target='E:\\other'
    if(choice==='source')f.preview.source='C:\\other'
    if(choice==='stale')f.service.confirm=async()=>{f.changeTarget();return true}
    const operation=f.controller.perform({op:'choose'},f.service)
    if(choice==='picker'||choice==='cancel')assert.equal((await operation).phase,'idle')
    else await assert.rejects(operation,/TARGET_CHANGED/)
    assert.equal(f.prepared.length,0)
    assert.equal(f.actions.length,choice==='picker'?1:2)
    assert.equal(f.controller.moving,false)
  }
})

test('concurrent requests cannot repeat writes and status is readable while a selection is open',async()=>{
  const f=fixture()
  let release!:(answer:boolean)=>void
  const dialog=new Promise<boolean>(resolve=>{release=resolve})
  f.service.confirm=()=>dialog
  const pending=f.controller.perform({op:'choose'},f.service)
  await assert.rejects(f.controller.perform({op:'choose'},f.service),/IN_PROGRESS/)
  assert.equal((await f.controller.perform({op:'status'},f.service)).phase,'idle')
  release(true)
  await pending
  assert.deepEqual(f.prepared,[f.container])
  await assert.rejects(f.controller.perform({op:'choose'},f.service),/IN_PROGRESS/)
})

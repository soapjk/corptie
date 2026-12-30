import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {runSsh,sshRequest} from '../src/main/desktopSsh'
const host={local:true,desktopSsh:true,scope:'test',online:true,chat:true,tasks:true,demo:false,name:'local'}
const key={connectionId:'ssh-connection:'+randomUUID(),hostIdentity:'ssh-host:'+'a'.repeat(64)}
const open=sshRequest.parse({...key,op:'open',confirmed:true})
test('SSH IPC rejects remote callers, unapproved parameters, passwords and stale host identities',async()=>{
  const transport={call:async()=>({kind:'list',aliases:[],connections:[]})}
  for (const override of [{demo:true},{local:false},{readOnly:true},{desktopSsh:false}])
    await assert.rejects(runSsh(transport,{...host,...override},open,async()=>true),/CAPABILITY_UNAVAILABLE/)
  assert.equal(sshRequest.safeParse({...open,password:'x'}).success,false)
  assert.equal(sshRequest.safeParse({...open,confirmed:false}).success,false)
  assert.equal(sshRequest.safeParse({op:'inspect',source:'ssh x\nother'}).success,false)
  await assert.rejects(runSsh(transport,host,open,async()=>true),/SSH_HOST_IDENTITY_CHANGED/)
})
test('SSH IPC reviews the saved label and exact host before a write and redacts unrelated response fields',async()=>{
  const calls:string[]=[]
  const transport={call:async(path:string,body?:unknown)=>{
    assert.equal(path,'desktop-ssh')
    const op=(body as {op:string}).op;calls.push(op)
    if(op==='list')return {kind:'list',aliases:[],connections:[{...key,hostAlias:'dev',label:'server',credentialRef:'private'}]}
    return {kind:'opened',hostId:randomUUID(),secret:'private'}
  }}
  assert.equal((await runSsh(transport,host,open,async()=>false)).kind,'cancelled')
  const out=await runSsh(transport,host,open,async(_,detail)=>detail.includes(key.hostIdentity)&&detail.includes('server'))
  assert.equal(out.kind,'opened')
  assert.doesNotMatch(JSON.stringify(out),/private/)
  assert.deepEqual(calls,['list','list','open'])
})

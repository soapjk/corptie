import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto'
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {trustedRelease,updateRequest,verifiedRelease,WindowsUpdate} from '../src/main/windowsUpdate'

const pair=generateKeyPairSync('ed25519')
const policy={url:'https://updates.example.invalid/win/stable.json',signerSha256:'a'.repeat(64),
  publicKey:pair.publicKey.export({type:'spki',format:'der'}).toString('base64')}
const bytes=Buffer.from('mock setup bytes')
const item={product:'corptie-desktop',platform:'win32-x64',channel:'stable',version:'0.10.0',buildId:randomUUID(),
  expires:new Date(Date.now()+3600000).toISOString(),sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length}
function envelope(overrides:Record<string,unknown>={}) {
  const data=Buffer.from(JSON.stringify({...item,...overrides}))
  return {payload:data.toString('base64'),signature:sign(null,data,pair.privateKey).toString('base64')}
}
const allowed=()=>true
const accept=async()=>true
const reject=async():Promise<never>=>assert.fail('no approval expected')

test('the packaged update policy rejects user endpoints and arbitrary executable paths, and requires a live signed x64 release',()=>{
  assert.deepEqual(trustedRelease(policy),policy)
  for (const override of [{url:'http://example.invalid/manifest'},{url:'https://a:b@example.invalid/'},
    {url:'https://example.invalid/?redirect=true'},{url:'file:///demo'},{url:'https://github.com/example'},
    {publicKey:'AA=='},{signerSha256:'unknown'},{privateKey:'no'}])assert.throws(()=>trustedRelease({...policy,...override}))
  assert.equal(updateRequest.safeParse({op:'check',url:policy.url}).success,false)
  assert.equal(updateRequest.safeParse({op:'install',token:randomUUID(),confirmed:false}).success,false)
  assert.equal(verifiedRelease(policy,envelope(),'0.9.5')?.version,item.version)
  assert.equal(verifiedRelease(policy,envelope(),item.version),undefined)
  assert.equal(verifiedRelease(policy,envelope(),'1.0.0'),undefined)
  for (const override of [{platform:'linux'},{product:'unrelated'},{channel:'edge'},{buildId:'invalid'},
      {expires:'2017-01-01T00:00:00Z'},{bytes:0},{bytes:2**31},{url:'https://invalid/other.exe'}])
    assert.throws(()=>verifiedRelease(policy,envelope(override),'0.9.5'))
  assert.throws(()=>verifiedRelease(policy,{...envelope(),payload:envelope({version:'5.0.0'}).payload},'0.9.5'))
  const other=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'der'}).toString('base64')
  assert.throws(()=>verifiedRelease({...policy,publicKey:other},envelope(),'0.9.5'))
})

async function fixture(t:TestContext,setup=bytes,badSigner=false) {
  const temp=await mkdtemp(join(tmpdir(),'corptie-unit-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const requested:string[]=[]
  const launched:string[]=[]
  let config={...policy}
  const manager=new WindowsUpdate(temp,temp,'0.9.5',async(url,max,write)=>{
    requested.push(url)
    const data=url===policy.url?Buffer.from(JSON.stringify(envelope())):setup
    assert.ok(data.length<=max)
    await write(data.subarray(0,3))
    await write(data.subarray(3))
    return data.length
  },async(file,release,settings)=>{
    assert.equal(settings.signerSha256,policy.signerSha256)
    assert.equal(release.buildId,item.buildId)
    assert.deepEqual(await readFile(file),bytes)
    if(badSigner) throw Error('signer mismatch')
    launched.push(file)
  },async()=>({...config}))
  async function check() {
    const offer=await manager.run({op:'check'},allowed,reject)
    assert.equal(offer.state,'available')
    if(offer.state!=='available')throw Error('missing offer')
    return {op:'install',token:offer.token,confirmed:true} as const
  }
  return {temp,manager,check,requested,launched,config}
}
test('no network on startup or missing trust configuration, no user application controls the download path',async t=>{
  const {temp,manager,check,requested,launched}=await fixture(t)
  const missing=new WindowsUpdate(temp,temp,'0.9.5',reject,reject)
  assert.equal((await missing.run({op:'check'},allowed,reject)).state,'unconfigured')
  assert.equal((await manager.run({op:'status'},allowed,reject)).state,'ready')
  assert.equal(requested.length,0)
  const input=await check()
  assert.deepEqual(requested,[policy.url])
  const result=await manager.run(input,allowed,async(version,length)=>version===item.version && length===bytes.length)
  assert.equal(result.state,'started')
  assert.deepEqual(requested,[policy.url,'https://updates.example.invalid/win/Corptie-Setup-0.10.0-x64.exe'])
  assert.equal(launched.length,1)
  await assert.rejects(manager.run(input,allowed,accept),/UPDATE_STALE/)
})
test('a cancelled confirmation, policy change, concurrent action or migration cannot trigger a download',async t=>{
  const {manager,check,requested,config,launched}=await fixture(t)
  const input=await check()
  assert.equal((await manager.run(input,allowed,async()=>{
    await assert.rejects(manager.run({op:'check'},allowed,reject),/UPDATE_BUSY/)
    return false
  })).state,'cancelled')
  await assert.rejects(manager.run(input,allowed,accept),/UPDATE_STALE/)
  const next=await check()
  config.signerSha256='b'.repeat(64)
  await assert.rejects(manager.run(next,allowed,reject),/UPDATE_STALE/)
  let current=true
  await assert.rejects(manager.run(await check(),()=>current,async()=>{current=false;return true}),/UPDATE_BUSY/)
  assert.ok(requested.every(url=>url===policy.url))
  assert.equal(launched.length,0)
})
test('partial, tampered or untrusted installers are discarded and never reported as started',async t=>{
  for (const setup of [bytes.subarray(1),Buffer.alloc(bytes.length),bytes]) {
    const {manager,check,temp,launched}=await fixture(t,setup,setup===bytes)
    await assert.rejects(manager.run(await check(),allowed,accept),setup===bytes?/UPDATE_LAUNCH_FAILED/:/UPDATE_UNTRUSTED/)
    assert.deepEqual(await readdir(temp),[])
    assert.equal(launched.length,0)
  }
})

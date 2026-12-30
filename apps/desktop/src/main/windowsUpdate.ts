import {createHash,createPublicKey,randomUUID,verify} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,open,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {z} from 'zod'

export const updateRequest=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('check')}),
  z.strictObject({op:z.literal('install'),token:z.uuid(),confirmed:z.literal(true)})
])
export type UpdateInput=z.infer<typeof updateRequest>
const digest=z.string().regex(/^[0-9a-f]{64}$/)
const version=z.string().regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/)
const policy=z.strictObject({url:z.string().url(),publicKey:z.base64().max(256),signerSha256:digest})
const release=z.strictObject({product:z.literal('corptie-desktop'),platform:z.literal('win32-x64'),channel:z.literal('stable'),
  version,buildId:z.uuid(),expires:z.iso.datetime(),sha256:digest,bytes:z.int().positive().max(1024*1024*1024)})
const signed=z.strictObject({payload:z.base64().max(8192),signature:z.base64().max(128)})
type Release=z.infer<typeof release>
type Policy=z.infer<typeof policy>
export type UpdateState = {state:'unconfigured'|'ready'|'current'|'started'|'cancelled'} |
  {state:'available';version:string;bytes:number;token:string;buildId:string}

function check(value:unknown,code='UPDATE_UNTRUSTED'):asserts value {
  if(!value) throw Error(code)
}

// Trust roots are packaged under Program Files. Neither the network nor IPC
// supplies a verification key, executable path, signer or arbitrary URL.
export function trustedRelease(input:unknown) {
  const settings=policy.parse(input)
  const url=new URL(settings.url)
  check(url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash &&
    !/(^|\.)(github\.com|githubusercontent\.com)$/i.test(url.hostname))
  const key=createPublicKey({key:Buffer.from(settings.publicKey,'base64'),format:'der',type:'spki'})
  check(key.asymmetricKeyType==='ed25519' && key.export({format:'der',type:'spki'}).toString('base64')===settings.publicKey)
  return settings
}
export function verifiedRelease(settings:Policy,raw:unknown,current:string):Release|undefined {
  const envelope=signed.parse(raw)
  const bytes=Buffer.from(envelope.payload,'base64')
  const key=createPublicKey({key:Buffer.from(settings.publicKey,'base64'),format:'der',type:'spki'})
  check(key.asymmetricKeyType==='ed25519' && verify(null,bytes,key,Buffer.from(envelope.signature,'base64')))
  const item=release.parse(JSON.parse(bytes.toString('utf8')))
  check(Date.parse(item.expires)>Date.now())
  const old=version.parse(current).split('.').map(Number)
  const difference=item.version.split('.').map((n,i)=>Number(n)-old[i]).find(delta=>delta!==0)
  return difference && difference>0 ? item : undefined
}

async function download(url:string,max:number,write:(chunk:Uint8Array)=>Promise<void>) {
  const response=await fetch(url,{redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(300000)})
  check(response.status===200 && response.body && !response.redirected,'UPDATE_NETWORK')
  let length=0
  const reader=response.body.getReader()
  try {
    while(true) {
      const {done,value}=await reader.read()
      if(done)return length
      length+=value.byteLength
      check(length<=max)
      await write(value)
    }
  } finally {await reader.cancel().catch(()=>{})}
}

// Keep a read-only handle without delete/write sharing through UAC handoff.
// The PowerShell program is constant. No path is interpolated into code.
const verifyAndStart=String.raw`
$ErrorActionPreference = "Stop"
$file = $env:CORPTIE_SETUP_FILE
$handle = [IO.File]::Open($file, "Open", "Read", "Read")
try {
  $hash = [Security.Cryptography.SHA256]::Create()
  if ([BitConverter]::ToString($hash.ComputeHash($handle)).Replace("-","") -ine $env:CORPTIE_SETUP_HASH) { throw "Hash mismatch" }
  $auth = Get-AuthenticodeSignature -LiteralPath $file
  if ($auth.Status -ne "Valid" -or !$auth.SignerCertificate) { throw "Invalid signature" }
  $pin = [BitConverter]::ToString($hash.ComputeHash($auth.SignerCertificate.RawData)).Replace("-","")
  if ($pin -ine $env:CORPTIE_SIGNER_HASH) { throw "Signer mismatch" }
  $child = Start-Process -FilePath $file -Verb RunAs -WorkingDirectory ([Environment]::SystemDirectory) -PassThru
  if (!$child) { throw "Installer not started" }
} finally { $handle.Dispose() }
`
async function launch(file:string,item:Release,settings:Policy) {
  const root=process.env.SystemRoot || 'C:\\Windows'
  const ps=join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
  await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-Command',verifyAndStart],{
    windowsHide:true,timeout:120000,maxBuffer:8192,
    env:{SystemRoot:root,Path:join(root,'System32'),TEMP:process.env.TEMP,TMP:process.env.TMP,
      PSModulePath:join(root,'System32','WindowsPowerShell','v1.0','Modules'),
      CORPTIE_SETUP_FILE:file,CORPTIE_SETUP_HASH:item.sha256,CORPTIE_SIGNER_HASH:settings.signerSha256}
  })
}
export class WindowsUpdate {
  private pending?:{item:Release;token:string;settings:Policy}
  private busy=false
  constructor(resources:string,private temp:string,private installed:string,private transfer=download,
    private start=launch,private load=async()=>JSON.parse(await readFile(join(resources,'windows-update.json'),'utf8'))) {}

  async run(input:UpdateInput,allowed:()=>boolean,confirm:(version:string,bytes:number)=>Promise<boolean>):Promise<UpdateState> {
    check(!this.busy && allowed(),'UPDATE_BUSY')
    this.busy=true
    try {
      let settings:Policy
      try { settings=trustedRelease(await this.load()) }
      catch (error) {
        if((error as NodeJS.ErrnoException).code==='ENOENT')return {state:'unconfigured'}
        throw Error('UPDATE_UNTRUSTED')
      }
      if(input.op==='status') return {state:'ready'}
      const last=this.pending
      this.pending=undefined
      if(input.op==='check') {
        const chunks:Buffer[]=[]
        await this.transfer(settings.url,16384,async chunk=>{chunks.push(Buffer.from(chunk))})
          .catch(()=>{throw Error('UPDATE_NETWORK')})
        let item
        try {item=verifiedRelease(settings,JSON.parse(Buffer.concat(chunks).toString('utf8')),this.installed)}
        catch { throw Error('UPDATE_UNTRUSTED') }
        if(!item)return {state:'current'}
        const token=randomUUID()
        this.pending={item,token,settings}
        return {state:'available',token,bytes:item.bytes,version:item.version,buildId:item.buildId}
      }
      check(last && last.token===input.token && JSON.stringify(last.settings)===JSON.stringify(settings) &&
        Date.parse(last.item.expires)>Date.now(),'UPDATE_STALE')
      const {item}=last
      if (!await confirm(item.version,item.bytes)) return {state:'cancelled'}
      check(allowed(),'UPDATE_BUSY')
      const folder=await mkdtemp(join(this.temp,'corptie-update-'))
      let started=false
      try {
        const name='Corptie-Setup-'+item.version+'-x64.exe'
        const file=join(folder,name)
        const handle=await open(file,'wx',0o600)
        const hash=createHash('sha256')
        try {
          const count=await this.transfer(new URL(name,settings.url).href,item.bytes,async bytes=>{
            hash.update(bytes)
            await handle.writeFile(bytes)
          }).catch(()=>{throw Error('UPDATE_NETWORK')})
          check(count===item.bytes && hash.digest('hex')===item.sha256 && Date.parse(item.expires)>Date.now())
          await handle.sync()
        } finally {await handle.close()}
        check(allowed(),'UPDATE_BUSY')
        await this.start(file,item,settings).catch(()=>{throw Error('UPDATE_LAUNCH_FAILED')})
        started=true
        return {state:'started'}
      } finally {if(!started) await rm(folder,{recursive:true,force:true})}
    } finally {this.busy=false}
  }
}

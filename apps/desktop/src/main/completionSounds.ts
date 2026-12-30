import { createHash,randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rename,writeFile } from 'node:fs/promises'
import { z } from 'zod'
import type { CompletionSound } from '../bridge/sounds'

export const sound=z.enum(['default','message','mail','reminder','sms','off'])
const files=z.record(z.hash('sha256'),sound)
export function soundKey(server:string,remote:string|undefined,session:string) {
  return createHash('sha256').update(JSON.stringify([server,remote??null,session])).digest('hex')
}

export class CompletionSounds {
  private values:Record<string,CompletionSound>={}
  private writing=false
  constructor(private file:string) {
    try { this.values=files.parse(JSON.parse(readFileSync(file,'utf8'))) }
    catch { /* Use the system default for a missing or unreadable preference. */ }
  }
  read(key:string) { return this.values[key] ?? 'default' }
  async set(key:string,value:CompletionSound) {
    if(this.writing)throw Error('CONFIGURATION_BUSY')
    const next={...this.values}
    if(value==='default')delete next[key]
    else next[key]=value
    const temp=this.file+'.'+randomUUID()
    this.writing=true
    try {
      await writeFile(temp,JSON.stringify(next),{mode:0o600,flag:'wx'})
      await rename(temp,this.file)
      this.values=next
    } finally {this.writing=false}
  }
}

const eventNames={message:'IM',mail:'Mail',reminder:'Reminder',sms:'SMS'} as const
export function notificationOptions(body:string,enabled:boolean,choice:CompletionSound='default') {
  const silent=!enabled || choice==='off'
  if(silent || choice==='default')return {title:'Corptie',body,silent}
  const text=body.replace(/[\ud800-\udfff]/gu,'�').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const toastXml='<toast><visual><binding template="ToastGeneric"><text>Corptie</text><text>'+text+
    '</text></binding></visual><audio src="ms-winsoundevent:Notification.'+eventNames[choice]+'"/></toast>'
  return {title:'Corptie',body,silent:false,toastXml}
}

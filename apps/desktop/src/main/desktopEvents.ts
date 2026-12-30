import { uiText } from '../bridge/locale'
import type { CompletionSound } from '../bridge/sounds'
import { z } from 'zod'
import { scoped } from '../bridge/devices'
import type { Session } from '../bridge/api'

export const behavior = z.strictObject({
  assistantShortcut:z.boolean().default(false), keepRunning:z.boolean(), notifications:z.boolean(), sound:z.boolean(), preview:z.boolean(),
  completed:z.boolean(), failed:z.boolean(), waiting:z.boolean()
})
export type Behavior = z.infer<typeof behavior>
export const defaults:Behavior = { assistantShortcut:false, keepRunning:false, notifications:false, sound:false, preview:false, completed:true, failed:true, waiting:true }
const names = { completed:uiText('会话已完成', "Session complete"), failed:uiText('会话执行失败', "Session failed"), waiting:uiText('会话等待处理', "Session pending") }
function category(status?:string) {
  if (status === 'complete' || status === 'completed' || status === 'idle') return 'completed'
  if (status === 'failed') return 'failed'
  if (['waiting','blocked','paused','waiting_for_user'].includes(status ?? '')) return 'waiting'
}

// A page refresh is an observation, not a new event. Ignore first sightings
// and repeated terminal snapshots. Keep a bounded cache of status only.
export class DesktopEvents {
  private muted = new Set<string>()
  mute(key:string, next?:boolean) {
    if (next) this.muted.add(key)
    if (next === false) this.muted.delete(key)
    return this.muted.has(key)
  }
  reset() { this.last.clear() }
  private last = new Map<string,string>()
  remove(scope:string) {
    for (const key of this.muted) if (key.startsWith(scope + '/')) this.muted.delete(key)
    for (const key of this.last.keys()) if (key.startsWith(scope + '/')) this.last.delete(key)
  }
  observe(scope:string, rows:Session[], options:Behavior, completed?:(id:string)=>CompletionSound) {
    const result:{ key:string; body:string; sound?:CompletionSound }[] = []
    for (const row of rows) {
      const status = row.executionStatus
      if (!status || row.sessionPurpose === 'coordinationShadow') continue
      const key = scoped(scope,row.id)
      const previous = this.last.get(key)
      if (previous === status) continue
      this.last.delete(key)
      this.last.set(key,status)
      if (this.last.size > 5000) this.last.delete(this.last.keys().next().value!)
      const type = category(status)
      if (this.muted.has(key) || !previous || !type || category(previous) === type || !options.notifications || !options[type]) continue
      if (type === 'completed' && !['running','active','queued','starting'].includes(previous)) continue
      result.push({ key, ...(type==='completed' && completed && {sound:completed(row.id)}), body:names[type] + (options.preview ? ' · ' + row.title.slice(0,100) : '') })
    }
    return result
  }
}

export type OperationOutcome = 'completed' | 'failed' | 'waiting'
export function jobOutcome(status:string):OperationOutcome | undefined {
  if (status==='completed') return 'completed'
  if (status==='failed') return 'failed'
  if (['paused','blocked','awaiting_confirmation'].includes(status)) return 'waiting'
}

// Track only work started in this desktop. A foreground progress read defers
// the next background read. An older reply cannot revive a finished job.
type JobWatch = {scope:string; timer?:ReturnType<typeof setTimeout>}
export class JobWatches {
  private pending = new Map<string,JobWatch>()
  constructor(private readonly delay=12000) {}
  observe(scope:string,id:string,status:string,started:boolean,read:()=>Promise<string>,
    finish:(outcome:OperationOutcome)=>void) {
    const key=scoped(scope,id)
    const prior=this.pending.get(key)
    if (!started && !prior) return
    clearTimeout(prior?.timer)
    this.pending.delete(key)
    const outcome = jobOutcome(status)
    if (outcome) { finish(outcome); return }
    if (!['queued','running','cancellation_requested','replanning'].includes(status)) return
    const watch:JobWatch={scope}
    this.pending.set(key,watch)
    const poll=async()=>{
      if (this.pending.get(key)!==watch) return
      try {
        const next=await read()
        if (this.pending.get(key)===watch) this.observe(scope,id,next,false,read,finish)
      } catch {
        if (this.pending.get(key)===watch) this.pending.delete(key)
      }
    }
    watch.timer=setTimeout(poll,this.delay)
  }
  clear(scope?:string){
    for (const [key,watch] of this.pending) {
      if (scope && watch.scope!==scope) continue
      clearTimeout(watch.timer)
      this.pending.delete(key)
    }
  }
}

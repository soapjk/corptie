import { CompletionSounds,notificationOptions } from './completionSounds'
import { sounds,type CompletionSound } from '../bridge/sounds'
import { app, BrowserWindow, dialog, globalShortcut, Menu, Notification, Tray } from 'electron'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { behavior, defaults, DesktopEvents, JobWatches, type OperationOutcome, type Behavior } from './desktopEvents'
import type { Session } from '../bridge/api'
import { scopeOf, scoped } from '../bridge/devices'

const assistantKey = 'Control+Alt+Space'
type Route = { tab:'console' | 'settings' | 'worktrees'; session?:string; assistant?:true; collaboration?:true }
export class WindowsShell {
  private tray?:Tray
  private file:string
  private policy = defaults
  private events = new DesktopEvents()
  private jobs = new JobWatches()
  private sounds:CompletionSounds
  private pending = new Map<string,{body:string;sound?:CompletionSound}>()
  private shown = new Map<string,Notification>()
  private timer?:ReturnType<typeof setTimeout>
  private exiting = false
  private registered = false
  private assistant = () => { if (!this.exiting) this.go({tab:'console',assistant:true}) }
  private shortcut(on:boolean) {
    if (this.registered === on) return
    if (!on) {
      globalShortcut.unregister(assistantKey)
      this.registered = false
      return
    }
    try { this.registered = globalShortcut.register(assistantKey,this.assistant) }
    catch { this.registered = false }
  }
  constructor(folder:string, icon:string, private go:(route:Route)=>void, private authorized:(scope:string,trees?:boolean)=>boolean) {
    this.file = join(folder,'desktop-behavior.json')
    this.sounds = new CompletionSounds(join(folder,'completion-sounds.json'))
    try { this.policy = behavior.parse(JSON.parse(readFileSync(this.file,'utf8'))) } catch { /* new installation */ }
    this.shortcut(this.policy.assistantShortcut)
    try {
      this.tray = new Tray(icon)
      this.tray.setToolTip('Corptie')
      this.tray.setContextMenu(Menu.buildFromTemplate([
        { label:'显示 Corptie', click:() => this.go({ tab:'console' }) },
        { label:'协作中心', click:() => this.go({tab:'console',collaboration:true}) },
        { label:'本机助手', click:this.assistant },
        { label:'设置', click:() => this.go({ tab:'settings' }) },
        { type:'separator' },
        { label:'完全退出', click:() => {
          if (dialog.showMessageBoxSync({ type:'question', title:'退出 Corptie', message:'退出应用并停止本机后端？',
            detail:'本机正在执行的工作将被中断，离线期间的计划按错过时间策略处理。远端主机不受影响。',
            buttons:['取消','完全退出'], defaultId:0, cancelId:0 }) === 1) app.quit()
        } }
      ]))
      this.tray.on('click', () => this.go({ tab:'console' }))
    } catch { this.tray?.destroy(); this.tray = undefined }
  }
  settings(next?:Behavior) {
    if (next) {
      const temp = this.file + '.' + process.pid
      writeFileSync(temp,JSON.stringify(next),{ mode:0o600 })
      renameSync(temp,this.file)
      this.policy = next
      this.shortcut(next.assistantShortcut)
      this.clear()
    }
    return { value:this.policy, tray:!!this.tray, supported:Notification.isSupported(), shortcutRegistered:this.registered }
  }
  mute(key:string, next?:boolean) {
    if (next) {
      this.pending.delete(key)
      this.shown.get(key)?.close()
      this.shown.delete(key)
    }
    return this.events.mute(key,next)
  }
  hideOnClose(win:BrowserWindow) {
    if (this.exiting || !this.tray || !this.policy.keepRunning) return false
    win.hide()
    return true
  }
  forget(scope:string) {
    this.events.remove(scope)
    this.jobs.clear(scope)
    for (const key of this.pending.keys()) if (scopeOf(key) === scope) this.pending.delete(key)
    for (const [key,n] of this.shown) if (scopeOf(key) === scope) { n.close(); this.shown.delete(key) }
  }
  job(scope:string,id:string,status:string,started:boolean,read:()=>Promise<string>) {
    if (this.exiting || !this.policy.notifications || !Notification.isSupported() || !this.authorized(scope,true)) return
    this.jobs.observe(scope,id,status,started,read,outcome=>this.worktree(scope,'集成',outcome,id))
  }
  worktree(scope:string,action:'同步'|'集成',outcome:OperationOutcome,id:string) {
    if (this.exiting || !this.policy.notifications || !this.policy[outcome] ||
        !Notification.isSupported() || !this.authorized(scope,true)) return
    const body = '工作树'+action+({completed:'已完成',failed:'未确认完成，请检查主机记录',waiting:'需要处理'})[outcome]
    const key = scoped(scope,'worktree/'+action+'/'+id)
    this.present(key,body,()=>this.go({tab:'worktrees'}),true)
  }
  async completion(key:string,sessionKey:string,change?:{sound:CompletionSound;preview:boolean}) {
    const enabled=this.policy.notifications && this.policy.sound && this.policy.completed &&
      !this.events.mute(key) && Notification.isSupported() && !this.exiting
    if(change?.preview) {
      if(!enabled || change.sound==='off')throw Error('CAPABILITY_UNSUPPORTED')
      this.present(key+'#preview','试听完成提示音 · '+sounds[change.sound],()=>{},false,change.sound)
    } else if(change) {
      await this.sounds.set(sessionKey,change.sound)
      const queued=this.pending.get(key)
      if(queued?.sound)queued.sound=change.sound
    }
    return {selected:this.sounds.read(sessionKey),enabled}
  }
  observe(scope:string, rows:Session[], keyFor:(id:string)=>string|undefined) {
    if (!this.policy.notifications || this.exiting || !Notification.isSupported()) return
    for (const result of this.events.observe(scope,rows,this.policy,id=>{
      const key=keyFor(id)
      return key ? this.sounds.read(key) : 'off'
    })) {
      if (!BrowserWindow.getFocusedWindow()) this.pending.set(result.key,result)
    }
    if (!this.timer && this.pending.size) this.timer = setTimeout(() => {
      this.timer = undefined
      const entries = [...this.pending].filter(([key]) => this.authorized(scopeOf(key)))
      this.pending.clear()
      if (this.exiting || !entries.length || BrowserWindow.getFocusedWindow()) return
      const [key,{body}] = entries[0]
      const tone=entries.find(([,row])=>row.sound!=='off')?.[1].sound
      const silent=entries.every(([,row])=>row.sound==='off')
      const single = entries.length === 1
      this.present(key,single ? body : entries.length + ' 个会话有新状态',
        ()=>this.go({tab:'console', session:single ? key : undefined}),false,silent?'off':tone)
    },600)
  }
  private present(key:string,body:string,open:()=>void,trees=false,tone?:CompletionSound) {
    const notification = new Notification(notificationOptions(body,this.policy.sound,tone))
    this.shown.get(key)?.close()
    this.shown.set(key,notification)
    while (this.shown.size > 12) {
      const oldest = this.shown.keys().next().value!
      this.shown.get(oldest)?.close()
      this.shown.delete(oldest)
    }
    const release = () => { if (this.shown.get(key) === notification) this.shown.delete(key) }
    notification.once('close',release)
    notification.once('failed',release)
    notification.once('click',() => {
      if (!this.exiting && this.shown.get(key)===notification && this.authorized(scopeOf(key),trees)) open()
      release()
    })
    try { notification.show() } catch { release() }
  }
  private clear() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.events.reset()
    this.jobs.clear()
    this.pending.clear()
    for (const n of this.shown.values()) n.close()
    this.shown.clear()
  }
  close() {
    this.exiting = true
    this.shortcut(false)
    this.clear()
    this.tray?.destroy()
    this.tray = undefined
  }
}

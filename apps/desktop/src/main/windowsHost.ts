import { uiText } from '../bridge/locale'
import { setupOutcome,type EngineSetup,type SetupOutcome } from '../bridge/engineSetup'
import { RootMigration } from './dataRoot'
import type { RootAction } from '../bridge/dataRoot'
import { dialog, shell, type BrowserWindow } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { id } from '../client/session'
import type { ShareScope, Desktop } from '../bridge/api'
import { Connection } from './connection'
import { WindowsCloud } from './windowsCloud'
import { createOrReadProject } from './projectActions'

const ready = z.object({ type: z.literal('ready'), port: z.int().positive(), serverId: z.uuid(),
  token: z.string().regex(/^[\w-]{43}$/), build: z.uuid() })
const account = z.object({ enabled: z.boolean(), pending: z.boolean(), url: z.string().optional(),
  revision:z.hash('sha256'),canImport:z.boolean(),canRename:z.boolean(),
  accounts: z.array(z.object({ id, name: z.string(), ready: z.boolean(), current: z.boolean(), canLogin: z.boolean(),
    alias:z.string(),canDelete:z.boolean(),listingOnly:z.boolean(),sessions:z.int().nonnegative(),loginRequired:z.boolean() })) })
const sharing = z.object({ enabled: z.boolean(), roots: z.array(z.string()), unavailable: z.boolean().optional() })
const run = promisify(execFile)

export class WindowsHost {
  constructor(private changed: () => void = () => {}) {}
  cloud?: WindowsCloud
  private base = join(process.env.ProgramData || 'C:\\ProgramData', 'CorptieSSHHost')
  private child?: ChildProcess
  private transport?: Connection
  private verifiedBuild?:string
  private readyBuild?:string
  get backendBuild() { return this.transport && !this.stopped ? this.readyBuild : undefined }
  get buildId() { return this.verifiedBuild }
  private stopped = false
  private pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  get connection() {
    if (!this.transport) throw Error('HOST_UNAVAILABLE')
    return this.transport
  }
  private migration=new RootMigration()
  get migrationActive(){return this.migration.moving}
  dataRoot(win:BrowserWindow,input:RootAction,current:()=>boolean,restart:()=>void) {
    return this.migration.perform(input,{
      current, restart,
      call:args=>this.send({scope:'dataRoot',...args}),
      prepare:container=>this.prepare('PrepareDataRoot',container),
      pick:async()=>{
        const result=await dialog.showOpenDialog(win,{title:uiText('选择本机数据的上级目录', "Choose parent folder for local data"),properties:['openDirectory']})
        if(!result.canceled && result.filePaths.length===1)return result.filePaths[0]
      },
      confirm:async(message,detail,accept)=>(await dialog.showMessageBox(win,{
        type:'question',title:'Corptie',message,detail,buttons:[uiText('取消', "Cancel"),accept],defaultId:0,cancelId:0
      })).response===1
    })
  }
  private async prepare(action: 'PrepareDesktop' | 'PrepareRemote' | 'PrepareDataRoot', path?: string) {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    await run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(this.base, 'scripts/windows-host.ps1'), '-Action', action, ...(path ? ['-Roots', path] : [])],
      { windowsHide: true, timeout: 90000 }).catch(() => { throw Error(action==='PrepareDataRoot' ? 'DATA_ROOT_ACCESS_DENIED' : path ? 'SSH_SETUP_FAILED' : 'DESKTOP_PERMISSION') })
  }
  async start(onExit: () => void) {
    const [desktop,backend] = await Promise.all([process.resourcesPath,this.base].map(dir =>
      readFile(join(dir,'desktop-build'),'utf8').catch(() => { throw Error('INSTALL_INCOMPLETE') })))
    const build = z.uuid().safeParse(desktop).data
    if (!build || build !== backend) throw Error('BUILD_MISMATCH')
    await this.prepare('PrepareDesktop')
    if (this.stopped) throw Error('HOST_UNAVAILABLE')
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (!/^(?:CORPTIE_|NODE_|ELECTRON_|CODEX_|GIT_|PYTHON|PATH$)/i.test(key)) env[key] = value
    }
    env.Path = [join(this.base, 'tools/git/cmd'), this.base, process.env.PATH].join(';')
    env.CORPTIE_PROCESS_PYTHON = join(this.base, 'tools/python/python.exe')
    env.CORPTIE_ENV = 'production'
    const child = spawn(join(this.base, 'node.exe'), [join(this.base, 'src/windows-desktop.mjs')], {
      cwd: this.base, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true
    })
    this.child = child
    return new Promise<Connection>((resolve, reject) => {
      const timer = setTimeout(() => { reject(Error('START_TIMEOUT')); this.close() }, 90000)
      const exited = () => {
        clearTimeout(timer)
        const error = Error('HOST_UNAVAILABLE')
        reject(error)
        for (const request of this.pending.values()) request.reject(error)
        this.pending.clear()
        this.cloud?.close()
        this.transport?.close()
        const notify = !!this.transport && !this.stopped
        this.transport = undefined
        if (notify) onExit()
      }
      child.once('error', exited)
      child.once('exit', exited)
      child.on('message', message => {
        if (this.stopped) return
        if (!this.transport) {
          clearTimeout(timer)
          const result = ready.safeParse(message)
          if (!result.success || result.data.build !== build) {
            reject(Error('BUILD_MISMATCH'))
            this.close()
            return
          }
          const { port, serverId, token } = result.data
          this.verifiedBuild = build
          this.readyBuild = result.data.build
          this.transport = Connection.local(port, serverId, token)
          this.cloud = new WindowsCloud({port, token}, input => this.send(input), this.changed)
          resolve(this.transport)
          return
        }
        const reply = z.object({ id: z.uuid(), error: z.string().optional(), value: z.unknown().optional() }).safeParse(message)
        if (!reply.success) return
        const { id, error, value } = reply.data
        const request = this.pending.get(id)
        if (!request) return
        this.pending.delete(id)
        if (error) request.reject(Error(error))
        else request.resolve(value)
      })
    })
  }
  close() {
    this.cloud?.close()
    this.stopped = true
    this.transport?.close()
    if (this.child?.connected) this.child.disconnect()
  }
  private send(input: object) {
    return new Promise<unknown>((resolve, reject) => {
      const child = this.child
      if (!child?.connected || this.stopped) return reject(Error('HOST_UNAVAILABLE'))
      const id = randomUUID()
      this.pending.set(id, { resolve, reject })
      child.send({ id, input }, error => {
        if (error) { this.pending.delete(id); reject(Error('HOST_UNAVAILABLE')) }
      })
    })
  }
  private configuring=false
  async engineSetup(win:BrowserWindow,input:EngineSetup,current:()=>boolean):Promise<SetupOutcome> {
    if(this.configuring)throw Error('CONFIGURATION_BUSY')
    this.configuring=true
    const check=()=>{if(!current())throw Error('TARGET_CHANGED')}
    const request=(fields:object)=>{
      check()
      return this.send({scope:'provider',...fields})
    }
    const confirm=async(message:string,detail:string,label:string)=>{
      check()
      const answer=await dialog.showMessageBox(win,{type:'question',title:uiText('执行引擎设置', "Engine settings"),message,detail,
        buttons:[uiText('取消', "Cancel"),label],defaultId:0,cancelId:0})
      check()
      return answer.response===1
    }
    try {
      let subject='', revision='',action:string
      if ('providerId' in input) {
        action='engineSetup'
        if(input.op==='openRuntime') {
          const {directory}=z.object({directory:z.string().regex(/^[a-z]:[\\/]/i)}).parse(await request({action,...input}))
          const info=await lstat(directory).catch(()=>undefined)
          check()
          if(!info?.isDirectory() || info.isSymbolicLink() || await shell.openPath(directory))throw Error('RUNTIME_UNAVAILABLE')
          return 'opened'
        }
        const review=z.object({revision:z.hash('sha256'),executable:z.boolean(),name:z.string()})
          .parse(await request({action,op:'review',providerId:input.providerId}))
        revision=review.revision
        subject=review.name
        if(input.op==='checkEngine') {
          if(!review.executable)throw Error('ENGINE_PROGRAM_MISSING')
          if(!await confirm(uiText('检测 ', "Check ")+subject+uiText(' 的连接？', " connection?"),
            uiText('将使用本机已选择的程序和账号，向服务商发送测试请求，可能消耗额度。检测通过后会保存程序配置。', "Send a test request using the selected local program and account. This may consume quota. On success the program settings will be saved."),uiText('开始检测', "Start test")))return 'canceled'
        }
      } else {
        action='editAccount'
        const status=account.parse(await request({action:'accountReview'}))
        const row=status.accounts.find(a=>a.id===input.id)
        if(status.pending || status.revision!==input.revision || (input.id!==null && !row))throw Error('ACCOUNT_CHANGED')
        revision=status.revision
        subject=row ? [row.alias,row.name].filter(Boolean).join(' · ') : uiText('新 Codex 账号', "New Codex account")
        if(input.op==='removeAccount') {
          if(!row?.canDelete || row.current || row.listingOnly!==input.listingOnly)throw Error('CODEX_ACCOUNT_IN_USE')
          const detail=row.listingOnly ? uiText('只移除此列表项，保留原环境、凭据和已有会话绑定。', "Remove only the list entry. Keep the original environment, credentials and session bindings.") :
            uiText('将删除此账号由 Corptie 管理的登录凭据及备份，无法撤销。项目和会话记录保留。', "Permanently delete credentials and backups managed by Corptie for this account. Projects and session records remain.")
          if(!await confirm(uiText('移除「', "Remove 「")+subject+'」？',detail,uiText('确认移除', "Confirm removal")))return 'canceled'
        }
      }
      let path:string|undefined
      if (input.op==='importAccount' || input.op==='setSource') {
        check()
        const model=input.op==='setSource' && input.kind==='settings'
        const name=input.op==='importAccount'?'auth.json':model?'settings.json':'.credentials.json'
        const result=await dialog.showOpenDialog(win,{title:uiText('选择 ', "Select ")+name,properties:['openFile'],
          filters:[{name:'JSON',extensions:['json']}]})
        if(result.canceled)return 'canceled'
        path=result.filePaths[0]
        if(!path || !/^[a-z]:[\\/]/i.test(path) || !/\.json$/i.test(path))throw Error('ACCOUNT_FILE_INVALID')
        const info=await lstat(path).catch(()=>undefined)
        if(!info || !info.isFile() || info.isSymbolicLink())throw Error('ACCOUNT_FILE_INVALID')
        const detail=input.op==='importAccount' ?
          (input.id ? uiText('仅在身份一致时更新此账号的登录凭据。', "Update credentials only if the account identity matches.") : uiText('导入到本机独立账号目录。相同账号将复用已有条目。', "Import into a separate local account folder. Existing accounts will be reused.")) :
          (model ? uiText('仅选择可信配置。该配置可能指定获取密钥的本机命令，执行引擎会同步此来源。', "Use trusted configurations only. The file can specify a local command for credentials. The engine syncs this source.") :
            uiText('执行引擎后续会同步此文件的凭据。请保留原文件。', "The engine will sync credentials from this file. Keep the original file."))
        if(!await confirm(uiText('为「', "For 「")+subject+uiText('」设置本机来源？', "」 set local source?"),path+'\n\n'+detail,uiText('确认使用', "Confirm")))return 'canceled'
      }
      const receipt=await request({...input,action,revision,path,confirmed:true})
      check()
      return z.object({outcome:setupOutcome}).parse(receipt).outcome
    } finally {this.configuring=false}
  }
  async codex(...[action, accountId]: Parameters<Desktop['codex']>) {
    const { url, ...state } = account.parse(await this.send({ scope: 'provider', action, accountId }))
    if (action === 'login' && url) {
      const target = new URL(url)
      if (target.protocol !== 'https:' || target.username || target.password ||
        !(target.hostname === 'chatgpt.com' || target.hostname === 'auth.openai.com' || target.hostname.endsWith('.openai.com')))
        throw Error('INVALID_LOGIN_URL')
      await shell.openExternal(target.href)
    }
    return state
  }
  async invitation(scope: 'directory') {
    return z.object({ code: z.string(), expires: z.number() }).parse(await this.send({ scope, action: 'invite' }))
  }
  async sharing(win: BrowserWindow, scope: ShareScope, action: 'enable' | 'disable' | 'status') {
    if (scope === 'workspace') {
      if (action === 'disable') throw Error('INVALID_INPUT')
      if (action === 'enable') await this.prepare('PrepareRemote', homedir())
      return sharing.parse(await this.send({scope, action:'status'}))
    }
    let path: string | undefined
    if (action === 'enable') {
      const choice = await dialog.showOpenDialog(win, { title: uiText('选择允许访问的本机目录', "Choose accessible local folder"), properties: ['openDirectory'] })
      if (choice.canceled || !choice.filePaths.length) return null
      path = choice.filePaths[0]
      const confirm = await dialog.showMessageBox(win, {
        type: 'question', buttons: [uiText('取消', "Cancel"), uiText('允许', "Allow")], defaultId: 0, cancelId: 0,
        message: uiText('允许已授权设备在应用退出后浏览目录？', "Allow authorized devices to browse folders while the app is closed?"),
        detail: path + uiText('\n目录限制仅适用于目录浏览与项目绑定。首次注册可能需要管理员确认并重启 SSH 服务。', "\nFolder limits apply to browsing and project binding. First registration may require administrator approval and restart SSH.")
      })
      if (!confirm.response) return null
      await this.prepare('PrepareRemote', path)
    }
    return sharing.parse(await this.send({ scope, action, path }))
  }
  async project(win: BrowserWindow, name: string, requestId: string, current:()=>boolean) {
    const choice = await dialog.showOpenDialog(win, { title: uiText('选择项目文件夹', "Choose project folder"), properties: ['openDirectory', 'createDirectory'] })
    if (choice.canceled || !choice.filePaths.length) return null
    return createOrReadProject(this.connection,{name,requestId},current,choice.filePaths[0])
  }
}

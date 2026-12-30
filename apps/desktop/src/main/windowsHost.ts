import { dialog, shell, type BrowserWindow } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { id } from '../client/session'
import type { ShareScope, Desktop } from '../bridge/api'
import { Connection } from './connection'
import { WindowsCloud } from './windowsCloud'

const ready = z.object({ type: z.literal('ready'), port: z.int().positive(), serverId: z.uuid(),
  token: z.string().regex(/^[\w-]{43}$/), build: z.uuid() })
const account = z.object({ enabled: z.boolean(), pending: z.boolean(), url: z.string().optional(),
  accounts: z.array(z.object({ id, name: z.string(), ready: z.boolean(), current: z.boolean(), canLogin: z.boolean() })) })
const sharing = z.object({ enabled: z.boolean(), roots: z.array(z.string()), unavailable: z.boolean().optional() })
const run = promisify(execFile)

export class WindowsHost {
  constructor(private changed: () => void = () => {}) {}
  cloud?: WindowsCloud
  private base = join(process.env.ProgramData || 'C:\\ProgramData', 'CorptieSSHHost')
  private child?: ChildProcess
  private transport?: Connection
  private stopped = false
  private pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  get connection() {
    if (!this.transport) throw Error('HOST_UNAVAILABLE')
    return this.transport
  }
  private async prepare(action: 'PrepareDesktop' | 'PrepareRemote', path?: string) {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    await run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(this.base, 'scripts/windows-host.ps1'), '-Action', action, ...(path ? ['-Roots', path] : [])],
      { windowsHide: true, timeout: 90000 }).catch(() => { throw Error(path ? 'SSH_SETUP_FAILED' : 'DESKTOP_PERMISSION') })
  }
  async start(onExit: () => void) {
    const build = z.uuid().parse(await readFile(join(process.resourcesPath, 'desktop-build'), 'utf8'))
    if (build !== await readFile(join(this.base, 'desktop-build'), 'utf8')) throw Error('BUILD_MISMATCH')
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
      const choice = await dialog.showOpenDialog(win, { title: '选择允许访问的本机目录', properties: ['openDirectory'] })
      if (choice.canceled || !choice.filePaths.length) return null
      path = choice.filePaths[0]
      const confirm = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['取消', '允许'], defaultId: 0, cancelId: 0,
        message: '允许已授权设备在应用退出后浏览目录？',
        detail: path + '\n目录限制仅适用于目录浏览与项目绑定。首次注册可能需要管理员确认并重启 SSH 服务。'
      })
      if (!confirm.response) return null
      await this.prepare('PrepareRemote', path)
    }
    return sharing.parse(await this.send({ scope, action, path }))
  }
  async project(win: BrowserWindow, name: string) {
    const choice = await dialog.showOpenDialog(win, { title: '选择项目文件夹', properties: ['openDirectory', 'createDirectory'] })
    if (choice.canceled || !choice.filePaths.length) return null
    const data = await this.connection.call('projects/create', { requestId: randomUUID(), name,
      directoryPath: choice.filePaths[0] })
    const receipt = z.object({ status: z.string(), errorCode: z.string().nullish(),
      entityResult: z.object({ projectId: id, name: z.string() }).nullish() }).parse(data)
    if (receipt.status !== 'completed' || !receipt.entityResult) throw Error(receipt.errorCode || 'PROJECT_INCOMPLETE')
    return { id: receipt.entityResult.projectId, name: receipt.entityResult.name }
  }
}

import { uiText } from '../bridge/locale'
import {testing,userData,preferences,startupLanguage,languagePreference} from './profile'
import { sshRequest } from './desktopSsh'
import { engineSetup } from '../bridge/engineSetup'
import { rootAction } from '../bridge/dataRoot'
import { sound } from './completionSounds'
import { validExportName } from '../client/messagePath'
import { collaborationOperation, readCollaboration } from './collaboration'
import { messageOperation } from './messageActions'
import { cpus, release, totalmem } from 'node:os'
import { installedDesktop, baselineIdentity } from './windowsBaseline'
import {contextOperation} from './contextActions'
import {directoryOperation,projectOperation} from './projectActions'
import { WindowsShell } from './windowsShell'
import { behavior } from './desktopEvents'
import { repositoryOperation } from './repository'
import { sessionOperation } from './sessionOperations'
import { app, dialog, shell, BrowserWindow, clipboard, ipcMain, nativeTheme, protocol, session, screen } from 'electron'
import { readFile } from 'node:fs/promises'
import { saveResource, canOpenDocument, saveAtomically } from './saveResource'
import { documentSuffixes } from '../bridge/management'
import { WindowsUpdate, updateRequest } from './windowsUpdate'
import { join } from 'node:path'
import { z } from 'zod'
import { id } from '../client/session'
import { recordRequest } from '../bridge/interaction'
import { previewURL } from '../bridge/management'
import { protectedRecord } from './interactionDrafts'
import type { Boot, Desktop, Event } from '../bridge/api'
import { Connection, decodeInvite } from './connection'
import { chooseInvitation } from './invitation'
import { WindowsHost } from './windowsHost'
import { Preview } from './preview'
import { abilityChange, preferenceAction } from './preferences'
import { Remote } from './remote'
import { ballRegion, ballSize, compactBounds, dockBounds, expandBounds, fitBounds, WindowBounds } from './bounds'
import { Hub } from './hub'
import { DeviceDirectory } from './directory'
import { rawID, scoped, scopeOf } from '../bridge/devices'
import { accountAction, cloudDraftImpact, cloudUpdateIssue } from './account'
import { cloudAccount } from './cloud'
import { profileImage } from './profileImage'
import type { Source } from './host'

const home = 'corptie-ui://desktop/'
const uiPartition = process.platform === 'win32' && !testing ? 'persist:corptie-ui' : 'corptie-preview'
const local: WindowsHost | undefined = process.platform === 'win32' && app.isPackaged ? new WindowsHost(() => {
  broadcast({kind:'cloudSharingChanged'})
  if (directory && local?.cloud) {
    directory.setCloud(local.cloud.hosts)
    updateFloating()
    broadcast({kind:'directoryChanged'})
  }
}) : undefined
const baseline = app.commandLine.hasSwitch('corptie-baseline')
const placement = new WindowBounds(join(userData, 'window-positions.json'))
protocol.registerSchemesAsPrivileged([{ scheme: 'corptie-ui', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const html = '<!doctype html><html lang="'+startupLanguage+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Corptie</title><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:; font-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; frame-src corptie-ui://preview; form-action 'none'"
// Only the opaque sandbox may run inline scripts. A srcdoc directly on the
// desktop would inherit the desktop's script policy.
const previewPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors corptie-ui://desktop"
const previewFrame = `<!doctype html><meta charset="utf-8"><script>
  addEventListener('message', event => {
    if (event.source !== parent || event.origin !== 'corptie-ui://desktop' || typeof event.data !== 'string') return
    document.open()
    document.write(event.data)
    document.close()
  }, { once: true })
</script>`
let windowsShell:WindowsShell | undefined
const windowIcon = join(__dirname, 'ui', 'icon.png')
const windows = new Map<number, { win: BrowserWindow; key: string | null; drafts:Set<string>; paused?: boolean; label?: Boot['label'] }>()
const compactWindows = new Map<BrowserWindow,{bounds:Electron.Rectangle; pinned:boolean; maximized:boolean}>()
function expandWindow(win:BrowserWindow) {
  const state = compactWindows.get(win)
  if (!state) return
  const ball = win.getNormalBounds()
  win.setShape([])
  win.setResizable(true)
  win.setMaximizable(true)
  win.setMinimumSize(380,520)
  win.setBounds(expandBounds(ball,state.bounds,screen.getDisplayMatching(ball).workArea))
  win.setAlwaysOnTop(state.pinned)
  if (state.maximized) win.maximize()
  compactWindows.delete(win)
  post(win.webContents.id,{kind:'compact',active:false,pinned:state.pinned})
}
function compactWindow(win:BrowserWindow) {
  if (compactWindows.has(win)) return
  const bounds = win.getNormalBounds()
  const area = screen.getDisplayMatching(win.getBounds()).workArea
  const maximized = win.isMaximized()
  const pinned = win.isAlwaysOnTop()
  compactWindows.set(win,{bounds,pinned,maximized})
  try {
    if (maximized) win.unmaximize()
    win.setMinimumSize(ballSize,ballSize)
    win.setMaximizable(false)
    win.setBounds(compactBounds(bounds,area))
    win.setResizable(false)
    win.setShape(ballRegion())
    win.setAlwaysOnTop(true)
    post(win.webContents.id,{kind:'compact',active:true,pinned})
  } catch(error) {
    expandWindow(win)
    throw error
  }
}
const microphones = new Map<number, { id: string; expires: number }>()
let pending: { connection: Connection; confirm: () => Promise<void> } | undefined
function post(to: number, message: Event) {
  const w = windows.get(to)?.win
  if (w && !w.isDestroyed()) w.webContents.send('desktop:event', message)
}
function broadcast(event: Event) { for (const to of windows.keys()) post(to, event) }
function updateFloating() {
  for (const [reader, window] of windows) {
    if (!window.key) continue
    let online = true
    try { directory.resolve(scopeOf(window.key), true) } catch { online = false }
    if (online === !window.paused) continue
    window.paused = !online
    post(reader, { kind: 'availability', online })
  }
}
function makeDirectory(source: Source) {
  return new DeviceDirectory(source, preferences, target => {
    const scope = target.host.scope
    return new Hub(target, (to, value) => post(to, { kind: 'feed',
      value: { ...value, sessionId: scoped(scope, value.sessionId) }, scope }))
  }, scope => {
    windowsShell?.forget(scope)
    broadcast({ kind:'authorizationRemoved', scope })
    for (const { key, win, drafts } of windows.values()) {
      for (const id of drafts) if (scopeOf(id) === scope) drafts.delete(id)
      if (key && scopeOf(key) === scope) win.destroy()
    }
  }, (scope, denied, changes) => {
    for (const [reader, window] of windows) {
      if (!window.key) post(reader, denied ? { kind: 'directoryChanged' } : { kind: 'inventoryChanged', scope, changes })
    }
  })
}
let directory: DeviceDirectory
let account: ReturnType<typeof cloudAccount> | undefined
function switchHost(source: Source) {
  microphones.clear()
  placement.clearSessions()
  directory.close()
  directory = makeDirectory(source)
  broadcast({ kind: 'host', host: source.host })
}

function windowOverlay() {
  const dark = nativeTheme.shouldUseDarkColors
  return { height: 32, color: dark ? '#1c1c1e' : '#ffffff', symbolColor: dark ? '#f0f0f2' : '#202022' }
}
function floatingChanged(id: string, open: boolean) {
  for (const [reader, state] of windows) if (!state.key) post(reader, { kind: 'floatingChanged', id, open })
}
// Session IDs cannot contain a slash. This reserved key is never a thread.
function isAssistant(key: string | null) { return !!key && rawID(key)==='assistant/local' }
function openAssistant() {
  const host = directory.primary.source.host
  if (!host.local && !(testing && host.demo)) throw Error('CAPABILITY_UNSUPPORTED')
  openWindow(scoped(host.scope,'assistant/local'))
}
function openWindow(key: string | null, label?: Boot['label']) {
  const existing = [...windows.values()].find(w => w.key === key)?.win
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    expandWindow(existing)
    if (!testing) { existing.show(); existing.focus() }
    return
  }
  const previous = placement.get(key)
  const area = (previous ? screen.getDisplayMatching(previous) : screen.getPrimaryDisplay()).workArea
  const size = { width: key ? 545 : 1360, height: key ? 730 : 864 }
  const initial = previous ?? { ...size, x: area.x + Math.round((area.width - size.width) / 2),
    y: area.y + Math.round((area.height - size.height) / 2) }
  const win = new BrowserWindow({
    ...fitBounds(initial, area, !!key), minWidth: key ? 380 : 820, minHeight: 520,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f20' : '#fafafa',
    show: false, frame: !key && process.platform === 'win32',
    ...(!key && process.platform === 'win32' && { titleBarStyle: 'hidden' as const, titleBarOverlay: windowOverlay() }),
    autoHideMenuBar: true, title: 'Corptie', icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, webviewTag: false, devTools: !app.isPackaged,
      partition: uiPartition, spellcheck: false, backgroundThrottling: !testing
    }
  })
  const contents = win.webContents
  const reader = contents.id
  const drafts = new Set<string>()
  windows.set(reader, { win, key, label, drafts })
  if (key && !isAssistant(key)) floatingChanged(key, true)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', e => e.preventDefault())
  contents.on('will-frame-navigate', e => {
    if (!e.isMainFrame && e.url !== previewURL) e.preventDefault()
  })
  contents.on('will-attach-webview', e => e.preventDefault())
  contents.on('render-process-gone', () => { drafts.clear(); directory.release(reader) })
  // Loading an embedded document must leave the window's session subscriptions intact.
  contents.on('did-start-navigation', e => {
    if (e.isMainFrame && !e.isSameDocument) { drafts.clear(); directory.release(reader) }
  })
  win.on('close', event => {
    placement.remember(key, compactWindows.get(win)?.bounds ?? win.getNormalBounds())
    if (!key && local?.migrationActive) {event.preventDefault();return}
    if (!key && windowsShell?.hideOnClose(win)) event.preventDefault()
  })
  win.once('closed', () => {
    compactWindows.delete(win)
    windows.delete(reader); microphones.delete(reader); directory.release(reader)
    if (key && !isAssistant(key)) floatingChanged(key, false)
  })
  win.once('ready-to-show', () => { if (!testing) win.show() })
  void win.loadURL(home)
}

const cursor = z.string().min(1).max(8192).nullable()
const key = z.string().min(1).max(512)
const request = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/)
const image = z.strictObject({ fileName: key.max(256), dataBase64: z.base64().min(4).max(28000000) })
const mention = z.strictObject({ targetType: z.enum(['project','session','skill','mcp']), targetId: key.max(200), displayName: key.max(200) })
const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('send'), requestId: request, text: z.string().max(16000), images: z.array(image).max(8),
    mentions: z.array(mention).max(8).optional(), schedule: z.strictObject({ runAt: z.iso.datetime() }).optional(),
    voice: z.strictObject({ model: key.max(256), dataBase64: z.base64().min(16060).max(1920060) }).optional() })
    .refine(c => (!!c.text.trim() || !!c.voice || c.images.length > 0) && c.images.length + Number(!!c.voice) <= 8 &&
      (!c.schedule || (!c.voice && !c.mentions?.length && !c.images.length)) &&
      c.images.reduce((n, i) => n + Buffer.byteLength(i.dataBase64, 'base64'), 0) <= 20 * 1024 * 1024),
  z.strictObject({ op: z.literal('answer'), itemId: id, action: z.enum(['submit','cancel']),
    answers: z.record(key.max(200), z.array(z.string().min(1).max(4000)).max(12)) })
    .refine(c => Object.keys(c.answers).length <= 10 && Buffer.byteLength(JSON.stringify(c)) <= 64 * 1024),
  z.strictObject({ op: z.literal('cancelQueued'), itemId: id }),
  z.strictObject({ op: z.literal('collaboration'), itemId: id, decision: z.enum(['confirm','reject']) }),
  z.strictObject({ op: z.literal('stop'), requestId: request, turnId: id }),
  z.strictObject({ op: z.literal('approval'), itemId: id, optionId: id })
])
const create = z.strictObject({ parentLogicalSessionId:id.optional(), discussion: z.literal(true).optional(), projectId: id.nullable(), title: key.trim().min(1), providerId: id, agentId: id,
  model: key.max(200).optional(), sandbox: z.enum(['read-only','workspace-write','danger-full-access']).optional(),
  requestId: request })
type Context = { hub: Hub; reader: number; label?: Boot['label']; win: BrowserWindow; key: string | null }
type Operation = Exclude<keyof Desktop, 'onEvent'>
const threads = new Set<Operation>(['acknowledge','subscribe','unsubscribe','draftState','history','quick','composer','command','recordInteraction',
  'messageAction','contextAction','sessionAction','changeSession','changeAbility','inspect','folder','sessionFile','files','usage','abilities','prepareVoice','media','receipt','float','floatingState','mute','completionSound'])
const targeted = new Set<Operation>(['collaboration','localProject','projectDirectory','projectAction','projects','sessions','search','catalog','discussionCatalog','create','engines','tokenUsage'])
const management = new Set<Operation>(['ssh','preferences','health','control','schedule','automation','automationAction','inventory','syncTree','repository',
  'resources','resource','readVersion','resourceImage','exportVersion','editResource','addResource'])
function register<K extends Operation>(op: K, schema: z.ZodType<Parameters<Desktop[K]>>,
  run: (ctx: Context, ...args: Parameters<Desktop[K]>) => ReturnType<Desktop[K]> | Awaited<ReturnType<Desktop[K]>>) {
  ipcMain.handle('desktop:' + op, async (event, ...raw) => {
    const reader = event.sender.id
    const target = windows.get(reader)
    const frame = event.senderFrame
    if (!target || !frame || frame !== event.sender.mainFrame || frame.url !== home) throw new Error('DENIED')
    if (isAssistant(target.key)) {
      if (!['boot','windowAction','copy'].includes(op) &&
          !(op==='preferences' && raw[0]===scopeOf(target.key!) && raw[1]?.op==='localAssistant')) throw Error('DENIED')
      if (op==='windowAction' && !['minimize','maximize','close'].includes(raw[0])) throw Error('DENIED')
    } else if (target.key && !['boot', 'copy', 'subscribe', 'unsubscribe', 'draftState', 'command', 'recordInteraction', 'media', 'sessionFile', 'usage', 'abilities', 'prepareVoice', 'composer', 'quick', 'history', 'receipt', 'windowAction'].includes(op))
      throw new Error('DENIED')
    if (target.key && threads.has(op) && raw[0] !== target.key) throw new Error('DENIED')
    const original = directory
    let hub = original.primary
    const first = raw[0]
    // Draft presence is window-local even if its scope is offline or filtered out.
    const routedThread = threads.has(op) && op !== 'draftState'
    if (routedThread) {
      if (typeof first !== 'string') throw new Error('INVALID_INPUT')
      if (first.includes('/')) {
        if (!z.uuid().safeParse(scopeOf(first)).success) throw new Error('INVALID_INPUT')
        hub = original.resolve(scopeOf(first), !!target.key)
        raw[0] = rawID(first)
      } else if (!hub.source.host.demo) throw new Error('TARGET_CHANGED')
    }
    const args = schema.safeParse(raw)
    if (!args.success) throw new Error('INVALID_INPUT')
    const bound = targeted.has(op) || management.has(op) || routedThread
    if (targeted.has(op) || management.has(op)) {
      const requested = targeted.has(op) ? raw.at(-1) : first
      hub = original.resolve(requested ?? original.primary.source.host.scope)
    }
    const host = hub.source.host
    if (management.has(op)) {
      const library = ['resources','resource','readVersion','resourceImage','exportVersion','editResource','addResource'].includes(op)
      if (library && !host.resources) throw new Error('CAPABILITY_UNSUPPORTED')
      if (!library && op !== 'preferences' && op !== 'health' && host.controls === false && !(op === 'control' && raw[1] === 'agents'))
        throw new Error('CAPABILITY_UNSUPPORTED')
    }
    const settingsRead = op === 'preferences' && (['creation','budget','foundation','engineOptions'].includes(raw[1].op) || (raw[1].op === 'quota' && !raw[1].refresh))
    if (bound && host.readOnly && !settingsRead && !['health','engines','projects','sessions','search','control','inventory','automation','resource','resources','resourceImage','readVersion'].includes(op))
      throw new Error('CAPABILITY_UNSUPPORTED')
    try {
      const result = await run({ reader, hub, ...target }, ...args.data)
      if (directory !== original && op !== 'connect' && op !== 'disconnect' && op !== 'account' && op !== 'accountPicture')
        throw new Error('TARGET_CHANGED')
      if (bound && directory.resolve(host.scope, !!target.key) !== hub) throw new Error('TARGET_CHANGED')
      return result
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (directory === original && bound && host.online) {
        const denied = ['AUTH_REQUIRED','HOST_ACCESS_DENIED','DEVICE_REVOKED'].includes(code)
        const offline = ['HOST_UNREACHABLE','HOST_UNAVAILABLE'].includes(code) ||
          ['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','ENOTFOUND'].includes((e as NodeJS.ErrnoException)?.code ?? '')
        if (denied || offline) {
          original.unavailable(host.scope, denied ? 'authorization' : 'discovery', hub)
          updateFloating()
          broadcast({ kind: 'directoryChanged' })
        }
      }
      // Never forward an upstream error payload, request headers, or validation inputs.
      throw new Error(/^[A-Z_]{3,64}$/.test(code) ? code : 'CONNECTION_FAILED')
    }
  })
}
function desktop() {
  if (!local || !directory.primary.source.host.local) throw Error('DENIED')
  return local
}
register('engineSetup',z.tuple([engineSetup]),({win,hub},input)=>{
  const owner=desktop()
  const current=()=>!win.isDestroyed() && directory.primary===hub && !!hub.source.host.local &&
    hub.source.host.online && !hub.source.host.readOnly
  if(!win.isFocused() || !current())throw Error('TARGET_CHANGED')
  return owner.engineSetup(win,input,current)
})
const shareScope = z.enum(['workspace','directory'])
register('codex', z.tuple([z.enum(['account','login','select','cancelLogin']), id.optional()]),
  (_, action, key) => {
    if (action === 'select' ? !key : (action !== 'login' && key)) throw Error('INVALID_INPUT')
    return desktop().codex(action, key)
  })
register('sharing', z.tuple([z.union([shareScope, z.literal('cloud')]), z.enum(['status','enable','disable'])]),
  ({ win }, scope, action) => {
    const target = desktop()
    if (scope !== 'cloud') return target.sharing(win, scope, action)
    if (action !== 'status' || !target.cloud) throw Error('INVALID_INPUT')
    return target.cloud.status()
  })
register('invitation', z.tuple([z.literal('directory')]), (_, scope) => desktop().invitation(scope))
register('localProject', z.tuple([key.trim().min(1).max(100),z.uuid(),z.uuid()]), async ({ win, hub }, name,requestId,scope) => {
  if (hub !== directory.primary || !hub.source.host.local) throw Error('TARGET_CHANGED')
  const project = await desktop().project(win,name,requestId,()=>!win.isDestroyed() && directory.resolve(scope) === hub)
  if (project?.kind === 'created') broadcast({ kind: 'inventoryChanged', scope })
  return project
})
register('projectDirectory',z.tuple([directoryOperation,z.uuid()]),async ({win,hub},input,scope)=>{
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const result = await hub.source.projectDirectory(input,()=>!win.isDestroyed() && directory.resolve(scope) === hub)
  if (result.kind === 'created') broadcast({kind:'inventoryChanged',scope})
  return result
})
let updater:WindowsUpdate|undefined
let installing=false
register('windowsUpdate',z.tuple([updateRequest]),async ({hub,win},input)=>{
  const owner=desktop()
  const current=()=>!win.isDestroyed() && directory.primary===hub && !!hub.source.host.local && !owner.migrationActive
  if (installing || !current() || (input.op!=='status' && !win.isFocused())) throw Error('UPDATE_BUSY')
  updater ??= new WindowsUpdate(process.resourcesPath,app.getPath('temp'),app.getVersion())
  installing=input.op==='install'
  try {
    const result=await updater.run(input,current,async(version,bytes)=>{
      if (!current() || !win.isFocused()) throw Error('UPDATE_BUSY')
      const answer=await dialog.showMessageBox(win,{type:'question',title:'Corptie',
        message:uiText('下载并安装 Corptie ', 'Download and install Corptie ')+version+' ('+Math.ceil(bytes/1048576)+' MiB)',
        detail:uiText('安装程序启动后将退出应用。请先保存草稿并完成正在运行的任务。','The app will quit when setup starts. Save drafts and finish running tasks first.'),
        buttons:[uiText('取消','Cancel'),uiText('下载并安装','Download and install')],defaultId:0,cancelId:0})
      return answer.response===1
    })
    if (result.state==='started') setImmediate(()=>app.quit())
    return result
  } finally {installing=false}
})
register('dataRoot',z.tuple([rootAction]),async ({hub,win},input)=>{
  if(installing && input.op!=='status') throw Error('UPDATE_BUSY')
  const owner=desktop()
  const current=()=>!installing && !win.isDestroyed() && directory.primary===hub && !!hub.source.host.local
  if (!current() || input.op!=='status' && !win.isFocused())throw Error('TARGET_CHANGED')
  const state=await owner.dataRoot(win,input,current,()=>{app.relaunch();app.quit()})
  if (input.op==='choose' && state.restartRequired && current()) {
    await dialog.showMessageBox(win,{type:'info',title:'Corptie',message:uiText('数据复制与校验完成', "Data copied and verified"),
      detail:uiText('原目录已保留。请保存草稿，然后在“设置 → 设备接入”中重新启动。', "Original folder retained. Save drafts, then restart under Settings → Devices."),buttons:[uiText('知道了', "Got it")]})
  }
  return state
})
register('openAssistant', z.tuple([]), () => openAssistant())
register('snip', z.tuple([]), async ({win}) => {
  if (process.platform !== 'win32' || !win.isFocused()) throw Error('CAPABILITY_UNSUPPORTED')
  // Only invoke the system overlay. The image enters the draft on an explicit paste.
  await shell.openExternal('ms-screenclip://capture/image?rectangle&user-agent=Corptie')
})
register('copy', z.tuple([z.string().min(1).max(1000000)]), (_, text) => clipboard.writeText(text))
register('behavior', z.tuple([behavior.optional()]), (_, value) => {
  if (!windowsShell) throw Error('CAPABILITY_UNSUPPORTED')
  return windowsShell.settings(value)
})
register('baseline', z.tuple([]), ({ hub, win }) => {
  if (!baseline || !local || hub !== directory.primary) throw Error('DENIED')
  const identity = baselineIdentity(app.getVersion(), local.buildId, local.backendBuild, hub.source.host)
  const start = process.getCreationTime()
  const elapsed = start === null ? null : Date.now() - start
  const processors = cpus()
  const display = screen.getDisplayMatching(win.getBounds())
  return { ...identity, windows: release(), arch: process.arch, cpu: processors[0]?.model ?? '',
    logicalCores: processors.length, ramMiB: Math.round(totalmem() / 1048576),
    displays: screen.getAllDisplays().map(d => ({ widthDip: d.size.width, heightDip: d.size.height,
      scale: d.scaleFactor, dpi: Math.round(d.scaleFactor * 96), current: d.id === display.id })),
    elapsedFromProcessStartMs: elapsed !== null && elapsed >= 0 ? elapsed : null,
    electronWorkingSetKiB: app.getAppMetrics().reduce((sum, item) => sum + item.memory.workingSetSize, 0),
    localSubscriptions: hub.subscriptions }
})
register('boot', z.tuple([]), ({ key, label, hub, win }) => ({
  compact:compactWindows.has(win), pinned:compactWindows.get(win)?.pinned ?? win.isAlwaysOnTop(), host: key && !isAssistant(key) ? directory.resolve(scopeOf(key), true).source.host : hub.source.host,
  assistant:isAssistant(key), floating: key, label, platform: process.platform, runtime: { version: app.getVersion(), buildId:local?.buildId, baseline: baseline && !key && !!local,
    mode: local ? 'windows-host' : hub.source.host.demo ? 'preview' : 'paired' } }))
const logoutImpact = () => cloudDraftImpact(windows, scope => directory.isCloud(scope))
register('logoutImpact', z.tuple([]), logoutImpact)
register('account', z.tuple([accountAction]), async ({ win }, action) => {
  account ??= cloudAccount(win, testing, { home, partition: uiPartition, overlay: windowOverlay },
    logoutImpact, () => local?.cloud?.close())
  const state = await account.perform(action)
  if (local?.cloud && state.issue !== 'offline' && state.issue !== 'updateClient' && state.issue !== 'updateCloud') {
    await local.cloud.account(account.cloudSession, account.accountID,
      action.op === 'revoke' && !state.issue ? action.id : undefined, action.op === 'login' && !state.issue)
      .catch(error => {
        local?.cloud?.close()
        broadcast({kind:'cloudSharingChanged'})
        const issue = cloudUpdateIssue(error)
        if (issue) state.issue = issue
      })
  }
  return state
})
register('accountPicture', z.tuple([z.uuid()]), async (_, owner) => {
  const value = account?.picture(owner)
  if (!value) throw new Error('DENIED')
  const image = await profileImage(value)
  if (account?.picture(owner) !== value) throw new Error('ACCOUNT_CHANGED')
  return image
})
register('directory', z.tuple([z.uuid(), z.boolean()]), ({ hub, win }, scope, refresh) => {
  if (hub.source.host.scope !== scope) throw new Error('TARGET_CHANGED')
  const original = directory
  return original.list(refresh).then(snapshot => {
    if (directory !== original || win.isDestroyed()) throw new Error('TARGET_CHANGED')
    original.releaseHidden(win.webContents.id)
    updateFloating()
    return snapshot
  })
})
register('selectDevices', z.tuple([z.uuid(), z.array(id).max(2000).nullable()]), async ({ reader, hub }, scope, ids) => {
  if (hub.source.host.scope !== scope) throw new Error('TARGET_CHANGED')
  const original = directory
  const snapshot = await original.select(ids)
  if (directory !== original) throw new Error('TARGET_CHANGED')
  original.releaseHidden(reader)
  updateFloating()
  return snapshot
})
register('collaboration',z.tuple([collaborationOperation,z.uuid()]),({hub},input)=>{
  if (!local || hub!==directory.primary || !hub.source.host.local || !hub.source.host.localCollaboration)
    throw Error('LOCAL_USER_REQUIRED')
  return readCollaboration(local.connection,input)
})
const draftKey = z.string().max(549).refine(key => key.includes('/') &&
  z.uuid().safeParse(scopeOf(key)).success && id.safeParse(rawID(key)).success)
register('draftState', z.tuple([draftKey,z.boolean()]), ({reader}, key, present) => {
  if (!directory.hasScope(scopeOf(key))) return
  const drafts = windows.get(reader)!.drafts
  if (present) drafts.add(key)
  else drafts.delete(key)
})
register('projectAction',z.tuple([id,projectOperation,z.uuid()]),async ({hub,win},project,input,scope)=>{
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const result = await hub.source.projectAction(project,input,()=>!win.isDestroyed() && directory.resolve(scope) === hub,
    session => {
      const key = scoped(scope, session)
      for (const window of windows.values()) if (window.drafts.has(key)) return true
      return false
    })
  if (result.kind === 'saved' || result.kind === 'deleted' || result.kind === 'progress' && result.receipt.finished)
    broadcast({kind:'inventoryChanged',scope})
  return result
})
register('projects', z.tuple([cursor, z.uuid().optional()]), ({ hub }, c) => hub.source.projects(c))
register('sessions', z.tuple([cursor, z.boolean(), z.uuid().optional()]), async ({ hub }, c, archived) => {
  const result = await hub.source.sessions(c, archived)
  const scope = hub.source.host.scope
  const source=hub.source
  if (!archived && windowsShell && source instanceof Remote && directory.resolve(scope) === hub)
    windowsShell.observe(scope,result.items,id=>source.completionKey(id))
  return result
})
register('search', z.tuple([key.max(200), cursor, z.uuid()]), ({ hub }, q, c) => hub.source.search(q, c))
register('control', z.tuple([z.uuid(), z.enum(['automations','repositories','agents','skills']), cursor]), ({ hub }, _scope, kind, c) => hub.source.control(kind, c))
function manager(scope: string) {
  return directory.resolve(scope).source.management
}
const version = z.int().positive()
const revision = z.int().nonnegative()
const hash = z.string().min(1).max(160)
const title = z.string().trim().min(1).max(512)
const summary = z.string().max(1000)
const content = z.string().min(1).max(131072).refine(s => Buffer.byteLength(s) <= 131072)
const pin = z.strictObject({ id, version, hash: hash.optional() })
const focus = pin.extend({ referenceId: z.string().regex(/^[A-Za-z0-9:_-]{1,512}$/).optional() })
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('metadata'), id, expectedRevision: revision, title, summary }),
  pin.extend({ action: z.enum(['keep','unkeep']), expectedRevision: revision }),
  pin.extend({ action: z.literal('publish'), expectedRevision: revision, content })
])
register('schedule', z.tuple([z.uuid(), z.strictObject({ name: title.max(80).optional(), timezone:key.max(128).optional(),
  missedPolicy:z.enum(['skip','coalesce_once']).optional(), sessionId: id, text: z.string().trim().min(1).max(16000),
  requestId: request, runAt: z.iso.datetime(), intervalSeconds: z.int().min(60).max(31536000).optional(),
  expiresAt: z.iso.datetime().optional() }).refine(d => Date.parse(d.runAt) > Date.now() &&
    (!d.expiresAt || Date.parse(d.expiresAt) > Date.parse(d.runAt)))]),
  (_, scope, input) => manager(scope).schedule(scope, input))
register('automation', z.tuple([z.uuid(), id, id.optional()]), ({ hub }, _scope, k, before) => hub.source.management.automation(k, before))
register('automationAction', z.tuple([z.uuid(), z.strictObject({ id, logicalSessionId: id, expectedResourceVersion: revision,
  action: z.enum(['run','resume','cancel','edit','takeover']), confirmed: z.literal(true),
  edit:z.strictObject({ name:title.max(80), timezone:key.max(128), misfirePolicy:z.enum(['skip','fireOnce','catchUp']),
    intervalSeconds:z.int().min(60).max(31536000).optional(), runAt:z.iso.datetime(), expiresAt:z.iso.datetime().nullable() }).optional()
  }).refine(d => (d.action === 'edit') === !!d.edit)]), (_, scope, input) => manager(scope).automationAction(scope, input))
register('repository', z.tuple([z.uuid(), id, repositoryOperation]), async ({ hub, win }, scope, repository, action) => {
  if (!(hub.source instanceof Remote) || hub.source.grant) throw Error('CAPABILITY_UNAVAILABLE')
  const current = hub.source.management
  const operation = action.op==='applyDelivery' ?
    action.choice.kind==='push' ? 'push' : action.choice.kind==='commit' ? 'commit' : 'integration' :
    action.op==='serviceAction' ? 'service' : action.op==='commit' ? 'commit' : undefined
  let submitted=action.op!=='applyDelivery'
  const result = await current.repository(repository, action, async (message,detail,accept)=>{
    if(win.isDestroyed() || !win.isFocused() || manager(scope)!==current) throw Error('TARGET_CHANGED')
    const reply=await dialog.showMessageBox(win,{type:'warning',title:uiText('代码与交付', "Code and delivery"),message,detail,
      buttons:[uiText('取消', "Cancel"),accept],defaultId:0,cancelId:0})
    if (reply.response!==1) return false
    if(win.isDestroyed() || manager(scope)!==current) throw Error('TARGET_CHANGED')
    submitted=true
    return true
  }).catch(error=>{
    if (operation && submitted && manager(scope)===current) windowsShell?.worktree(scope,operation,'failed',repository)
    throw error
  })
  if (operation && submitted && result.kind!=='job' && manager(scope)===current)
    windowsShell?.worktree(scope,operation,'completed',repository)
  if (result.kind==='job' && windowsShell && manager(scope)===current) {
    const jobId = result.job.id
    const started = action.op==='applyDelivery' || action.op==='resolveDocuments' || action.op==='keepIgnored' || action.op==='integrate' || action.op==='collisionApply' || action.op==='rollback' ||
      (action.op==='jobAction' && action.action!=='cancel')
    windowsShell.job(scope,jobId,result.job.status,started,async()=>{
      if (manager(scope)!==current) throw Error('TARGET_CHANGED')
      const latest=await current.repository(repository,{op:'job',jobId})
      if(latest.kind!=='job' || manager(scope)!==current) throw Error('TARGET_CHANGED')
      return latest.job.status
    })
  }
  return result
})
register('inventory', z.tuple([z.uuid(), id]), ({ hub }, _scope, k) => hub.source.management.inventory(k))
register('syncTree', z.tuple([z.uuid(), z.strictObject({ repository: id, tree: id, branch: key, head: key, confirmed: z.literal(true) })]),
  async (_, scope, input) => {
    const current = manager(scope)
    try {
      const result=await current.syncTree(scope,input)
      if (manager(scope)===current) windowsShell?.worktree(scope,'sync','completed',input.tree)
      return result
    } catch(error) {
      windowsShell?.worktree(scope,'sync','failed',input.tree)
      throw error
    }
  })
register('resources', z.tuple([z.uuid(), z.string().max(256), z.enum(['all','draft','approved','delivered','kept']), cursor,
  z.strictObject({ projectId: id.optional(), sort: z.enum(['updated','created','name']).optional() }).optional()]),
  ({ hub }, _scope, q, filter, c, filters) => hub.source.management.resources(q, filter, c, filters))
register('resource', z.tuple([z.uuid(), id, focus.optional(), z.int().min(2).optional()]),
  ({ hub }, _scope, k, target, before) => hub.source.management.resource(k, target, before))
register('exportVersion', z.tuple([z.uuid(), id, version, revision, z.enum(['save', 'open']), focus.optional()]), async ({ hub, win }, scope, key, number, expected, intent, target) => {
  if (!(hub.source instanceof Remote)) throw new Error('CAPABILITY_UNSUPPORTED')
  const current = hub.source.management
  const assertCurrent = () => {
    if (win.isDestroyed() || manager(scope) !== current) throw new Error('TARGET_CHANGED')
  }
  assertCurrent()
  if (target && target.version !== number) throw Error('TARGET_CHANGED')
  const { resource, versions } = await current.resource(key, target)
  const selected = versions.find(entry => entry.version === number)
  if (resource.revision !== expected || !selected || !resource.capabilities.includes('export')) throw new Error('TARGET_CHANGED')
  assertCurrent()
  const opening = intent === 'open'
  const suffixes = documentSuffixes(selected.mimeType)
  if (opening && !suffixes) throw new Error('CAPABILITY_UNSUPPORTED')
  const title = resource.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[ .]+$/, '') || 'Artifact'
  const defaultPath = suffixes && !canOpenDocument(title, selected.mimeType) ? title + '.' + suffixes[0] : title
  const choice = await dialog.showSaveDialog(win, { title: opening ? uiText('保存并打开', "Save and open") : uiText('导出此版本', "Export this version"), defaultPath })
  if (choice.canceled || !choice.filePath) return 'canceled' as const
  assertCurrent()
  await saveResource(choice.filePath, selected, (offset, hash) => current.exportChunk(key, expected, number, offset, hash, target?.referenceId), assertCurrent)
  if (!opening) return 'saved' as const
  try {
    assertCurrent()
    if (canOpenDocument(choice.filePath, selected.mimeType) && !await shell.openPath(choice.filePath)) return 'opened' as const
  } catch { /* The user still owns the successfully saved copy. */ }
  return 'openFailed' as const
})
register('resourceImage', z.tuple([z.uuid(),focus]), ({ hub, win }, scope, pin) => {
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const target = hub.source.management
  return target.resourceImage(pin, () => !win.isDestroyed() && manager(scope) === target)
})
register('readVersion', z.tuple([z.uuid(), focus, revision, request]), ({ hub }, _scope, p, offset, req) => hub.source.management.readVersion(p, offset, req))
register('editResource', z.tuple([z.uuid(), change]), (_, scope, input) => manager(scope).editResource(scope, input))
register('addResource', z.tuple([z.uuid(), z.strictObject({ projectId: id, title, summary, content, requestId: request })]),
  (_, scope, draft) => manager(scope).addResource(scope, draft))
register('ssh', z.tuple([z.uuid(),sshRequest]), async ({hub,win},scope,input)=>{
  if (!(hub.source instanceof Remote) || hub!==directory.primary || win.isDestroyed()) throw Error('CAPABILITY_UNAVAILABLE')
  const value=await hub.source.ssh(input,async (message,detail,accept)=>{
    if (win.isDestroyed() || !win.isFocused() || directory.primary!==hub) throw Error('TARGET_CHANGED')
    const reply=await dialog.showMessageBox(win,{type:'warning',title:uiText('SSH 远程工作区', "SSH workspaces"),message,detail,
      buttons:[uiText('取消', "Cancel"),accept],defaultId:0,cancelId:0})
    if(win.isDestroyed() || directory.primary!==hub) throw Error('TARGET_CHANGED')
    return reply.response===1
  })
  if (value.kind==='backend' && value.operationId && !value.active && (input.op==='upgrade' || input.op==='watch'))
    windowsShell?.sshCompletion(scope,value.operationId,value.state==='completed')
  return value
})
register('preferences', z.tuple([z.uuid(), preferenceAction]), ({ hub,win }, scope, action) => {
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  if (['mcpRegister','botCredentials','mcpCredentials','packageInstall'].includes(action.op) &&
      (win.isDestroyed() || !win.isFocused())) throw Error('TARGET_CHANGED')
  return hub.source.preferences(scope, action, async ()=>{
    if (win.isDestroyed() || !win.isFocused()) throw Error('TARGET_CHANGED')
    const result = await dialog.showOpenDialog(win,action.op==='addGatewayFolder' ?
      {title:uiText('选择飞书网关的受信工作区', "Choose trusted Feishu gateway workspace"),properties:['openDirectory']} : action.op==='packageScan' ?
      {title:action.kind==='skill' ? uiText('选择本机技能目录', "Choose local Skill folder") : uiText('选择本机 MCP 包目录', "Choose local MCP package folder"),properties:['openDirectory']} :
      action.op==='mcpRegister' ? {title:uiText('选择本机 MCP 程序', "Choose local MCP executable"),properties:['openFile'],filters:[{name:uiText('应用程序', "Application"),extensions:['exe']}]} :
      {title:uiText('添加本机执行程序', "Add local executable"),properties:['openFile']})
    if (result.canceled) return
    if (win.isDestroyed() || directory.resolve(scope)!==hub || result.filePaths.length!==1) throw Error('TARGET_CHANGED')
    if (action.op==='mcpRegister') {
      if (action.source.transport!=='stdio') throw Error('TARGET_CHANGED')
      const reply=await dialog.showMessageBox(win,{type:'warning',title:uiText('添加 MCP 服务', "Add MCP service"),
        message:uiText('启动并检测「', "Start and test 「")+action.name+'」？',
        detail:result.filePaths[0]+uiText('\n程序将在所在目录启动。请核对程序和参数，仅运行你信任的来源。\n', "\nRuns in the program folder. Verify the executable and arguments. Use only trusted sources.\n")+
          action.source.args.join('\n'),buttons:[uiText('取消', "Cancel"),uiText('启动并登记', "Start and register")],defaultId:0,cancelId:0})
      if(reply.response!==1)return
      if(win.isDestroyed() || directory.resolve(scope)!==hub)throw Error('TARGET_CHANGED')
    }
    if (action.op==='addGatewayFolder') {
      const confirm=await dialog.showMessageBox(win,{type:'question',title:uiText('飞书网关', "Feishu gateway"),message:uiText('将此目录设为受信工作区？', "Trust this workspace?"),
        detail:result.filePaths[0]+uiText('\n\n已配对的机器人可以在这个目录中创建会话。', "\n\nPaired bots can create sessions in this folder."),buttons:[uiText('取消', "Cancel"),uiText('信任此目录', "Trust folder")],defaultId:0,cancelId:0})
      if (confirm.response!==1) return
      if (win.isDestroyed() || directory.resolve(scope)!==hub) throw Error('TARGET_CHANGED')
    }
    return result.filePaths[0]
  })
})
register('changeAbility', z.tuple([id, abilityChange]), ({ hub, reader }, key, input) => {
  hub.channel(reader, key)
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  return hub.source.changeAbility(key, input)
})
register('engines', z.tuple([id]), ({ hub }, scope) => hub.source.management.engines(scope))
register('tokenUsage', z.tuple([z.literal([1, 7, 30]), z.uuid()]),
  ({ hub }, days, scope) => hub.source.management.tokenUsage(days, scope))
register('health', z.tuple([z.uuid()]), async ({ hub }) => {
  const source = hub.source
  if (source instanceof Remote && source.grant) {
    if (!source.grant.principalId) throw Error('CAPABILITY_UNSUPPORTED')
    await source.refreshHealth()
    const h = source.host
    return { projectDiscussion: h.projectDiscussion, projectCreation: h.projectCreation, projectManagement: h.projectManagement,
      projectDeletion: h.projectDeletion, sessionCleanup: h.sessionCleanup, inspectorWrite:h.inspectorWrite, controlWrite: h.controlWrite,
      operationNotifications: h.operationNotifications, controls: !!h.controls, automationDetails: !!h.automationDetails, automationCreation: !!h.automationCreation,
      worktrees: !!h.worktrees, resources: !!h.resources, chat: h.chat, tasks: h.tasks }
  }
  return source.management.health()
})
register('cancelPair', z.tuple([]), () => {
  pending?.connection.close()
  pending = undefined
})
register('discussionCatalog', z.tuple([id, z.uuid()]), ({ hub }, k) => {
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  return hub.source.discussionCatalog(k)
})
register('catalog', z.tuple([id.nullable(), id.optional(), z.uuid()]), ({ hub }, k, provider) => hub.source.catalog(k, provider))
register('create', z.tuple([create, z.uuid()]), ({ hub }, input) => hub.source.create(input))
register('acknowledge', z.tuple([id, z.int().positive()]), ({ hub, reader, win }, k, through) => {
  hub.channel(reader, k)
  if (!win.isFocused() || !(hub.source instanceof Remote)) throw new Error('DENIED')
  return hub.source.acknowledge(k, through)
})
register('subscribe', z.tuple([id]), async ({ reader, hub }, k) => {
  directory.release(reader, hub)
  const feed = await hub.watch(reader, k)
  return { ...feed, sessionId: scoped(hub.source.host.scope, k) }
})
register('unsubscribe', z.tuple([id]), (ctx, k) => ctx.hub.unwatch(ctx.reader, k))
register('history', z.tuple([id, id, z.boolean()]), (ctx, k, anchor, around) => {
  ctx.hub.channel(ctx.reader, k)
  return ctx.hub.source.history(k, anchor, around)
})
register('quick', z.tuple([id]), (ctx, k) => { ctx.hub.channel(ctx.reader, k); return ctx.hub.source.quick(k) })
const modelChange = z.strictObject({
  field: z.enum(['model', 'reasoningLevel', 'serviceTier']),
  value: z.string().trim().min(1).max(256), revision: z.string().regex(/^[a-f0-9]{64}$/)
})
register('composer', z.tuple([id, modelChange.nullable()]), (ctx, k, change) =>
  ctx.hub.channel(ctx.reader, k).composer(k, change))
register('recordInteraction', z.tuple([id,recordRequest]), (ctx,k,request) => {
  const channel = ctx.hub.channel(ctx.reader,k)
  if (ctx.hub.source.host.demo) throw new Error('CAPABILITY_UNSUPPORTED')
  if (request.event.kind === 'stage' || request.event.kind === 'local')
    return protectedRecord(ctx.hub.source.host.scope,k,request)
  return channel.recordInteraction(k,request)
})
register('command', z.tuple([id, command]), (ctx, k, cmd) => ctx.hub.channel(ctx.reader, k).command(k, cmd))
register('messageAction',z.tuple([id,messageOperation]),async({win,hub,reader},key,input)=>{
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const channel = hub.channel(reader,key)
  if(input.op==='compare-reviewed' && (!hub.source.host.local || hub.source.grant || process.platform!=='win32'))
    throw Error('CAPABILITY_UNSUPPORTED')
  return hub.source.messageAction(key,input,()=>!win.isDestroyed() && (input.op!=='compare-reviewed' || win.isFocused()) && directory.resolve(hub.source.host.scope) === hub
    && hub.channel(reader,key) === channel && channel.snapshot().live)
})
register('contextAction',z.tuple([id,contextOperation]),async({win,hub,reader},key,input)=>{
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const channel = hub.channel(reader,key)
  const result = await hub.source.contextAction(key,input,()=>!win.isDestroyed() &&
    directory.resolve(hub.source.host.scope) === hub && hub.channel(reader,key) === channel,async()=>{
    const chosen = await dialog.showOpenDialog(win,{title:uiText('选择要在当前会话中引用的本机文件', "Choose a local file to reference in this session"),properties:['openFile']})
    return chosen.canceled ? undefined : chosen.filePaths[0]
  })
  if (result.kind === 'switched' || result.kind === 'waiting') broadcast({kind:'inventoryChanged',scope:hub.source.host.scope})
  return result
})
register('sessionAction', z.tuple([id, sessionOperation]), async ({ hub, reader }, k, input) => {
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  const channel = input.op === 'pin' ? null : hub.channel(reader, k)
  const result = await hub.source.sessionAction(k, input, () =>
    directory.resolve(hub.source.host.scope) === hub && (!channel || hub.channel(reader, k) === channel))
  if (result.kind === 'changed' || result.kind === 'workspaceRecoveryReceipt' || result.kind === 'deliveryReceipt' || result.kind === 'revisionReceipt' || result.kind === 'fork' || result.kind === 'command')
    broadcast({ kind: 'inventoryChanged', scope: hub.source.host.scope })
  return result
})
register('changeSession', z.tuple([id, z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rename'), title: z.string().trim().min(1).max(512) }),
  z.strictObject({ action: z.literal('archive'), archived: z.boolean() })
])]), async (ctx, k, change) => {
  const source = ctx.hub.source
  await source.changeSession(k, change)
  const target = scoped(source.host.scope, k)
  if (directory.resolve(source.host.scope) !== ctx.hub) throw new Error('TARGET_CHANGED')
  for (const [reader, w] of windows) {
    if (w.key !== target) continue
    if (change.action === 'rename' && w.label) {
      w.label.title = change.title
      post(reader, { kind: 'renamed', id: target, title: change.title })
    } else if (change.action === 'archive' && change.archived) w.win.close()
  }
})
register('inspect', z.tuple([id]), (ctx, k) => { ctx.hub.channel(ctx.reader, k); return ctx.hub.source.inspect(k) })
const fileBinding = z.hash('sha256')
const filePath = z.string().min(1).max(4096)
register('folder', z.tuple([id, z.strictObject({ path: z.string().max(4096), binding: fileBinding.optional(),
  cursor: z.string().max(128).optional() })]), (ctx, k, input) => {
  ctx.hub.channel(ctx.reader, k)
  if (!(ctx.hub.source instanceof Remote)) throw new Error('CAPABILITY_UNSUPPORTED')
  return ctx.hub.source.folder(k, input)
})
register('sessionFile', z.tuple([id, z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('message'), itemId: id, path: filePath }),
  z.strictObject({ source: z.literal('workspace'), binding: fileBinding, path: filePath })
])]), async ({ hub, reader, win, key }, k, input) => {
  if (!(hub.source instanceof Remote)) throw new Error('CAPABILITY_UNSUPPORTED')
  const channel = hub.channel(reader, k)
  const assertCurrent = () => {
    if (win.isDestroyed() || directory.resolve(hub.source.host.scope, !!key) !== hub || hub.channel(reader, k) !== channel)
      throw new Error('TARGET_CHANGED')
  }
  const name = input.path.split(/[\\/]/).at(-1) ?? ''
  if (!validExportName(name)) throw new Error('INVALID_INPUT')
  const { bytes, mime } = await hub.source.sessionFile(k, input)
  assertCurrent()
  const opening = canOpenDocument(name, mime)
  if (!opening && mime === 'text/plain' && bytes.length <= 512 * 1024)
    return { status: 'text' as const, content: bytes.toString('utf8') }
  const choice = await dialog.showSaveDialog(win, { title: opening ? uiText('保存并打开', "Save and open") : uiText('保存副本', "Save copy"), defaultPath: name })
  if (choice.canceled || !choice.filePath) return { status: 'canceled' as const }
  assertCurrent()
  await saveAtomically(choice.filePath, assertCurrent, file => file.writeFile(bytes))
  if (!opening) return { status: 'saved' as const }
  assertCurrent()
  if (!canOpenDocument(choice.filePath, mime) || await shell.openPath(choice.filePath).catch(() => 'failed'))
    return { status: 'openFailed' as const }
  return { status: 'opened' as const }
})
register('files', z.tuple([id, z.int().nonnegative()]), (ctx, k, n) => { ctx.hub.channel(ctx.reader, k); return ctx.hub.source.files(k, n) })
register('usage', z.tuple([id]), (ctx, k) => { ctx.hub.channel(ctx.reader, k); return ctx.hub.source.usage(k) })
register('abilities', z.tuple([id]), (ctx, k) => { ctx.hub.channel(ctx.reader, k); return ctx.hub.source.abilities(k) })
register('prepareVoice', z.tuple([id]), async (ctx, k) => {
  const reader = ctx.hub.channel(ctx.reader, k)
  if (testing || !ctx.win.isFocused() || !reader.snapshot().actions.audio) throw new Error('CAPABILITY_UNSUPPORTED')
  const settings = await reader.composer(k, null)
  if (!settings.audioInput || !settings.current.model) throw new Error('MODEL_AUDIO_UNAVAILABLE')
  if (!ctx.win.isFocused() || ctx.hub.channel(ctx.reader, k) !== reader) throw new Error('TARGET_CHANGED')
  microphones.set(ctx.reader, { id: scoped(ctx.hub.source.host.scope, k), expires: Date.now() + 5000 })
  return settings.current.model
})
register('media', z.tuple([id, id, z.enum(['preview','image','audio']), z.int().min(0).max(7)]),
  async (ctx, k, item, kind, index) => {
    const reader = ctx.hub.channel(ctx.reader, k)
    const media = await reader.media(k, item, kind, index)
    if (ctx.hub.channel(ctx.reader, k) !== reader) throw new Error('TARGET_CHANGED')
    return media
  })
register('receipt', z.tuple([id, request]), (ctx, k, req) => {
  ctx.hub.channel(ctx.reader, k)
  return ctx.hub.source.receipt(k, req)
})
register('completionSound', z.tuple([id,z.strictObject({sound,preview:z.boolean()}).optional()]), ({hub,reader},key,change)=>{
  if(!windowsShell || !(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  hub.channel(reader,key)
  const sessionKey=hub.source.completionKey(key)
  if(!sessionKey)throw Error('TARGET_CHANGED')
  return windowsShell.completion(scoped(hub.source.host.scope,key),sessionKey,change)
})
register('mute', z.tuple([id,z.boolean().optional()]), ({ hub, reader }, k, next) => {
  if (!windowsShell) throw Error('CAPABILITY_UNSUPPORTED')
  hub.channel(reader,k)
  return windowsShell.mute(scoped(hub.source.host.scope,k),next)
})
register('floatingState', z.tuple([id, z.enum(['read','close'])]), ({ hub }, k, action) => {
  const key = scoped(hub.source.host.scope, k)
  const match = [...windows.values()].find(target => target.key === key)?.win
  if (match && !match.isDestroyed() && action === 'close') match.close()
  return !!match && !match.isDestroyed()
})
register('float', z.tuple([id, z.string().max(1024), z.strictObject({
  id: z.string().max(512), name: key, maintenanceBranch: z.string().max(1024).optional(), maintenanceBranchIsMain: z.boolean().optional()
})]), (ctx, k, title, project) => {
  ctx.hub.channel(ctx.reader, k)
  const source = ctx.hub.source
  const icon = source instanceof Remote ? source.icon(project.id) : project.id === 'corptie' ? '/icon.png' : undefined
  const host = directory.snapshot().devices.find(row => row.scope === source.host.scope)
  const device = host && !host.demo ? { id: host.id, name: host.name, icon: host.deviceIcon } : undefined
  openWindow(scoped(source.host.scope, k), { title, project: { ...project, icon, device } })
})
register('windowAction', z.tuple([z.enum(['close','minimize','maximize','pin','dock','compact','expand'])]), ({ win, key }, which) => {
  if (which==='compact' || which==='expand') {
    if (!key || process.platform!=='win32') throw Error('CAPABILITY_UNSUPPORTED')
    if (which==='compact') compactWindow(win)
    else expandWindow(win)
  } else if (compactWindows.has(win) && which!=='close') throw Error('CAPABILITY_UNSUPPORTED')
  if (which === 'close') win.close()
  if (which === 'minimize') win.minimize()
  if (which === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
  if (which === 'dock' && key) {
    if (win.isMaximized()) win.unmaximize()
    const previous = win.getNormalBounds()
    win.setBounds(dockBounds(previous,screen.getDisplayMatching(previous).workArea))
  }
  if (which === 'pin' && key) win.setAlwaysOnTop(!win.isAlwaysOnTop())
  return !win.isDestroyed() && win.isAlwaysOnTop()
})
register('language',z.tuple([z.enum(['zh-CN','en']).optional()]),(_,next)=>languagePreference(next))
register('theme', z.tuple([z.enum(['system','dark','light'])]), (_, theme) => {
  nativeTheme.themeSource = theme
  broadcast({ kind: 'theme', theme })
})
let importing = false
register('pair', z.tuple([]), async ({ win, hub }) => {
  if (importing || pending || (!hub.source.host.demo && !hub.source.host.local)) throw new Error('TARGET_CHANGED')
  importing = true
  try {
    const value = await chooseInvitation(win)
    if (!value) return null
    if (hub !== directory.primary || win.isDestroyed()) throw new Error('TARGET_CHANGED')
    const { invite, origin, tls } = decodeInvite(value)
    const connection = new Connection(origin, tls)
    try {
      const confirm = await connection.claim(invite)
      if (hub !== directory.primary || win.isDestroyed()) throw new Error('TARGET_CHANGED')
      pending = { connection, confirm }
    } catch (e) { connection.close(); throw e }
    return new URL(origin).host
  } finally { importing = false }
})
register('connect', z.tuple([]), async () => {
  const pair = pending
  if (!pair) throw new Error('PAIRING_EXPIRED')
  await pair.confirm()
  const remote = await Remote.create(pair.connection)
  if (pending !== pair) { remote.close(); throw new Error('TARGET_CHANGED') }
  pending = undefined
  if (local) {
    try { directory.attach(remote) }
    catch (error) { remote.close(); throw error }
    broadcast({ kind:'directoryChanged' })
  } else switchHost(remote)
})
register('disconnectDevice', z.tuple([z.uuid()]), (_, scope) => {
  if (!local) throw Error('DENIED')
  directory.detach(scope)
  broadcast({ kind:'directoryChanged' })
})
register('disconnect', z.tuple([]), () => {
  if (local) throw Error('DENIED')
  pending?.connection.close()
  pending = undefined
  switchHost(new Preview())
})

let failureShown = false
function hostFailure(reason:string) {
  if (failureShown) return
  failureShown = true
  const reasons = new Map([
    ['INSTALLED_X64_REQUIRED',uiText('性能采样只支持 Windows x64 正式安装目录中的桌面程序。', "Performance sampling requires a Windows x64 desktop in its standard installation folder.")],
    ['DESKTOP_PERMISSION',uiText('请使用普通桌面账号启动，并检查本机数据目录权限。', "Launch as a regular desktop user and check local data permissions.")],
    ['INSTALL_INCOMPLETE',uiText('缺少安装文件，请重新安装完整的 Windows 桌面包。', "Installation files missing. Reinstall the full Windows package.")],
    ['BUILD_MISMATCH',uiText('桌面和本机后端版本不一致，请重新安装完整安装包。', "Desktop and backend versions differ. Reinstall the full package.")],
    ['START_TIMEOUT',uiText('本机后端在 90 秒内未能就绪，请检查正在使用的数据目录。', "Backend not ready after 90 seconds. Check the active data folder.")],
    ['HOST_UNAVAILABLE',uiText('本机后端不可用，请检查端口和数据目录是否正被占用。', "Backend unavailable. Check for a busy port or data folder.")],
    ['HOST_EXITED',uiText('本机后端已退出。重启前请保存可见的未发送内容。', "Local backend exited. Save visible drafts before restarting.")]
  ])
  const code = reasons.has(reason) ? reason : 'START_FAILED'
  const detail = (reasons.get(reason) ?? uiText('本机服务启动失败，请检查安装和数据目录。', "Service startup failed. Check installation and data folders.")) +
    uiText('\n错误代码 ', "\nError code ") + code + uiText(' · 桌面版 ', " · Desktop ") + app.getVersion() + uiText('\n不会自动重发未确认的消息。', "\nUnconfirmed messages will not be resent automatically.")
  const choice = dialog.showMessageBoxSync({type:'error',title:'Corptie',message:uiText('无法连接本机后端', "Cannot connect to local backend"),detail,
    buttons:[uiText('退出', "Quit"),uiText('重新启动', "Restart")],defaultId:0,cancelId:0})
  if (choice === 1) app.relaunch()
  app.quit()
}

if (local && !app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(async () => {
  if (baseline && !installedDesktop(process.platform, process.arch, app.isPackaged, process.env.ProgramFiles, process.execPath)) {
    hostFailure('INSTALLED_X64_REQUIRED')
    return
  }
  if (local) {
    app.on('second-instance', () => { if (directory) openWindow(null) })
    try {
      const connection = await local.start(() => {
        hostFailure('HOST_EXITED')
      })
      directory = makeDirectory(await Remote.create(connection))
    } catch (error) {
      local.close()
      const reason = error instanceof Error ? error.message : ''
      hostFailure(reason)
      return
    }
  } else directory = makeDirectory(new Preview(testing))
  if (!app.isPackaged && !testing) app.dock?.setIcon(windowIcon)
  if (process.platform === 'win32') nativeTheme.on('updated', () => {
    for (const { win,key } of windows.values()) if (!key && !win.isDestroyed()) win.setTitleBarOverlay(windowOverlay())
  })
  const profile = session.fromPartition(uiPartition)
  // No persistent grant. Only the focused app frame can consume its own
  // short-lived, one-use audio permission after a model capability check.
  const canRecord = (contents: Electron.WebContents | null) => {
    if (!contents || contents.getURL() !== home || !contents.isFocused()) return false
    const permit = microphones.get(contents.id)
    if (!permit || permit.expires < Date.now()) return false
    try { return directory.resolve(scopeOf(permit.id), !!windows.get(contents.id)?.key).channel(contents.id, rawID(permit.id)).snapshot().actions.audio === true }
    catch { return false }
  }
  profile.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === 'media' && 'mediaType' in details && details.mediaType === 'audio' && canRecord(contents))
  profile.setPermissionRequestHandler((contents, permission, done, details) => {
    const granted = permission === 'media' && details.isMainFrame && 'mediaTypes' in details && details.mediaTypes?.length === 1 &&
      details.mediaTypes[0] === 'audio' && canRecord(contents)
    if (granted) microphones.delete(contents.id)
    done(!!granted)
  })
  profile.on('will-download', e => e.preventDefault())
  profile.protocol.handle('corptie-ui', async req => {
    if (req.url === previewURL) return new Response(previewFrame, { headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': previewPolicy, 'Cache-Control': 'no-store',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()'
    } })
    if (req.url === home || req.url === home + 'login' || req.url === home + 'recover') return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy } })
    const file = req.url.slice(home.length)
    const avatar = /^avatar\/([0-9a-f-]{36})\/([^/]+)$/.exec(file)
    if (avatar && req.method === 'GET') {
      try {
        const source = directory.resolve(avatar[1], true).source
        if (!(source instanceof Remote)) throw new Error('DENIED')
        const key = id.parse(decodeURIComponent(avatar[2]))
        const { bytes, mime } = await source.avatar(key)
        if (directory.resolve(avatar[1], true).source !== source) throw new Error('TARGET_CHANGED')
        return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': mime,
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
      } catch { return new Response('', { status: 404 }) }
    }
    if (!req.url.startsWith(home) || !/^[a-zA-Z0-9_/-]+\.(js|css|png)$/.test(file)) return new Response('', { status: 404 })
    try {
      const bytes = await readFile(join(__dirname, 'ui', file))
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'image/png' } })
    } catch { return new Response('', { status: 404 }) }
  })
  if (local) {
    app.setAppUserModelId(process.execPath)
    let pendingFit:ReturnType<typeof setTimeout> | undefined
    const refit = () => {
      clearTimeout(pendingFit)
      pendingFit = setTimeout(() => {
        for (const {win,key} of windows.values()) {
          if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) continue
          const current = win.getNormalBounds()
          const area = screen.getDisplayMatching(current).workArea
          const next = compactWindows.has(win) ? compactBounds(current,area) : fitBounds(current,area,!!key)
          if (current.x !== next.x || current.y !== next.y || current.width !== next.width || current.height !== next.height)
            win.setBounds(next)
        }
      },150)
    }
    screen.on('display-removed',refit)
    screen.on('display-metrics-changed',refit)
    app.once('will-quit',() => {
      clearTimeout(pendingFit)
      screen.off('display-removed',refit)
      screen.off('display-metrics-changed',refit)
    })
    windowsShell = new WindowsShell(preferences, windowIcon, route => {
      if (route.assistant && directory.primary.source.host.local) return openAssistant()
      openWindow(null)
      const main = [...windows.values()].find(w => !w.key)
      if (main) post(main.win.webContents.id,{ kind:'navigate', ...route })
    }, (scope,trees) => {
      try {
        const host = directory.resolve(scope).source.host
        return host.online && (trees ? !!host.worktrees && !!host.controlWrite && !host.readOnly : !!host.messages)
      } catch { return false }
    })
  }
  openWindow(null)
  app.on('activate', () => openWindow(null))
})
app.on('before-quit', event => {
  if (local?.migrationActive) {event.preventDefault();return}
  windowsShell?.close(); directory?.close(); pending?.connection.close(); local?.close()
})
app.on('window-all-closed', () => app.quit())

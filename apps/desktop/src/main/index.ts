import { app, dialog, shell, BrowserWindow, clipboard, ipcMain, nativeTheme, protocol, session, screen } from 'electron'
import { readFile } from 'node:fs/promises'
import { saveResource, canOpenDocument, saveAtomically } from './saveResource'
import { documentSuffixes } from '../bridge/management'
import { mkdirSync, mkdtempSync } from 'node:fs'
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
import { fitBounds, WindowBounds } from './bounds'
import { Hub } from './hub'
import { DeviceDirectory } from './directory'
import { rawID, scoped, scopeOf } from '../bridge/devices'
import { accountAction, cloudUpdateIssue } from './account'
import { cloudAccount } from './cloud'
import { profileImage } from './profileImage'
import type { Source } from './host'

const home = 'corptie-ui://desktop/'
const testing = !app.isPackaged && process.env.CORPTIE_DESKTOP_TEST === '1'
const uiPartition = process.platform === 'win32' && !testing ? 'persist:corptie-ui' : 'corptie-preview'
app.setName('Corptie Desktop')
const local: WindowsHost | undefined = process.platform === 'win32' && app.isPackaged ? new WindowsHost(() => {
  broadcast({kind:'cloudSharingChanged'})
  if (directory && local?.cloud) {
    directory.setCloud(local.cloud.hosts)
    broadcast({kind:'directoryChanged'})
  }
}) : undefined
const dataName = local ? 'Corptie Desktop' : 'Corptie Desktop Preview'
const userData = testing ? mkdtempSync(join(app.getPath('temp'), 'corptie-ui-test-'))
  : join(app.getPath('appData'), dataName)
mkdirSync(userData, { recursive: true, mode: 0o700 })
app.setPath('userData', userData)
const preferences = !testing && process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, dataName) : userData
if (preferences !== userData) mkdirSync(preferences, { recursive: true, mode: 0o700 })
const placement = new WindowBounds(join(userData, 'window-positions.json'))
protocol.registerSchemesAsPrivileged([{ scheme: 'corptie-ui', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Corptie</title><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'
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
const windowIcon = join(__dirname, 'ui', 'icon.png')
const windows = new Map<number, { win: BrowserWindow; key: string | null; paused?: boolean; label?: Boot['label'] }>()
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
    for (const { key, win } of windows.values()) if (key && scopeOf(key) === scope) win.destroy()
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
function openWindow(key: string | null, label?: Boot['label']) {
  const existing = [...windows.values()].find(w => w.key === key)?.win
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    if (!testing) existing.focus()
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
    show: false, frame: process.platform === 'win32',
    ...(process.platform === 'win32' && { titleBarStyle: 'hidden' as const, titleBarOverlay: windowOverlay() }),
    autoHideMenuBar: true, title: 'Corptie', icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, webviewTag: false, devTools: !app.isPackaged,
      partition: uiPartition, spellcheck: false, backgroundThrottling: !testing
    }
  })
  const contents = win.webContents
  const reader = contents.id
  windows.set(reader, { win, key, label })
  if (key) floatingChanged(key, true)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', e => e.preventDefault())
  contents.on('will-frame-navigate', e => {
    if (!e.isMainFrame && e.url !== previewURL) e.preventDefault()
  })
  contents.on('will-attach-webview', e => e.preventDefault())
  contents.on('render-process-gone', () => directory.release(reader))
  // Loading an embedded document must leave the window's session subscriptions intact.
  contents.on('did-start-navigation', e => {
    if (e.isMainFrame && !e.isSameDocument) directory.release(reader)
  })
  win.on('close', () => placement.remember(key, win.getNormalBounds()))
  win.once('closed', () => {
    windows.delete(reader); microphones.delete(reader); directory.release(reader)
    if (key) floatingChanged(key, false)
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
const create = z.strictObject({ projectId: id.nullable(), title: key.trim().min(1), providerId: id, agentId: id,
  model: key.max(200).optional(), sandbox: z.enum(['read-only','workspace-write','danger-full-access']).optional(),
  requestId: request })
type Context = { hub: Hub; reader: number; label?: Boot['label']; win: BrowserWindow; key: string | null }
type Operation = Exclude<keyof Desktop, 'onEvent'>
const threads = new Set<Operation>(['acknowledge','subscribe','unsubscribe','history','quick','composer','command','recordInteraction',
  'changeSession','changeAbility','inspect','folder','sessionFile','files','usage','abilities','prepareVoice','media','receipt','float','floatingState'])
const targeted = new Set<Operation>(['projects','sessions','search','catalog','create','engines','tokenUsage'])
const management = new Set<Operation>(['preferences','health','control','schedule','automation','automationAction','inventory','syncTree',
  'resources','resource','readVersion','exportVersion','editResource','addResource'])
function register<K extends Operation>(op: K, schema: z.ZodType<Parameters<Desktop[K]>>,
  run: (ctx: Context, ...args: Parameters<Desktop[K]>) => ReturnType<Desktop[K]> | Awaited<ReturnType<Desktop[K]>>) {
  ipcMain.handle('desktop:' + op, async (event, ...raw) => {
    const reader = event.sender.id
    const target = windows.get(reader)
    const frame = event.senderFrame
    if (!target || !frame || frame !== event.sender.mainFrame || frame.url !== home) throw new Error('DENIED')
    if (target.key && !['boot', 'copy', 'subscribe', 'unsubscribe', 'command', 'recordInteraction', 'media', 'sessionFile', 'usage', 'abilities', 'prepareVoice', 'composer', 'quick', 'history', 'receipt', 'windowAction'].includes(op))
      throw new Error('DENIED')
    if (target.key && threads.has(op) && raw[0] !== target.key) throw new Error('DENIED')
    const original = directory
    let hub = original.primary
    const first = raw[0]
    if (threads.has(op)) {
      if (typeof first !== 'string') throw new Error('INVALID_INPUT')
      if (first.includes('/')) {
        if (!z.uuid().safeParse(scopeOf(first)).success) throw new Error('INVALID_INPUT')
        hub = original.resolve(scopeOf(first), !!target.key)
        raw[0] = rawID(first)
      } else if (!hub.source.host.demo) throw new Error('TARGET_CHANGED')
    }
    const args = schema.safeParse(raw)
    if (!args.success) throw new Error('INVALID_INPUT')
    const bound = targeted.has(op) || management.has(op) || threads.has(op)
    if (targeted.has(op) || management.has(op)) {
      const requested = targeted.has(op) ? raw.at(-1) : first
      hub = original.resolve(requested ?? original.primary.source.host.scope)
    }
    const host = hub.source.host
    if (management.has(op)) {
      const library = ['resources','resource','readVersion','exportVersion','editResource','addResource'].includes(op)
      if (library && !host.resources) throw new Error('CAPABILITY_UNSUPPORTED')
      if (!library && op !== 'preferences' && op !== 'health' && host.controls === false && !(op === 'control' && raw[1] === 'agents'))
        throw new Error('CAPABILITY_UNSUPPORTED')
    }
    const settingsRead = op === 'preferences' && ['creation','budget','foundation'].includes(raw[1].op)
    if (bound && host.readOnly && !settingsRead && !['health','engines','projects','sessions','search','control','inventory','automation','resource','resources','readVersion'].includes(op))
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
          original.unavailable(host.scope, denied ? 'authorization' : 'discovery')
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
register('localProject', z.tuple([key.trim().min(1).max(100)]), async ({ win, hub }, name) => {
  const project = await desktop().project(win, name)
  if (project) broadcast({ kind: 'inventoryChanged', scope: hub.source.host.scope })
  return project
})
register('copy', z.tuple([z.string().min(1).max(1000000)]), (_, text) => clipboard.writeText(text))
register('boot', z.tuple([]), ({ key, label, hub }) => ({ host: key ? directory.resolve(scopeOf(key), true).source.host : hub.source.host,
  floating: key, label, platform: process.platform }))
register('account', z.tuple([accountAction]), async ({ win }, action) => {
  account ??= cloudAccount(win, testing, { home, partition: uiPartition, overlay: windowOverlay })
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
register('projects', z.tuple([cursor, z.uuid().optional()]), ({ hub }, c) => hub.source.projects(c))
register('sessions', z.tuple([cursor, z.boolean(), z.uuid().optional()]), ({ hub }, c, archived) => hub.source.sessions(c, archived))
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
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('metadata'), id, expectedRevision: revision, title, summary }),
  pin.extend({ action: z.enum(['keep','unkeep']), expectedRevision: revision }),
  pin.extend({ action: z.literal('publish'), expectedRevision: revision, content })
])
register('schedule', z.tuple([z.uuid(), z.strictObject({ sessionId: id, text: z.string().trim().min(1).max(16000),
  requestId: request, runAt: z.iso.datetime(), intervalSeconds: z.int().min(60).max(31536000).optional(),
  expiresAt: z.iso.datetime().optional() }).refine(d => Date.parse(d.runAt) > Date.now() &&
    (!d.expiresAt || Date.parse(d.expiresAt) > Date.parse(d.runAt)))]),
  (_, scope, input) => manager(scope).schedule(scope, input))
register('automation', z.tuple([z.uuid(), id]), ({ hub }, _scope, k) => hub.source.management.automation(k))
register('automationAction', z.tuple([z.uuid(), z.strictObject({ id, logicalSessionId: id, expectedResourceVersion: revision,
  action: z.enum(['run','resume','cancel']), confirmed: z.literal(true) })]), (_, scope, input) => manager(scope).automationAction(scope, input))
register('inventory', z.tuple([z.uuid(), id]), ({ hub }, _scope, k) => hub.source.management.inventory(k))
register('syncTree', z.tuple([z.uuid(), z.strictObject({ repository: id, tree: id, branch: key, head: key, confirmed: z.literal(true) })]),
  (_, scope, input) => manager(scope).syncTree(scope, input))
register('resources', z.tuple([z.uuid(), z.string().max(256), z.enum(['all','draft','approved','delivered','kept']), cursor]),
  ({ hub }, _scope, q, filter, c) => hub.source.management.resources(q, filter, c))
register('resource', z.tuple([z.uuid(), id]), ({ hub }, _scope, k) => hub.source.management.resource(k))
register('exportVersion', z.tuple([z.uuid(), id, version, revision, z.enum(['save', 'open'])]), async ({ hub, win }, scope, key, number, expected, intent) => {
  if (!(hub.source instanceof Remote)) throw new Error('CAPABILITY_UNSUPPORTED')
  const current = hub.source.management
  const assertCurrent = () => {
    if (win.isDestroyed() || manager(scope) !== current) throw new Error('TARGET_CHANGED')
  }
  assertCurrent()
  const { resource, versions } = await current.resource(key)
  const selected = versions.find(entry => entry.version === number)
  if (resource.revision !== expected || !selected || !resource.capabilities.includes('export')) throw new Error('TARGET_CHANGED')
  assertCurrent()
  const opening = intent === 'open'
  const suffixes = documentSuffixes(selected.mimeType)
  if (opening && !suffixes) throw new Error('CAPABILITY_UNSUPPORTED')
  const title = resource.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[ .]+$/, '') || 'Artifact'
  const defaultPath = suffixes && !canOpenDocument(title, selected.mimeType) ? title + '.' + suffixes[0] : title
  const choice = await dialog.showSaveDialog(win, { title: opening ? '保存并打开' : '导出此版本', defaultPath })
  if (choice.canceled || !choice.filePath) return 'canceled' as const
  assertCurrent()
  await saveResource(choice.filePath, selected, (offset, hash) => current.exportChunk(key, expected, number, offset, hash), assertCurrent)
  if (!opening) return 'saved' as const
  try {
    assertCurrent()
    if (canOpenDocument(choice.filePath, selected.mimeType) && !await shell.openPath(choice.filePath)) return 'opened' as const
  } catch { /* The user still owns the successfully saved copy. */ }
  return 'openFailed' as const
})
register('readVersion', z.tuple([z.uuid(), pin, revision, request]), ({ hub }, _scope, p, offset, req) => hub.source.management.readVersion(p, offset, req))
register('editResource', z.tuple([z.uuid(), change]), (_, scope, input) => manager(scope).editResource(scope, input))
register('addResource', z.tuple([z.uuid(), z.strictObject({ projectId: id, title, summary, content, requestId: request })]),
  (_, scope, draft) => manager(scope).addResource(scope, draft))
register('preferences', z.tuple([z.uuid(), preferenceAction]), ({ hub }, scope, action) => {
  if (!(hub.source instanceof Remote)) throw Error('CAPABILITY_UNSUPPORTED')
  return hub.source.preferences(scope, action)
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
    return { controls: !!h.controls, automationDetails: !!h.automationDetails, automationCreation: !!h.automationCreation,
      worktrees: !!h.worktrees, resources: !!h.resources, chat: h.chat, tasks: h.tasks }
  }
  return source.management.health()
})
register('cancelPair', z.tuple([]), () => {
  pending?.connection.close()
  pending = undefined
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
  if (!name || /[<>:"|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$/u.test(name)) throw new Error('INVALID_INPUT')
  const { bytes, mime } = await hub.source.sessionFile(k, input)
  assertCurrent()
  const opening = canOpenDocument(name, mime)
  if (!opening && mime === 'text/plain' && bytes.length <= 512 * 1024)
    return { status: 'text' as const, content: bytes.toString('utf8') }
  const choice = await dialog.showSaveDialog(win, { title: opening ? '保存并打开' : '保存副本', defaultPath: name })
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
register('windowAction', z.tuple([z.enum(['close','minimize','maximize','pin'])]), ({ win, key }, which) => {
  if (which === 'close') win.close()
  if (which === 'minimize') win.minimize()
  if (which === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
  if (which === 'pin' && key) win.setAlwaysOnTop(!win.isAlwaysOnTop())
  return !win.isDestroyed() && win.isAlwaysOnTop()
})
register('theme', z.tuple([z.enum(['system','dark','light'])]), (_, theme) => {
  nativeTheme.themeSource = theme
  broadcast({ kind: 'theme', theme })
})
let importing = false
register('pair', z.tuple([]), async ({ win, hub }) => {
  if (importing || pending || !hub.source.host.demo) throw new Error('TARGET_CHANGED')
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
  switchHost(remote)
})
register('disconnect', z.tuple([]), () => {
  if (local) throw Error('DENIED')
  pending?.connection.close()
  pending = undefined
  switchHost(new Preview())
})

if (local && !app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(async () => {
  if (local) {
    app.on('second-instance', () => { if (directory) openWindow(null) })
    try {
      const connection = await local.start(() => {
        dialog.showErrorBox('Corptie 本机后端已退出', '请重新启动应用。未确认的消息不会自动重发。')
        app.quit()
      })
      directory = makeDirectory(await Remote.create(connection))
    } catch (error) {
      local.close()
      const reason = error instanceof Error ? error.message : ''
      dialog.showErrorBox('无法启动 Corptie', reason === 'DESKTOP_PERMISSION'
        ? '请在登录桌面用普通权限打开，并检查本机数据目录权限。'
        : reason === 'BUILD_MISMATCH' ? '客户端与后端版本不一致，请重新安装完整安装包。'
        : '请检查是否有其他后端占用端口或数据目录。错误代码 ' +
          (/^[A-Z_]{3,64}$/.test(reason) ? reason : 'START_FAILED'))
      app.quit()
      return
    }
  } else directory = makeDirectory(new Preview(testing))
  if (!app.isPackaged && !testing) app.dock?.setIcon(windowIcon)
  if (process.platform === 'win32') nativeTheme.on('updated', () => {
    for (const { win } of windows.values()) if (!win.isDestroyed()) win.setTitleBarOverlay(windowOverlay())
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
  openWindow(null)
  app.on('activate', () => openWindow(null))
})
app.on('before-quit', () => { directory?.close(); pending?.connection.close(); local?.close() })
app.on('window-all-closed', () => app.quit())

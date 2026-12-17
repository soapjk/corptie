import { app, BrowserWindow, clipboard, ipcMain, nativeTheme, protocol, session, screen } from 'electron'
import { readFile } from 'node:fs/promises'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { id } from '../client/session'
import type { Boot, Desktop, Event } from '../bridge/api'
import { Connection, decodeInvite } from './connection'
import { Preview } from './preview'
import { Remote } from './remote'
import { fitBounds, WindowBounds } from './bounds'
import { Hub } from './hub'
import type { Source } from './host'

const home = 'corptie-ui://desktop/'
const testing = !app.isPackaged && process.env.CORPTIE_DESKTOP_TEST === '1'
app.setName('Corptie Desktop')
const userData = testing ? mkdtempSync(join(app.getPath('temp'), 'corptie-ui-test-'))
  : join(app.getPath('appData'), 'Corptie Desktop Preview')
mkdirSync(userData, { recursive: true, mode: 0o700 })
app.setPath('userData', userData)
const placement = new WindowBounds(join(userData, 'window-positions.json'))
protocol.registerSchemesAsPrivileged([{ scheme: 'corptie-ui', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Corptie</title><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:; font-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'"
const windowIcon = join(__dirname, 'ui', 'icon.png')
const windows = new Map<number, { win: BrowserWindow; key: string | null; label?: Boot['label'] }>()
const microphones = new Map<number, { id: string; expires: number }>()
let pending: { connection: Connection; confirm: () => Promise<void> } | undefined
function post(to: number, message: Event) {
  const w = windows.get(to)?.win
  if (w && !w.isDestroyed()) w.webContents.send('desktop:event', message)
}
function broadcast(event: Event) { for (const to of windows.keys()) post(to, event) }
function hubFor(source: Source) {
  return new Hub(source, (to, value) => post(to, { kind: 'feed', value, scope: source.host.scope }))
}
let hub = hubFor(new Preview(testing))
function switchHost(source: Source) {
  for (const { key, win } of windows.values()) if (key) win.destroy()
  microphones.clear()
  placement.clearSessions()
  hub.close()
  hub = hubFor(source)
  broadcast({ kind: 'host', host: source.host })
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
    show: false, frame: false, autoHideMenuBar: true, title: 'Corptie', icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, webviewTag: false, devTools: !app.isPackaged,
      partition: 'corptie-preview', spellcheck: false, backgroundThrottling: !testing
    }
  })
  const contents = win.webContents
  const reader = contents.id
  windows.set(reader, { win, key, label })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', e => e.preventDefault())
  contents.on('will-attach-webview', e => e.preventDefault())
  contents.on('render-process-gone', () => hub.release(reader))
  contents.on('did-start-loading', () => hub.release(reader))
  win.on('close', () => placement.remember(key, win.getNormalBounds()))
  win.once('closed', () => { windows.delete(reader); microphones.delete(reader); hub.release(reader) })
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
  model: key.max(200).optional(), priority: key.optional(), requestId: request })
type Context = { reader: number; label?: Boot['label']; win: BrowserWindow; key: string | null }
type Operation = Exclude<keyof Desktop, 'onEvent'>
function register<K extends Operation>(op: K, schema: z.ZodType<Parameters<Desktop[K]>>,
  run: (ctx: Context, ...args: Parameters<Desktop[K]>) => ReturnType<Desktop[K]> | Awaited<ReturnType<Desktop[K]>>) {
  ipcMain.handle('desktop:' + op, async (event, ...raw) => {
    const reader = event.sender.id
    const target = windows.get(reader)
    const frame = event.senderFrame
    if (!target || !frame || frame !== event.sender.mainFrame || frame.url !== home) throw new Error('DENIED')
    if (target.key && !['boot', 'copy', 'subscribe', 'unsubscribe', 'command', 'media', 'usage', 'abilities', 'prepareVoice', 'composer', 'quick', 'history', 'receipt', 'windowAction'].includes(op))
      throw new Error('DENIED')
    const args = schema.safeParse(raw)
    if (!args.success) throw new Error('INVALID_INPUT')
    if (target.key && op !== 'boot' && op !== 'copy' && op !== 'windowAction' && args.data[0] !== target.key) throw new Error('DENIED')
    const original = hub
    try {
      const result = await run({ reader, ...target }, ...args.data)
      if (hub !== original && op !== 'connect' && op !== 'disconnect') throw new Error('TARGET_CHANGED')
      return result
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (hub === original && code === 'AUTH_REQUIRED') switchHost(new Preview())
      // Never forward an upstream error payload, request headers, or validation inputs.
      throw new Error(/^[A-Z_]{3,64}$/.test(code) ? code : 'CONNECTION_FAILED')
    }
  })
}
register('copy', z.tuple([z.string().min(1).max(1000000)]), (_, text) => clipboard.writeText(text))
register('boot', z.tuple([]), ({ key, label }) => ({ host: hub.source.host, floating: key, label, platform: process.platform }))
register('projects', z.tuple([cursor]), (_, c) => hub.source.projects(c))
register('sessions', z.tuple([cursor, z.boolean()]), (_, c, archived) => hub.source.sessions(c, archived))
register('search', z.tuple([key.max(200), cursor]), (_, q, c) => hub.source.search(q, c))
register('control', z.tuple([z.enum(['automations','repositories','agents','skills']), cursor]), (_, kind, c) => hub.source.control(kind, c))
function manager(scope: string) {
  if (hub.source.host.scope !== scope) throw new Error('TARGET_CHANGED')
  return hub.source.management
}
const version = z.int().positive()
const revision = z.int().nonnegative()
const hash = z.string().min(1).max(160)
const title = z.string().trim().min(1).max(512)
const summary = z.string().max(1000)
const content = z.string().min(1).max(131072).refine(s => Buffer.byteLength(s) <= 131072)
const pin = z.strictObject({ id, version, hash })
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('metadata'), id, expectedRevision: revision, title, summary }),
  pin.extend({ action: z.enum(['keep','unkeep']), expectedRevision: revision }),
  pin.extend({ action: z.literal('publish'), expectedRevision: revision, content })
])
register('schedule', z.tuple([id, z.strictObject({ sessionId: id, text: z.string().trim().min(1).max(16000),
  requestId: request, runAt: z.iso.datetime(), intervalSeconds: z.int().min(60).max(31536000).optional(),
  expiresAt: z.iso.datetime().optional() }).refine(d => Date.parse(d.runAt) > Date.now() &&
    (!d.expiresAt || Date.parse(d.expiresAt) > Date.parse(d.runAt)))]),
  (_, scope, input) => manager(scope).schedule(scope, input))
register('automation', z.tuple([id]), (_, k) => hub.source.management.automation(k))
register('automationAction', z.tuple([id, z.strictObject({ id, logicalSessionId: id, expectedResourceVersion: revision,
  action: z.enum(['run','resume','cancel']), confirmed: z.literal(true) })]), (_, scope, input) => manager(scope).automationAction(scope, input))
register('inventory', z.tuple([id]), (_, k) => hub.source.management.inventory(k))
register('syncTree', z.tuple([id, z.strictObject({ repository: id, tree: id, branch: key, head: key, confirmed: z.literal(true) })]),
  (_, scope, input) => manager(scope).syncTree(scope, input))
register('resources', z.tuple([z.string().max(256), z.enum(['all','draft','approved','delivered','kept']), cursor]),
  (_, q, filter, c) => hub.source.management.resources(q, filter, c))
register('resource', z.tuple([id]), (_, k) => hub.source.management.resource(k))
register('readVersion', z.tuple([pin, revision, request]), (_, p, offset, req) => hub.source.management.readVersion(p, offset, req))
register('editResource', z.tuple([id, change]), (_, scope, input) => manager(scope).editResource(scope, input))
register('addResource', z.tuple([id, z.strictObject({ projectId: id, title, summary, content, requestId: request })]),
  (_, scope, draft) => manager(scope).addResource(scope, draft))
register('engines', z.tuple([]), () => hub.source.management.engines())
register('health', z.tuple([]), () => hub.source.management.health())
register('cancelPair', z.tuple([]), () => {
  pending?.connection.close()
  pending = undefined
})
register('catalog', z.tuple([id.nullable(), id.optional()]), (_, k, provider) => hub.source.catalog(k, provider))
register('create', z.tuple([create]), async (_, input) => {
  const source = hub.source
  const sessionId = await source.create(input)
  if (hub.source === source) broadcast({ kind: 'refresh' })
  return sessionId
})
register('subscribe', z.tuple([id]), (ctx, k) => hub.watch(ctx.reader, k))
register('unsubscribe', z.tuple([id]), (ctx, k) => hub.unwatch(ctx.reader, k))
register('history', z.tuple([id, id, z.boolean()]), (ctx, k, anchor, around) => {
  hub.channel(ctx.reader, k)
  return hub.source.history(k, anchor, around)
})
register('quick', z.tuple([id]), (ctx, k) => { hub.channel(ctx.reader, k); return hub.source.quick(k) })
const modelChange = z.strictObject({
  field: z.enum(['model', 'reasoningLevel', 'serviceTier']),
  value: z.string().trim().min(1).max(256), revision: z.string().regex(/^[a-f0-9]{64}$/)
})
register('composer', z.tuple([id, modelChange.nullable()]), (ctx, k, change) =>
  hub.channel(ctx.reader, k).composer(k, change))
register('command', z.tuple([id, command]), (ctx, k, cmd) => hub.channel(ctx.reader, k).command(k, cmd))
register('initialPermissions', z.tuple([id, z.enum(['read-only','workspace-write','danger-full-access'])]),
  (_, k, sandbox) => hub.source.initialPermissions(k, sandbox))
register('changeSession', z.tuple([id, z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rename'), title: z.string().trim().min(1).max(512) }),
  z.strictObject({ action: z.literal('archive'), archived: z.boolean() })
])]), async (_, k, change) => {
  const source = hub.source
  await source.changeSession(k, change)
  if (source !== hub.source) throw new Error('TARGET_CHANGED')
  for (const [reader, w] of windows) {
    if (w.key !== k) continue
    if (change.action === 'rename' && w.label) {
      w.label.title = change.title
      post(reader, { kind: 'renamed', id: k, title: change.title })
    } else if (change.action === 'archive' && change.archived) w.win.close()
  }
})
register('inspect', z.tuple([id]), (ctx, k) => { hub.channel(ctx.reader, k); return hub.source.inspect(k) })
register('files', z.tuple([id, z.int().nonnegative()]), (ctx, k, n) => { hub.channel(ctx.reader, k); return hub.source.files(k, n) })
register('usage', z.tuple([id]), (ctx, k) => { hub.channel(ctx.reader, k); return hub.source.usage(k) })
register('abilities', z.tuple([id]), (ctx, k) => { hub.channel(ctx.reader, k); return hub.source.abilities(k) })
register('prepareVoice', z.tuple([id]), async (ctx, k) => {
  const reader = hub.channel(ctx.reader, k)
  if (testing || !ctx.win.isFocused() || !reader.snapshot().actions.audio) throw new Error('CAPABILITY_UNSUPPORTED')
  const settings = await reader.composer(k, null)
  if (!settings.audioInput || !settings.current.model) throw new Error('MODEL_AUDIO_UNAVAILABLE')
  if (!ctx.win.isFocused() || hub.channel(ctx.reader, k) !== reader) throw new Error('TARGET_CHANGED')
  microphones.set(ctx.reader, { id: k, expires: Date.now() + 5000 })
  return settings.current.model
})
register('media', z.tuple([id, id, z.enum(['preview','image','audio']), z.int().min(0).max(7)]),
  async (ctx, k, item, kind, index) => {
    const reader = hub.channel(ctx.reader, k)
    const media = await reader.media(k, item, kind, index)
    if (hub.channel(ctx.reader, k) !== reader) throw new Error('TARGET_CHANGED')
    return media
  })
register('receipt', z.tuple([id, request]), (ctx, k, req) => {
  hub.channel(ctx.reader, k)
  return hub.source.receipt(k, req)
})
register('float', z.tuple([id, z.string().max(1024), key, z.string().max(512)]), (ctx, k, title, name, project) => {
  hub.channel(ctx.reader, k)
  const source = hub.source
  const icon = source instanceof Remote ? source.icon(project) : project === 'corptie' ? '/icon.png' : undefined
  openWindow(k, { title, project: { id: project, name, icon } })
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
register('pair', z.tuple([z.string().max(2048)]), async (_, value) => {
  const { invite, origin, tls } = decodeInvite(value)
  pending?.connection.close()
  pending = undefined
  const connection = new Connection(origin, tls)
  try { pending = { connection, confirm: await connection.claim(invite) } }
  catch (e) { connection.close(); throw e }
  return new URL(origin).host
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
  pending?.connection.close()
  pending = undefined
  switchHost(new Preview())
})

app.whenReady().then(() => {
  if (!app.isPackaged && !testing) app.dock?.setIcon(windowIcon)
  const profile = session.fromPartition('corptie-preview')
  // No persistent grant. Only the focused app frame can consume its own
  // short-lived, one-use audio permission after a model capability check.
  const canRecord = (contents: Electron.WebContents | null) => {
    if (!contents || contents.getURL() !== home || !contents.isFocused()) return false
    const permit = microphones.get(contents.id)
    if (!permit || permit.expires < Date.now()) return false
    try { return hub.channel(contents.id, permit.id).snapshot().actions.audio === true }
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
    if (req.url === home) return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy } })
    const file = req.url.slice(home.length)
    const source = hub.source
    // Only service image requests for advertised projects on the current paired host.
    const prefix = home + 'avatar/' + source.host.scope + '/'
    if (source instanceof Remote && req.method === 'GET' && req.url.startsWith(prefix)) {
      try {
        const key = id.parse(decodeURIComponent(req.url.slice(prefix.length)))
        const { bytes, mime } = await source.avatar(key)
        if (hub.source !== source) throw new Error('TARGET_CHANGED')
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
app.on('before-quit', () => { hub.close(); pending?.connection.close() })
app.on('window-all-closed', () => app.quit())

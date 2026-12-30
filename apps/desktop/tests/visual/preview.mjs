// Render the existing React entry in an isolated browser for layout inspection.
// No Electron process, paired hosts, user data, account login or live network.
import { build } from 'vite'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Preview } from '../../src/main/preview.ts'
import { Hub } from '../../src/main/hub.ts'
import { rawID, scoped } from '../../src/bridge/devices.ts'

const origin = 'http://localhost'
export async function renderer() {
  const files = new Map([['/', '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"><div id="root"></div><script src="/ui.js"></script></html>'],
    ['/icon.png', await readFile('../macos/Sources/CopetsMac/Resources/AppIcon.png')]])
  // Match the production renderer's import.meta.glob transform for device icons.
  const result = await build({
    configFile: false, publicDir: false, build: {
      write: false, target: 'chrome136', cssCodeSplit: false,
      rollupOptions: { input: 'src/renderer/index.tsx', output: { format: 'iife', inlineDynamicImports: true } }
    }
  })
  const hash = createHash('sha256')
  for (const file of result.output) {
    if (file.type === 'asset' && !file.fileName.endsWith('.css')) continue
    const contents = Buffer.from(file.type === 'chunk' ? file.code : file.source)
    files.set(file.type === 'chunk' ? '/ui.js' : '/ui.css', contents)
    hash.update(contents)
  }
  async function open(browser, { width = 1320, height = 820, dark = false, floating = false, profile = false, multi = false, twin = false, archive = false, issue, login = false, tokenUsage, conversation, windowsHost = false, otherProjectHost = false, timingTest = false } = {}) {
    const p = await browser.newPage({viewport:{width,height}, locale:'zh-CN', timezoneId:'Asia/Shanghai',
      colorScheme:dark ? 'dark' : 'light', reducedMotion:'reduce', serviceWorkers:'block'})
    p.setDefaultTimeout(3500)
    await p.route('**/*', route => {
      const url = new URL(route.request().url())
      if (login && url.pathname === '/login') url.pathname = '/'
      if (url.origin !== origin || !files.has(url.pathname)) return route.abort()
      const contentType = {'/':'text/html','/ui.css':'text/css','/ui.js':'text/javascript','/icon.png':'image/png'}[url.pathname]
      return route.fulfill({body:files.get(url.pathname), contentType})
    })
    if (login) {
      const errors = []
      p.on('pageerror', err => errors.push(err.message))
      await p.addInitScript(() => {
        window.cloudLogin = { submit: async ({ op, email }) => {
          if (op === 'login') return email === 'verify@example.test' ? 'unverified' : 'invalidCredentials'
          return op === 'recover' ? 'resetSent' : 'verificationSent'
        } }
      })
      await p.goto(origin + '/login', { waitUntil: 'domcontentloaded', timeout: 15000 })
      await p.locator('.cloud-login').waitFor()
      return { p, errors }
    }
    const source = new Preview(true)
    if (archive) await source.changeSession('corptie-3',{action:'archive',archived:true})
    const hub = new Hub(source, () => {})
    p.on('close', () => hub.close())
    const host = windowsHost ? {...source.host,name:'本机测试设备',demo:false,local:true,controls:true,
      messages:true,automationOptions:timingTest,localCollaboration:true,inspectorWrite:true,projectManagement:true,sessionCleanup:true} : tokenUsage ? { ...source.host, name:'示例设备', demo:false } : source.host
    const devices = [{ ...host, id: 'preview', kind: tokenUsage || windowsHost ? 'direct' : 'demo' }]
    if (otherProjectHost) devices.push({...host,id:'remote',scope:'second',name:'远端测试主机',kind:'direct',
      local:false,projectCreation:true,localCollaboration:false,sessionCleanup:false})
    if (twin) devices.push({ ...host, id:'second', scope:'second', name:'另一台开发机', kind:'workspace', controls:true })
    if (multi) devices.push(
      { name:'测试共享设备', id:'shared', scope:'shared', kind:'projects', online:true, readOnly:true, search:false },
      { name:'测试离线设备', id:'offline', scope:'offline', kind:'workspace', online:false })
    const directory = { devices, selection:null }
    const account = { revision:'fixture', devices:[], issue }
    if (profile) {
      account.profile = { email:'preview@example.invalid', name:'测试账号 · 设计预览', verified:true, createdAt:'2026-01-01T12:00:00Z', picture:'' }
      account.devices = ['mac','mobile','mobile'].map((kind,i) => ({id:'sample-' + i, kind,
        formFactor:[undefined,'phone','tablet'][i], displayName:['测试电脑','测试手机','测试平板'][i],
        createdAt:'2026-01-01T12:00:00Z', lastSeenAt:'2026-01-01T12:00:00Z'}))
    }
    let language = 'zh-CN'
    const view = {
      language: value => (language = value ?? language),
      windowsUpdate: () => ({ state:'unconfigured' }),
      boot: () => ({ host, platform:'win32', floating:floating ? scoped(host.scope,'corptie-0') : null,
        label:{title:'桌面工作台布局',project:{id:scoped(host.scope,'corptie'),name:'Corptie'}} }),
      directory: () => directory,
      selectDevices: (_,selection) => { directory.selection = selection; return directory },
      account: ({op}) => { if (op !== 'restore') throw Error('NOT_SUPPORTED'); return account },
      projects: (cursor,scope) => scope === 'shared' ? { items:[{ id:'sample', name:'只读项目示例', canCreate:false }], nextCursor:null } : source.projects(cursor),
      sessions: (cursor,archived,scope) => scope === 'shared' ? {items:[],nextCursor:null} : source.sessions(cursor,archived),
      subscribe: async id => ({ ...await hub.watch(1,rawID(id)), ...conversation, sessionId:id }),
      unsubscribe: id => hub.unwatch(1,rawID(id)),
      composer: id => hub.channel(1,rawID(id)).composer(rawID(id),null),
      theme: () => {}, acknowledge: () => {}, floatingState: () => false, preferences: () => ({})
    }
    if (windowsHost) {
      const {windowsFixture} = await import('./windowsFixture.mjs')
      Object.assign(view,windowsFixture(host))
    }
    if (tokenUsage) view.tokenUsage = tokenUsage
    view.control = (scope, ...args) => {
      if (!devices.some(d => d.scope === scope)) throw Error('TARGET_CHANGED')
      return source.control(...args)
    }
    for (const name of ['search','catalog']) view[name] = source[name].bind(source)
    for (const name of ['quick','usage','inspect','history','abilities','files']) view[name] = (id,...args) => source[name](rawID(id),...args)
    view.engines = source.management.engines.bind(source.management)
    for (const name of ['automation','inventory','resources','resource','readVersion','health'])
      view[name] = async (scope,...args) => {
        if (!devices.some(d => d.scope === scope)) throw Error('TARGET_CHANGED')
        const value = await source.management[name](...args)
        if (scope === 'second' && name === 'resource') return { ...value, resource:{ ...value.resource, title:'第二台 · ' + value.resource.title } }
        return value
      }
    if (timingTest) {
      view.schedule = async (scope,input)=>{
        if (scope !== host.scope || input.timezone !== 'America/New_York' || input.runAt !== '2030-03-10T08:30:00.000Z' ||
            input.expiresAt !== '2030-03-11T08:30:00.000Z') throw Error('INCORRECT_SCHEDULE')
        await source.management.schedule(scope,input)
        const task = await source.management.automation('scheduled:'+input.requestId)
        Object.assign(task,{timezone:input.timezone,canEdit:true,missedPolicy:'skip'})
      }
      view.automationAction = async (scope,input)=>{
        const task = await source.management.automation(input.id)
        if (scope !== host.scope || input.action !== 'edit' || task.resourceVersion !== input.expectedResourceVersion ||
            input.edit?.timezone !== 'Asia/Shanghai' || input.edit.runAt !== '2030-03-09T20:30:00.000Z' ||
            input.edit.expiresAt !== '2030-03-10T20:30:00.000Z') throw Error('INCORRECT_EDIT')
        Object.assign(task,{...input.edit,nextRunAt:input.edit.runAt,resourceVersion:task.resourceVersion+1})
        return 'active'
      }
    }
    await p.exposeFunction('previewRead', (name,args) => {
      if (!Object.hasOwn(view,name)) throw Error('NOT_SUPPORTED')
      return view[name](...args)
    })
    await p.addInitScript(names => {
      window.desktop = Object.fromEntries(names.map(name => [name, (...args) => window.previewRead(name,args)]))
      window.desktop.onEvent = () => () => {}
    }, Object.keys(view))
    const errors = []
    p.on('pageerror', err => errors.push(err.message))
    await p.goto(origin, { waitUntil:'domcontentloaded', timeout:15000 })
    await p.locator('.composer').waitFor().catch(err => { throw Error(errors.join(', ') || err.message) })
    return { p, errors }
  }
  return { open, version:hash.digest('hex').slice(0,12) }
}

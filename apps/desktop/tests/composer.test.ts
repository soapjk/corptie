import { composerRoute, modelRequest } from '../src/main/composer'
import { reasoningWheel } from '../src/renderer/features/conversation/reasoningWheel'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'
import { checkChange, settingsFor } from '../src/main/composer'
import { Stream } from '../src/main/stream'
import { Preview } from '../src/main/preview'
import { Hub } from '../src/main/hub'
import { actions } from '../src/client/session'
import type { Update } from '../src/bridge/api'

test('draft presence is scoped to one device and sends no text or attachments to the main process', async t => {
  const {seedDraft, clearDrafts, readDraft, switchDraft} = await import('../src/renderer/features/conversation/composerDrafts')
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const reports: unknown[][] = []
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{
    desktop:{draftState:async (...args:unknown[]) => { reports.push(args) }}
  }})
  t.after(() => {
    clearDrafts()
    if (previous) Object.defineProperty(globalThis,'window',previous)
    else Reflect.deleteProperty(globalThis,'window')
  })
  const a = crypto.randomUUID(), b = crypto.randomUUID()
  const first = a + '/same', second = b + '/same'
  const send = {created:true,sendFirst:true,follow:true}
  assert.equal(seedDraft(first,'',[],send),'empty')
  assert.equal(seedDraft(first,'private text',[],send),'send')
  const image = new File(['private bytes'],'private.png')
  assert.equal(seedDraft(first,'replacement',[image],send),'conflict')
  assert.equal(readDraft(first).text,'private text')
  switchDraft(first)
  assert.equal(readDraft(first).text,'replacement')
  assert.equal(readDraft(first).files[0],image)
  switchDraft(first)
  assert.equal(readDraft(first).text,'private text')
  assert.equal(readDraft(first).files.length,0)
  assert.equal(seedDraft(second,'',[image],{...send,created:false}),'draft')
  clearDrafts(a)
  switchDraft(first)
  assert.equal(readDraft(first).text,'')
  assert.equal(readDraft(first).waiting,undefined)
  assert.equal(seedDraft(second,'replacement',[],{...send,created:false}),'conflict')
  assert.equal(seedDraft(first,'new draft',[],{...send,sendFirst:false}),'draft')
  const third = b + '/elsewhere'
  assert.equal(seedDraft(third,'held',[],{...send,follow:false}),'draft')
  assert.deepEqual(reports,[[first,true],[second,true],[first,true],[third,true]])
})

test('a second discussion draft survives a pending receipt and is never queued for automatic delivery', async t => {
  const {seedDraft, clearDrafts, readDraft, switchDraft, finishDraft, save} = await import('../src/renderer/features/conversation/composerDrafts')
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const states: boolean[] = []
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{
    desktop:{draftState:async (_:string, present:boolean) => { states.push(present) }}
  }})
  t.after(() => {
    clearDrafts()
    if (previous) Object.defineProperty(globalThis,'window',previous)
    else Reflect.deleteProperty(globalThis,'window')
  })
  const key = crypto.randomUUID() + '/discussion'
  save(key,{text:'first',files:[],mentions:[],request:'sending'})
  assert.equal(seedDraft(key,'second',[],{created:false,sendFirst:true,follow:true}),'conflict')
  switchDraft(key)
  assert.equal(readDraft(key).text,'first')
  assert.equal(finishDraft(key,'different',true),false)
  assert.equal(finishDraft(key,'sending',false),true)
  assert.equal(readDraft(key).text,'first')
  save(key,{...readDraft(key),request:'explicit'})
  assert.equal(finishDraft(key,'explicit',true),true)
  assert.equal(readDraft(key).text,'')
  assert.deepEqual(states,[true])
  switchDraft(key)
  assert.equal(readDraft(key).text,'second')
  assert.equal(readDraft(key).request,undefined)
  save(key,{...readDraft(key),text:''})
  assert.deepEqual(states,[true,false])
})

const allowed = { available: true }
const catalog = {
  sessionId: 's', schemaVersion: 1, modelCatalogScope: 'private-scope', privateDiagnostics: 'private-diagnostic',
  currentModel: 'provider/alpha', currentReasoningLevel: 'high', currentServiceTier: null,
  models: [
    { id: 'provider/alpha', name: 'A', reasoningLevels: ['low', 'high'],
      serviceTiers: [{ id: 'priority', name: 'Fast', diagnostic: 'private-data' }] },
    { id: 'beta', name: 'B', reasoningLevels: ['extra'] }
  ], switchModel: allowed, switchReasoning: allowed, switchServiceTier: allowed
}

test('composer filters device metadata and limits choices to the active model', () => {
  const s = settingsFor('s',catalog)
  assert.equal(JSON.stringify(s).includes('private'),false)
  assert.deepEqual(s.levels,['low','high'])
  assert.deepEqual(s.tiers.map(t => t.id),['default','priority'])
  const { revision } = s
  checkChange(s, {field:'model', value:'beta', revision})
  checkChange(s, {field:'serviceTier', value:'priority', revision})
  assert.throws(() => checkChange(s, {field:'serviceTier', value:'fast', revision}), /INVALID_CONFIGURATION/)
  assert.throws(() => checkChange(s, {field:'reasoningLevel', value:'extra', revision}), /INVALID_CONFIGURATION/)
  assert.throws(() => settingsFor('other',catalog), /TARGET_CHANGED/)
  assert.throws(() => settingsFor('s',{...catalog, schemaVersion:2}), /INVALID_CONFIGURATION/)
  const moved = settingsFor('s',{...catalog, modelCatalogScope:'another-scope'})
  assert.throws(() => checkChange(moved, {field:'model',value:'beta',revision}), /CONFIGURATION_CHANGED/)
})

test('unsupported controls are read-only and Fast can be disabled after a catalog change', () => {
  assert.equal(actions({send:allowed, stop:allowed}).composer, false)
  const s = settingsFor('s',{...catalog, currentModel:'beta', currentServiceTier:'priority',
    switchModel:{available:false,reason:'SESSION_BUSY'}, switchReasoning:undefined})
  const {revision} = s
  checkChange(s, {field:'serviceTier', value:'default', revision})
  assert.throws(() => checkChange(s,{field:'model', value:'provider/alpha', revision}), /SESSION_BUSY/)
  assert.throws(() => checkChange(s,{field:'reasoningLevel', value:'extra', revision}), /CAPABILITY_UNSUPPORTED/)
  assert.deepEqual(s.tiers.map(t => t.id), ['default'])
})

test('an old subscription cannot deliver late events after two windows reconnect to the same session', async () => {
  const source = new Preview()
  const open = source.open.bind(source)
  const callbacks: ((update: Update) => void)[] = []
  source.open = (key, emit) => { callbacks.push(emit); return open(key,emit) }
  const readers: number[] = []
  const hub = new Hub(source, reader => readers.push(reader))
  const id = 'corptie-0'
  const watch = () => Promise.all([hub.watch(1,id),hub.watch(2,id)])
  const [feed] = await watch()
  hub.releaseAll()
  await watch()
  const event = {...feed,removed:[]}
  callbacks[0](event)
  assert.deepEqual(readers,[])
  callbacks[1](event)
  assert.deepEqual(readers,[1,2])
  hub.close()
})

test('two windows share a setting, preserve it on reopen and cannot write from a stale selection', async () => {
  const events: [number,Update][] = []
  const hub = new Hub(new Preview(), (reader,event) => events.push([reader,event]))
  const id = 'corptie-0'
  await Promise.all([hub.watch(1,id), hub.watch(2,id)])
  const a = hub.channel(1,id), b = hub.channel(2,id)
  const initial = await a.composer(id,null)
  const changed = await b.composer(id,{field:'model',value:'轻量演示',revision:initial.revision})
  assert.equal(changed.current.reasoningLevel, 'low')
  assert.deepEqual(events.map(([reader,ev]) => [reader, ev.actions.model]), [[1,'轻量演示'],[2,'轻量演示']])
  await assert.rejects(a.composer(id,{field:'reasoningLevel',value:'medium',revision:initial.revision}), /CONFIGURATION_CHANGED/)
  await assert.rejects(a.composer('chat',null), /TARGET_CHANGED/)
  hub.release(1); hub.release(2)
  assert.equal((await hub.watch(1,id)).actions.model,'轻量演示')
  assert.equal((await hub.watch(1,'chat')).actions.model,'演示模型')
  hub.close()
})

test('paired composer loads on demand, serializes writes and never replays an uncertain request', { timeout: 6500 }, async t => {
  const host = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(host,'listening')
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  host.on('connection', ws => ws.on('message', data => {
    const msg = JSON.parse(String(data))
    if (msg.type === 'hello') ws.send(JSON.stringify({type:'ready', version:1, interactionVersion:1,heartbeatMs:4000}))
    if (msg.type === 'subscribe') ws.send(JSON.stringify({type:'caughtUp',sessionId:'s',subscriptionId:msg.subscriptionId}))
  }))
  const events: Update[] = [], writes: unknown[] = []
  let reads = 0, level = 'high', lost = false
  const stream = new Stream({
    socket: async () => new WebSocket('ws://127.0.0.1:' + address.port, 'corptie.session.v1'),
    call: async (path, body) => {
      if (path === 'sessions/s/messages?limit=40') return {items:[]}
      if (path === 'sessions/s/capabilities') return {send:allowed,stop:allowed,composer:true,
        providerId:'external',currentModel:'provider/alpha',currentReasoningLevel:level}
      assert.equal(path,'sessions/s/composer')
      if (body) {
        writes.push(body)
        if (lost) throw new Error('CONNECTION_FAILED')
        level = (body as {reasoningLevel:string}).reasoningLevel
      } else reads++
      return {...catalog,currentReasoningLevel:level}
    }
  }, 's', event => events.push(event))
  t.after(() => { stream.close(); for (const client of host.clients) client.terminate(); host.close() })
  await stream.start()
  while (!stream.snapshot().live) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(reads,0)
  const first = await stream.composer('s',null)
  const input = {field:'reasoningLevel' as const, value:'low', revision:first.revision}
  const pending = stream.composer('s',input)
  await assert.rejects(stream.composer('s',input), /CONFIGURATION_BUSY/)
  const next = await pending
  assert.equal(next.current.reasoningLevel,'low')
  assert.equal(events.at(-1)?.actions.reasoningLevel, 'low')
  assert.ok(events.some(e => e.actions.configuring))
  assert.ok(!stream.snapshot().actions.configuring)
  await assert.rejects(stream.composer('s',input), /CONFIGURATION_CHANGED/)
  lost = true
  await assert.rejects(stream.composer('s',{...input,value:'high',revision:next.revision}), /CONNECTION_FAILED/)
  assert.deepEqual(writes, [{reasoningLevel:'low'},{reasoningLevel:'high'}])
  assert.equal(stream.snapshot().actions.reasoningLevel,'low')
  assert.ok(!stream.snapshot().actions.configuring)
  stream.close()
  await assert.rejects(stream.composer('s',null),/OFFLINE/)
})

test('wheel queues only the final intent, respects revision and ignores horizontal scroll', async () => {
  const settings = settingsFor('s', catalog)
  settings.levels = ['low', 'medium', 'high', 'xhigh']
  settings.current.reasoningLevel = 'medium'
  const writes: string[] = []
  const displayed: (string | undefined)[] = []
  let finish!: () => void
  const first = new Promise<void>(resolve => { finish = resolve })
  const control = reasoningWheel(async change => {
    if (!change) return settings
    assert.equal(change.field, 'reasoningLevel')
    assert.equal(change.revision, writes.length ? 'next' : settings.revision)
    writes.push(change.value)
    if (writes.length === 1) await first
    return { ...settings, revision: 'next', current: { ...settings.current, reasoningLevel: change.value } }
  }, (_, level) => displayed.push(level), error => assert.fail(String(error)))
  const tick = (deltaY: number, deltaX = 0) => control.wheel({
    deltaY, deltaX, timeStamp: 20, deltaMode: 0, preventDefault() {}
  } as WheelEvent)
  control.prepare()
  await Promise.resolve()
  tick(0, 100)
  tick(10)
  assert.deepEqual(writes, [])
  tick(15)
  assert.equal(displayed.at(-1), 'high')
  tick(100)
  tick(100)
  assert.equal(displayed.at(-1), 'xhigh')
  tick(-100)
  tick(-100)
  assert.equal(displayed.at(-1), 'medium')
  assert.deepEqual(writes, ['high'])
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, ['high', 'medium'])
  assert.equal(displayed.at(-1), 'medium')
  control.dispose()
  tick(-100)
  assert.equal(writes.length, 2)
})

test('wheel never submits blocked changes or replays input after changing session', async () => {
  const settings = settingsFor('s', catalog)
  settings.blocked.reasoningLevel = 'ACCESS_DENIED'
  for (const dispose of [true, false]) {
    const control = reasoningWheel(async change => {
      assert.equal(change, null)
      return settings
    }, () => assert.ok(!dispose), error => assert.fail(String(error)))
    control.wheel({ deltaY: 100, deltaX: 0, deltaMode: 0, timeStamp: 1, preventDefault() {} } as WheelEvent)
    if (dispose) control.dispose()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(control.busy, false)
  }
})

test('desktop model writes bind the logical owner, provider and exact session route', () => {
  const raw = {...catalog,providerId:'engine',routingVersion:7}
  const route = composerRoute('s',{...raw,logicalSessionId:'owner'})
  assert.deepEqual(route, {runtime:'s',owner:'owner',version:7,provider:'engine'})
  const change = {field:'model',value:'beta',revision:settingsFor('s',raw).revision} as const
  assert.deepEqual(modelRequest(route,raw,change),{model:'beta',expectedRoutingVersion:7})
  assert.throws(()=>modelRequest({...route,version:6},raw,change),/STALE_SESSION_ROUTE/)
  assert.throws(()=>modelRequest({...route,provider:'new'},raw,change),/STALE_SESSION_ROUTE/)
  assert.throws(()=>modelRequest(route,{...raw,routingVersion:8},change),/CONFIGURATION_CHANGED/)
  assert.throws(()=>composerRoute('different',{...raw,logicalSessionId:'owner'}),/TARGET_CHANGED/)
  assert.throws(()=>modelRequest(route,{...raw,sessionId:'moved'},change),/TARGET_CHANGED/)
})

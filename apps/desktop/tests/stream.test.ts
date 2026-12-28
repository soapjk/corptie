import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'
import { Stream } from '../src/main/stream'
import type { Update } from '../src/bridge/api'

test('loopback session.v1 handshake, stop identity, reconnect from cursor and out-of-order frames', { timeout: 9500 }, async t => {
  const host = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(host, 'listening')
  const addr = host.address()
  if (!addr || typeof addr === 'string') throw new Error('loopback')
  const sessions: { subscriptionId: string; sessionId: string; afterRevision?: string }[] = []
  let peer: WebSocket | undefined
  const send = (value: object) => peer!.send(JSON.stringify(value))
  host.on('connection', socket => {
    peer = socket
    socket.on('message', bytes => {
      const f = JSON.parse(bytes.toString())
      if (f.type === 'hello') {
        assert.equal(f.version, 1)
        send({ type: 'ready', version:1, interactionVersion:1, heartbeatMs: 5000, maxFrameBytes: 262144 })
      } else if (f.type === 'subscribe') {
        sessions.push(f)
        const route = { sessionId: f.sessionId, subscriptionId: f.subscriptionId }
        if (!f.afterRevision) send({ type: 'page', ...route, revision: '80',
          page: { execution: { activeTurnId: 'current' }, items: [] } })
        send({ type: 'caughtUp', ...route, revision: f.afterRevision ?? '80' })
      } else if (f.type === 'command') {
        assert.equal(f.params.turnId, 'current')
        assert.equal(f.operation, 'interrupt')
        send({ type: 'receipt', commandId: f.commandId, sessionId: f.sessionId, status: 'accepted' })
      }
    })
  })
  const events: Update[] = []
  const stream = new Stream({
    call: async path => path.endsWith('capabilities') ? { send: { available: true }, stop: { available: true } } : { items: [] },
    socket: async () => new WebSocket('ws://127.0.0.1:' + addr.port + '/api/session-sync', 'corptie.session.v1')
  }, 's', e => events.push(e))
  t.after(() => { stream.close(); for (const client of host.clients) client.terminate(); host.close() })
  async function until(check: () => boolean) {
    const deadline = Date.now() + 3400
    while (!check()) {
      if (Date.now() > deadline) throw new Error('Missing expected stream update')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  await stream.start()
  await until(() => stream.snapshot().live)
  assert.equal(stream.snapshot().active, 'current')
  const sub = sessions[0].subscriptionId
  const raw = { type: 'live', subscriptionId: sub, sessionId: 's', operation: {
    op: 'timeline.upsert', itemId: 'step', item: { id: 'step', type: 'toolCall', text: 'working', turnId: 'current' } } }
  send({ ...raw, sessionId: 'different' })
  send(raw)
  await until(() => events.some(e => e.items[0]?.id === 'step'))
  assert.equal(events.filter(e => e.items[0]?.id === 'step').length, 1)
  await assert.rejects(stream.command('s', { op: 'stop', turnId: 'wrong', requestId: 'stale-command' }))
  await stream.command('s', { op: 'stop', turnId: 'current', requestId: 'stop-command' })
  assert.equal(stream.snapshot().active, 'current')
  const terminal = { type: 'delta', sessionId: 's', subscriptionId: sub, baseRevision: '80', revision: '81',
    changes: [{ revision: '81', ops: [{ op: 'turn.finish', outcome: 'stopped', turnId: 'current' }] }] }
  send(terminal); send(terminal); send(raw)
  await until(() => stream.snapshot().active === null)
  assert.equal(stream.snapshot().items.length, 0)
  peer!.close()
  await until(() => sessions.length === 2 && stream.snapshot().live)
  assert.equal(sessions[1].afterRevision, '81')
  send({ ...terminal, subscriptionId: sessions[1].subscriptionId, revision: '84', baseRevision: '83' })
  await until(() => sessions.length === 3 && stream.snapshot().live)
  assert.equal(sessions[2].afterRevision, undefined)
})

test('record saves and pushes bypass projection, interrupted submission is never replayed', {timeout:10000}, async t => {
  const host = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(host,'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('loopback')
  const events: Update[] = []
  const stream = new Stream({call:async path=>path.endsWith('capabilities') ? {send:{available:true},stop:{available:false}} : {items:[]},
    socket:async()=>new WebSocket('ws://127.0.0.1:'+address.port)},'card-session',value=>events.push(value))
  t.after(()=>{stream.close();for (const client of host.clients) client.terminate();host.close()})
  const card = {messageId:'source',definitionKey:'f'.repeat(64)}
  let live = 0, sends = 0
  host.on('connection', ws=>ws.on('message',raw=>{
    const f = JSON.parse(raw.toString())
    const send = (value:object)=>ws.send(JSON.stringify(value))
    const route = {subscriptionId:f.subscriptionId,sessionId:f.sessionId}
    if (f.type === 'hello') {
      assert.equal(f.interactionVersion,1)
      send({type:'ready',version:1,interactionVersion:1,heartbeatMs:5000})
    } else if (f.type === 'subscribe') {
      live++
      send({type:'caughtUp',...route,revision:'0'})
    } else if (f.type === 'interaction.save') {
      const state = {...card,values:f.card.values,revision:'1',submittedMessageId:null}
      send({type:'interaction.state',...route,requestId:f.requestId,states:[state],canEdit:true})
      send({type:'interaction.updated',...route,state:{...state,revision:'2'}})
    } else if (f.type === 'command') {
      sends++
      assert.equal(f.params.text,undefined)
      assert.equal(f.params.interaction.values.items.i0,0)
      ws.terminate()
    }
  }))
  const until = async (ready:()=>boolean) => {
    for(let i=0;i<400;i++){ if(ready()) return;await new Promise(resolve=>setTimeout(resolve,10)) }
    throw new Error('no stream update')
  }
  await stream.start()
  await until(()=>stream.snapshot().live)
  const values = {items:{i0:0},extras:{}}
  const saved = await stream.recordInteraction('card-session',{...card,event:{kind:'save',expectedRevision:'0',values}})
  assert.equal(saved.revision,'1')
  await until(()=>events.some(e=>e.interactionState?.revision==='2'))
  assert.equal(stream.snapshot().items.length,0)
  assert.equal(sends,0)
  const lost = await stream.recordInteraction('card-session',{...card,event:{kind:'submit',commandId:crypto.randomUUID(),expectedRevision:'2',values}})
  assert.equal(lost.code,'OFFLINE')
  await until(()=>live===2 && stream.snapshot().live)
  assert.equal(sends,1)
})

test('explicit sync incompatibility stops retries and preserves the feed', {timeout: 5000}, async t => {
  const host = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(host,'listening')
  const address = host.address()
  assert(address && typeof address !== 'string')
  let opens = 0
  host.on('connection', socket => { opens++; socket.close(1002,'PROTOCOL_UNSUPPORTED') })
  let finish!: () => void
  const notified = new Promise<void>(resolve => { finish = resolve })
  const events: Update[] = []
  const stream = new Stream({
    call: async path => path.endsWith('capabilities') ? {send:{available:true},stop:{available:false}} : {items:[]},
    socket: async () => new WebSocket('ws://127.0.0.1:' + address.port)
  }, 's', event => {
    events.push(event)
    if (event.error?.includes('消息同步版本不一致')) finish()
  })
  t.after(() => { stream.close(); host.close() })
  await stream.start()
  await notified
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal(opens,1)
  assert.ok(!events.some(event => event.reset || event.error?.includes('正在重新连接')))
})

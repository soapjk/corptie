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
        send({ type: 'ready', heartbeatMs: 5000, maxFrameBytes: 262144 })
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

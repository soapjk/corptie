import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { initial, overlay, project, page } from '../src/client/session'
import { decodeInvite } from '../src/main/connection'
import { Parts } from '../src/main/stream'
import { Hub } from '../src/main/hub'
import { Preview } from '../src/main/preview'
import { column, fit, docked, sidebar, sidebarLimit } from '../src/renderer/features/console/layout'
import { outline } from '../src/renderer/features/console/outline'
import { around, first, prepend, update } from '../src/renderer/features/conversation/timeline'
import { MessageRow } from '../src/renderer/features/conversation/MessageRow'
import type { Update } from '../src/bridge/api'

const cases = JSON.parse(readFileSync(new URL('../../backend/tests/fixtures/session-sync-v1.json', import.meta.url), 'utf8'))
const schema = JSON.parse(readFileSync(new URL('../../backend/src/contracts/session-sync-v1.schema.json', import.meta.url), 'utf8'))
test('shared product contract and required cross-language cases', () => {
  const names = cases.map((c: { name: string }) => c.name)
  for (const required of ['final-body-and-terminal', 'old-terminal-preserves-active-turn', 'quota-error-without-text']) {
    assert.ok(names.includes(required))
  }
  assert.ok(schema.$defs.operation.oneOf.some((o: { properties: { op: { const: string } } }) => o.properties.op.const === 'message.upsert'))
})
for (const example of cases) {
  test('session-sync-v1 / ' + example.name, () => {
    const start = example.initial, expect = example.expect
    let state = initial(start.sessionId)
    state.revision = start.revision
    state.active = start.activeTurnId
    for (const frame of example.frames) {
      state = project(state, frame)
      assert.equal(project(state, frame), state)
    }
    assert.equal(state.active, expect.activeTurnId)
    assert.equal(state.revision, expect.revision)
    assert.deepEqual(Object.fromEntries(state.turns), expect.outcomeByTurn)
    assert.deepEqual(state.failure ?? null, expect.visibleError ?? null)
    // A terminal event can have no final answer (stopped or failed turn).
    if (expect.finalMessageIds === undefined) {
      assert.equal([...state.rows.values()].some(row => row.presentationRole === 'final_answer'), false)
      return
    }
    for (const id of expect.finalMessageIds) {
      assert.equal(state.rows.get(id)?.presentationRole, 'final_answer')
      assert.ok(state.rows.get(id)?.text)
    }
  })
}
const start = () => project(initial('s'), { type: 'page', sessionId: 's', revision: '9007199254740993',
  page: { items: [], execution: { activeTurnId: 'a', turns: [{ turnId: 'a', status: 'running' }] } } })
function delta(base: string, ops: unknown[]) {
  const revision = String(BigInt(base) + 1n)
  return { type: 'delta', baseRevision: base, sessionId: 's', revision, changes: [{ revision, ops }] }
}
const upsert = { op: 'message.upsert', messageId: 'm', turnId: 'a', role: 'assistant', phase: 'partial', text: '你' }
test('committed streaming replies keep their live role and accept further live text', () => {
  const render = (state: ReturnType<typeof start>) => renderToStaticMarkup(createElement(MessageRow, {
    row: state.rows.get('m')!, id: 's', focused: false, canManage: true, live: true, collaboration: false, cancelQueued: false, insert: () => {}
  }))
  for (const [presentationRole, status] of [
    ['final_answer', 'inProgress'], ['final_answer', 'streaming'], ['final_answer', 'running'], ['commentary', 'inProgress']
  ]) {
    const item = { id: 'm', turnId: 'a', type: 'agentMessage', presentationRole, status }
    const live = (text: string) => ({ op: 'timeline.upsert', itemId: 'm', item: { ...item, text } })
    const state = start()
    const first = overlay(state, live('你'))
    const committed = project(state, delta(state.revision!, [{ ...upsert, item }]))
    assert.equal(first.rows.get('m')?.presentationRole, presentationRole)
    assert.equal(committed.rows.get('m')?.presentationRole, presentationRole)
    const body = render(first)
    assert.equal(render(committed), body)
    assert.equal(body.includes('progress-text'), presentationRole === 'commentary')
    assert.doesNotMatch(body, /message-actions/)
    assert.equal(overlay(committed, live('你好')).rows.get('m')?.text, '你好')
    const done = project(committed, delta(committed.revision!, [
      { ...upsert, phase: 'final', item: { ...item, status: 'completed', presentationRole: 'final_answer' }, text: '完成' }
    ]))
    assert.equal(overlay(done, live('旧片段')), done)
    assert.match(render(done), /message-actions/)
  }
})
test('large string revisions, matching append and atomic recovery from gaps', () => {
  const state = start()
  const d = delta(state.revision!, [upsert])
  const partial = project(state, d)
  const append = { op: 'message.append', turnId: 'a', messageId: 'm', text: '好', baseContentRevision: d.revision, contentRevision: '9007199254740995' }
  assert.throws(() => project(state, delta(d.revision, [upsert])))
  assert.throws(() => project(state, delta(state.revision!, [upsert, { op: 'unexpected' }])))
  assert.throws(() => project(partial, delta(d.revision, [{ ...append, turnId: 'other' }])))
  assert.throws(() => project(state, { ...d, sessionId: 'other' }))
  assert.throws(() => project(state, { ...d, revision: 9007199254740994 }))
  const final = project(partial, delta(d.revision, [append]))
  assert.equal(final.rows.get('m')?.text, '你好')
  assert.equal(partial.rows.get('m')?.text, '你')
  assert.equal(state.rows.size, 0)
})
test('untrusted diagnostics are stripped, stale live events cannot reopen a turn', () => {
  const row = { id: 'm', turnId: 'a', type: 'toolCall', text: 'tool', rawMetadataJSON: 'private', providerToken: 'private' }
  const value = page({ items: [row] })
  assert.ok(!JSON.stringify(value).includes('private'))
  const state = start()
  const op = { op: 'timeline.upsert', itemId: 'm', item: row }
  const live = overlay(state, op)
  assert.equal(live.rows.get('m')?.text, 'tool')
  assert.equal(state.rows.size, 0)
  const done = project(state, delta(state.revision!, [{ op: 'turn.finish', turnId: 'a', outcome: 'stopped' }]))
  assert.equal(overlay(done, op), done)
  assert.equal(overlay(done, { op: 'turn.start', turnId: 'a' }), done)
})
test('multipart requires ordered parts, one batch id and a complete frame', () => {
  const p = new Parts()
  const frame = delta('1', [upsert])
  const json = Buffer.from(JSON.stringify(frame))
  const part = (i: number) => ({ batchId: 'b', partCount: 2, partIndex: i, data: (i ? json.subarray(4) : json.subarray(0,4)).toString('base64') })
  assert.throws(() => new Parts().push(part(1)))
  assert.equal(p.push(part(0)), undefined)
  assert.throws(() => p.push({ ...part(1), batchId: 'c' }))
  assert.deepEqual(p.push(part(1)), frame)
})
test('v1 invitation rejects expired, loopback, embedded credentials, path and unauthenticated transports', () => {
  const code = { type: 'corptie-device-pairing', version: 1, pairingId: 'aa4e76c4-4162-4c38-8b44-88bbaef6d066',
    pairingSecret: 'a'.repeat(43), serverId: 'server', expiresAt: 101000, address: 'https://192.168.10.11:7351' }
  const read = (patch: object) => decodeInvite(JSON.stringify({ ...code, ...patch }), 1000)
  assert.equal(read({}).origin, code.address)
  for (const address of ['http://a.test', 'https://localhost', 'https://127.0.0.1', 'https://user@a.test', 'https://a.test/other']) {
    assert.throws(() => read({ address }))
  }
  for (const invalid of [{ expiresAt: 1 }, { expiresAt: 400000 }, { version: 2 }, { certificate: 'bad' }]) assert.throws(() => read(invalid))
})
test('shared subscriptions, explicit approval, detachment and retained message identity', async () => {
  const host = new Preview()
  const events: [number, Update][] = []
  const hub = new Hub(host, (reader, update) => events.push([reader, update]))
  const key = 'corptie-2'
  await Promise.all([hub.watch(1, key), hub.watch(2, key)])
  const a = hub.channel(1, key)
  assert.equal(a, hub.channel(2, key))
  await a.command(key, { op: 'approval', itemId: 'a2', optionId: 'deny' })
  assert.deepEqual(events.map(([reader]) => reader), [1,2])
  assert.equal(events[1][1].items[0].status, 'submitted')
  await assert.rejects(a.command(key, { op: 'approval', itemId: 'a2', optionId: 'allow' }))
  hub.release(1)
  assert.throws(() => hub.channel(1, key))
  const input = { op: 'send' as const, requestId: 'test-command', text: 'hello', images: [] }
  await a.command(key, input)
  await a.command(key, input)
  assert.equal(events.length, 3)
  const turnId = a.snapshot().active!
  await assert.rejects(a.command(key, { op: 'stop', requestId: 'test-stop', turnId: 'stale' }))
  await a.command(key, { op: 'stop', requestId: 'test-stop', turnId })
  assert.equal(a.snapshot().active, null)
  hub.close()
  assert.throws(() => hub.channel(2, key))
})
test('overlapping pages do not resurrect deleted rows or overwrite a newer message', async () => {
  const demo = new Preview()
  const ch = demo.open('corptie-1', () => {})
  const view = first(await ch.start())
  const older = await demo.history(view.sessionId, view.before!, false)
  const last = view.items.at(-1)!
  older.items.push(last)
  const newer = update(view, { ...view, items: [{ ...last, text: 'new' }], removed: [older.items[0].id] })
  const combined = prepend(newer, older)
  assert.equal(combined.items.length, 79)
  assert.equal(combined.items.at(-1)?.text, 'new')
  assert.equal(combined.first, view.first - 39)
  ch.close()
})
test('search keeps the live window and never moves the reader to a new message', async () => {
  const demo = new Preview()
  const ch = demo.open('corptie-1', () => {})
  const live = first(await ch.start())
  const old = around(live, await demo.history(live.sessionId, 'long-15', true))
  const message = { id: 'reply', text: 'one', type: 'agentMessage' }
  const event = { sessionId: live.sessionId, items: [message], removed: [], actions: live.actions, active: 'turn', live: true }
  const next = update(old, event)
  const done = update(next, { ...event, items: [{ ...message, text: 'two' }] })
  assert.deepEqual(done.items, old.items)
  assert.equal(done.latest?.items.at(-1)?.text, 'two')
  assert.equal(done.latest?.items.length, live.items.length + 1)
  assert.equal(next.latest?.items.at(-1)?.text, 'one')
  assert.equal(update(done, { ...event, reset: true, items: [] }).latest, undefined)
  ch.close()
})
test('Mac dock hysteresis and compact transcript floor', () => {
  assert.equal(docked(1130), true)
  let mode: boolean | undefined
  const series: boolean[] = []
  for (const w of [1160,1130,1100,1130,1148]) { mode = docked(w, mode); series.push(mode) }
  assert.deepEqual(series, [true,true,false,false,true])
  assert.equal(fit(sidebar.initial, 1360), 352)
  assert.equal(fit(0, 1360), 0)
  assert.equal(column(-200, sidebar.min, sidebar.max), 312)
  assert.equal(column(0, sidebar.min, sidebar.max), 312)
  assert.equal(column(999, sidebar.min, sidebar.max), 900)
  assert.equal(fit(160, 820), 312)
  assert.equal(fit(352, 671), 0)
  assert.equal(fit(352, 672), 312)
  for (const width of [620,820,900,1100,1440]) {
    const size = fit(900, width)
    assert.equal(size, sidebarLimit(width))
    assert.ok(width - size >= 360)
  }
})
test('outline keeps independent chats, discussions and child sessions in one project list', async () => {
  const source = new Preview(true)
  const { items: projects } = await source.projects()
  const { items: rows } = await source.sessions()
  const model = outline(projects, rows, 'standard', ['studio','corptie'])
  assert.equal(model.groups[0].project.id, 'studio')
  assert.deepEqual(model.chats.map(c => c.id), ['chat'])
  const main = model.projects.get('corptie')!
  assert.deepEqual(main.discussions.map(c => c.id), ['discussion'])
  assert.equal(main.tasks.length, 6)
  assert.equal(model.children.get('corptie-1')?.[0].id, 'stress')
  assert.equal(model.listed.length + model.chats.length + 1, rows.length)
  assert.equal((await source.search('研究笔记')).items[0].kind, 'project')
  assert.equal((await source.sessions(null, true)).items.length, 0)
  source.close()
})
test('outline handles separate pages, invalid ancestry and cross-project references', () => {
  const rows = [
    { id:'x', title:'z10', projectId:'p', logicalSessionId:'a', parentLogicalSessionId:'b' },
    { id:'y', title:'z2', projectId:'p', logicalSessionId:'b', parentLogicalSessionId:'a' },
    { id:'z', title:'z1', projectId:'q', parentLogicalSessionId:'a' }
  ]
  const model = outline([], rows, 'name', [])
  assert.equal(model.projects.size, 2)
  assert.equal(model.projects.get('q')?.tasks[0].id, 'z')
  assert.equal(model.parents.size, 1)
  assert.deepEqual(model.listed.map(x => x.id), ['z','x'])
  assert.equal(outline([{id:'p',name:'Project'}],rows.slice(0,1),'standard',[]).listed[0].id, 'x')
})
test('outline orders by activity and keeps an empty project available', () => {
  const model = outline([{id:'p',name:'empty'}], [
    { id:'c', title:'three', projectId:'q', sortAt:'2026-10-10', updatedAt:'2026-10-31' },
    { id:'a', title:'one', projectId:'q', sortAt:'2026-10-10', updatedAt:'2026-10-29' },
    { id:'b', title:'two', projectId:'q', sortAt:'2026-10-20', updatedAt:'2026-10-20' }
  ], 'updated', [])
  assert.deepEqual(model.projects.get('p')?.tasks, [])
  assert.deepEqual(model.listed.map(s => s.id), ['b','a','c'])
  const pinned = outline([], model.listed, 'updated', [], new Set(['c']))
  assert.deepEqual(pinned.projects.get('q')?.tasks.map(row => row.id), ['c','b','a'])
  const partial = outline([], [{ id: 'z', title: 'First' }, { id: 'a', title: 'Second' }], 'standard', [])
  assert.deepEqual(partial.chats.map(row => row.id), ['z', 'a'])
})

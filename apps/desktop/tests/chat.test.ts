import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import { imageQuery, page, actions, initial, project } from '../src/client/session'
import { validAnswers } from '../src/bridge/answers'
import { encodeVoice } from '../src/client/voice'
import { stageVoice } from '../src/main/voice'
import { fitBounds } from '../src/main/bounds'
import { Remote } from '../src/main/remote'
import { Stream } from '../src/main/stream'
import type { Connection } from '../src/main/connection'
import type { Command } from '../src/bridge/api'

const questions = [
  { id: 'single', question: '选择', selectionMode: 'single' as const, options: [{ label: 'A' }, { label: 'B' }] },
  { id: 'many', question: '多选', required: false, selectionMode: 'multiple' as const,
    options: [{ label: 'X' }, { label: 'Y' }], isOther: true },
  { id: 'note', question: '文字', isSecret: true }
]
const question = { id: 'ask', type: 'userInput', status: 'pending', userInput: { schemaVersion: 1,
  questions, canCancel: true, selectedOptions: { single: ['A'], note: ['not-public'] }, submittedAnswers: { note: ['not-public'] } } }
const answers = { single: ['A'], many: ['X','other'], note: ['ok'] }
const pin = { referenceId: 'artifact_reference:r', artifactId: 'artifact:a', version: 3, contentHash: 'a'.repeat(64) }
const media = { id: 'media', type: 'userMessage', images: [{ fileName: 'a.png', managedPath: 'not-public?&file', ...pin }],
  audio: [{ sampleCount: 24000, absolutePath: 'not-public' }] }
const caps = { send: { available: true }, stop: { available: false }, sendAudio: true, composer: true,
  sendMentions: true, scheduleMessage: true, cancelQueuedMessage: true, currentModel: 'sound',
  collaborationConfirmation: { available: true }, imageUploads: { version: 1, chunkBytes: 524288 }, reliableMessages: { version: 1 } }

test('public message fields survive history and delta without leaking raw paths, withdrawn text, or secret answers', () => {
  const items = [question, media, { ...media, id: 'gone', text: 'not-public', withdrawn: true }, {
    id: 'plan', type: 'executionChecklist', executionPlan: { revision: 5, steps: [
      { status: 'blocked', text: 'build', condition: 'ready', reason: 'paused', debug: 'not-public' }] } }]
  const state = project(initial('s'), { sessionId: 's', type: 'snapshot', revision: '1', snapshot: { items } })
  const value = project(state, { sessionId: 's', type: 'delta', baseRevision: '1', revision: '2', changes: [{ revision: '2', ops: [
    { op: 'timeline.upsert', itemId: 'tool', item: { id: 'tool', type: 'toolCall',
      toolExecution: { schemaVersion: 1, name: 'list', status: 'completed', input: 'a', result: 'b', raw: 'not-public' } } }
  ] }] })
  assert.ok(!JSON.stringify([...value.rows.values()]).includes('not-public'))
  assert.equal(value.rows.get('tool')?.tool?.result, 'b')
  assert.equal(value.rows.get('plan')?.steps?.[0].reason, 'paused')
  assert.equal(value.rows.get('plan')?.plan?.revision, 5)
  assert.deepEqual(value.rows.get('ask')?.question?.selectedOptions, { single: ['A'], many: [] })
  assert.equal(value.rows.get('media')?.audio?.[0].sampleCount, 24000)
  const query = imageQuery(value.rows.get('media')!, 0, true)
  assert.equal(query.get('path'), 'not-public?&file')
  assert.equal(query.get('variant'), 'preview')
  assert.equal(query.get('referenceId'), pin.referenceId)
  assert.throws(() => imageQuery(value.rows.get('gone')!, 0, true))
  assert.throws(() => imageQuery(value.rows.get('media')!, 1, false))
  const broken = page({ items: [{ ...media, images: [{ managedPath: 'p', version: 1 }] }] }).items[0]
  assert.throws(() => imageQuery(broken, 0, false))
})

test('question validation follows the backend for single, multiple, custom and optional answers', async () => {
  const { validateInteractionAnswers } = await import(new URL('../../backend/src/application/interactionInput.mjs', import.meta.url).href)
  for (const input of [answers, { ...answers, note: [] }, { ...answers, many: [] }, { ...answers, single: ['B','A'] },
    { ...answers, single: ['bad'] }, { ...answers, note: ['   '] }, { ...answers, many: ['X','X'] },
    { ...answers, extra: ['z'] }, { ...answers, many: ['X','Y'] }]) {
    assert.equal(validAnswers(question.userInput, input), validateInteractionAnswers(question.userInput, input))
  }
})

test('synthetic mono recordings satisfy the backend WAV parser and bounded upload receipts', async () => {
  const { inspectVoiceClip } = await import(new URL('../../backend/src/application/voiceClip.mjs', import.meta.url).href)
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex')
  assert.throws(() => encodeVoice(new Float32Array(5999)), /INVALID_AUDIO/)
  const bytes = Buffer.from(encodeVoice(new Float32Array(721000).fill(-0.5)))
  const data = { model: 'sound', dataBase64: bytes.toString('base64') }
  assert.equal(inspectVoiceClip(bytes, { sha256: sha(bytes), model: data.model }).sampleCount, 720000)
  assert.equal(actions(caps).audio, true)
  assert.equal(actions({ ...caps, reliableMessages: null }).audio, false)
  const upload = { uploadId: 'request1-audio', sha256: sha(bytes), byteLength: bytes.length }
  let offset = 0
  const client = {
    call: async () => ({ ...upload, offset }),
    uploadChunk: async (path: string, body: unknown) => {
      const chunk = body as { offset: number; dataBase64: string; sha256: string }
      const slice = Buffer.from(chunk.dataBase64, 'base64')
      assert.equal(path, 'sessions/s/image-uploads/request1-audio')
      assert.ok(slice.length <= 524288)
      assert.equal(chunk.offset, offset)
      assert.equal(chunk.sha256, sha(slice))
      assert.ok(bytes.subarray(offset, offset + slice.length).equals(slice))
      offset += slice.length
      return { ...upload, offset }
    }
  }
  const result = await stageVoice(client, 'sessions/s/', data, 'request1', () => {})
  assert.equal(result.sha256, upload.sha256)
  assert.equal(offset, bytes.length)
  offset = 0
  await assert.rejects(stageVoice({ ...client, uploadChunk: async () => ({...upload, offset: 1}) },
    'sessions/s/', data, 'request1', () => {}), /INVALID_UPLOAD/)
})

test('paired decisions, schedule, mentions, media and voice stay scoped to the active session', { timeout: 6500 }, async t => {
  const host = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(host, 'listening')
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  const rows = [question, media, { id: 'allow', type: 'approval', status: 'pending', options: [{ id: 'yes', label: '批准' }] },
    { id: 'queue', type: 'userMessage', userMessageStatus: 'queued', queuedMessageOperationId: 'queue1' },
    { id: 'collab', type: 'collaborationConfirmation', status: 'pending' }]
  host.on('connection', socket => socket.on('message', bytes => {
    const f = JSON.parse(bytes.toString())
    if (f.type === 'hello') socket.send(JSON.stringify({ type: 'ready', version:1, interactionVersion:1, heartbeatMs: 10000 }))
    if (f.type === 'subscribe') socket.send(JSON.stringify({ type: 'caughtUp', subscriptionId: f.subscriptionId, sessionId: 's' }))
  }))
  const writes: [string, unknown][] = []
  let ready!: () => void
  const live = new Promise<void>(resolve => { ready = resolve })
  const stream = new Stream({
    socket: async () => new WebSocket('ws://127.0.0.1:' + address.port),
    call: async (path, body) => {
      if (path.endsWith('capabilities')) return caps
      if (path.endsWith('composer')) return { schemaVersion: 1, sessionId: 's', currentModel: 'sound',
        models: [{ id: 'sound', name: 'Sound', audioInput: true }] }
      if (!body) return { items: rows }
      writes.push([path, body])
      if (path.endsWith('/approval')) throw new Error('socket reset')
      if (path.endsWith('/user-input')) return { status: 'submitted', itemId: 'ask' }
      if (path.endsWith('/cancel-queued-message')) return { status: 'cancelled' }
      if (path.endsWith('/collaboration-confirmation')) return { status: 'confirmed', itemId: 'collab' }
      if (path.endsWith('/image-uploads')) return { ...body, offset: (body as {byteLength:number}).byteLength }
      return { status: 'accepted' }
    },
    uploadChunk: async () => { throw new Error('unexpected upload') },
    media: async (path, audio) => {
      assert.ok(path.startsWith('sessions/s/'))
      if (audio) assert.equal(path, 'sessions/s/audio?itemId=media&index=0')
      else assert.ok(path.includes('path=not-public%3F%26file&variant=preview'))
      return { mime: audio ? 'audio/wav' : 'image/png', dataBase64: '' }
    }
  }, 's', update => { if (update.live) ready() })
  t.after(() => { stream.close(); for (const socket of host.clients) socket.terminate(); host.close() })
  await stream.start()
  await live
  const answer: Command = { op: 'answer', itemId: 'ask', action: 'submit', answers }
  await assert.rejects(stream.command('s', { ...answer, answers: {} }), /TARGET_CHANGED/)
  await assert.rejects(stream.command('other', answer), /OFFLINE/)
  const result = await Promise.allSettled([stream.command('s', answer), stream.command('s', answer)])
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1)
  const approval: Command = { op: 'approval', itemId: 'allow', optionId: 'yes' }
  await assert.rejects(stream.command('s', approval), /COMMAND_OUTCOME_UNCERTAIN/)
  await assert.rejects(stream.command('s', approval), /TARGET_CHANGED/)
  await stream.command('s', { op: 'cancelQueued', itemId: 'queue' })
  await stream.command('s', { op: 'collaboration', itemId: 'collab', decision: 'confirm' })
  assert.deepEqual(writes.map(w => w[0]), ['sessions/s/user-input','sessions/s/approval','sessions/s/cancel-queued-message','sessions/s/collaboration-confirmation'])
  assert.deepEqual(writes[2][1], { operationId: 'queue1' })
  assert.equal((await stream.media('s','media','preview',0)).mime, 'image/png')
  assert.equal((await stream.media('s','media','audio',0)).mime, 'audio/wav')
  await assert.rejects(stream.media('other','media','preview',0), /TARGET_CHANGED/)
  const send: Command = { op: 'send', text: 'hello', requestId: 'request-two', images: [] }
  const mentions = [{ targetType: 'skill' as const, targetId: 'review', displayName: '审核' }]
  const schedule = { runAt: new Date(Date.now() + 60000).toISOString() }
  await stream.command('s', { ...send, mentions })
  await assert.rejects(stream.command('s', { ...send, schedule, mentions }), /CAPABILITY_UNSUPPORTED/)
  await stream.command('s', { ...send, requestId: 'scheduled', schedule })
  assert.deepEqual(writes[4][1], { requestId: send.requestId, text: 'hello', images: [], mentions })
  assert.deepEqual(writes[5][1], { requestId: 'scheduled', text: 'hello', images: [], schedule })
  await stream.command('s', { ...send, requestId: 'voice-one', voice: { model: 'sound',
    dataBase64: Buffer.from(encodeVoice(new Float32Array(6000))).toString('base64') } })
  assert.equal(writes.at(-1)?.[0], 'sessions/s/message-deliveries')
  assert.ok(!JSON.stringify(writes.at(-1)).includes('dataBase64'))
})

test('opening a project discussion preserves the created flag and never submits a message', async () => {
  const draft = { discussion:true as const,requestId:'discuss',projectId:'work:p',agentId:'role',providerId:'p',title:'Discuss' }
  let created: boolean | undefined = false
  let writes = 0
  const connection = {
    origin:'https://192.168.0.1',
    async call(path:string,body?:Record<string,unknown>) {
      if (path==='capabilities') return {service:'corptie',inventoryLists:true,workerSessionManagement:true,projectDiscussion:true}
      assert.equal(path,'projects/work%3Ap/discussion')
      assert.deepEqual(body,{requestId:'discuss',agentId:'role',providerId:'p'})
      writes++
      return {requestId:'discuss',kind:'open_project_discussion',status:'completed',
        discussionResult:{projectId:'work:p',sessionId:'session:discussion',created}}
    }
  } as unknown as Connection
  const source = await Remote.create(connection)
  assert.deepEqual(await source.create(draft),{sessionId:'session:discussion',created:false})
  created = true
  assert.deepEqual(await source.create(draft),{sessionId:'session:discussion',created:true})
  created = undefined
  await assert.rejects(source.create(draft),/CREATION_UNCERTAIN/)
  assert.equal(writes,3)
})

test('worker creation keeps the original runtime key and rejects a conflicting logical owner', async () => {
  const draft = { requestId: 'request-1', agentId: 'role', providerId: 'p', title: 'Demo', projectId: 'work:p', sandbox: 'danger-full-access' as const }
  const workerSessionId = 'session:worker'
  const sessionId = 'session:runtime'
  let owner = workerSessionId
  const connection = {
    origin: 'https://192.168.0.1',
    async call(path: string, body?: Record<string, unknown>) {
      if (path === 'capabilities') return { service: 'corptie', inventoryLists: true, workerSessionManagement: true }
      if (path.startsWith('sessions?')) return { items: [
        { id: sessionId, workerSessionId, sessionKind: 'worker', projectId: draft.projectId, parentWorkerSessionId: 'logical:parent' },
        { id: 'session:shadow', workerSessionId, logicalSessionId: 'logical:shadow', sessionKind: 'worker', sessionPurpose: 'coordinationShadow' },
        { id: 'session:delegated', workerSessionId, shadowOwnerSessionId: workerSessionId, sessionKind: 'worker' }
      ] }
      assert.equal(path, 'projects/work%3Ap/worker-sessions')
      if (!body) return { defaultRoleId: 'role', agents: [{ id: 'role' }], providers: [{ id: 'p' }] }
      assert.equal(body.mainAgentId, draft.agentId)
      assert.deepEqual(body.permissions, { sandbox: "danger-full-access", approvalPolicy: "never" })
      assert.equal(body.requestId, draft.requestId)
      assert.ok(!('taskId' in body))
      assert.ok(!('priority' in body))
      return { requestId: body.requestId, status: 'completed',
        workerSessionResult: { workerSessionId, sessionId, logicalSessionId: owner, projectId: draft.projectId } }
    }
  } as unknown as Connection
  const source = await Remote.create(connection)
  assert.equal((await source.catalog(draft.projectId)).agents[0].id, draft.agentId)
  assert.deepEqual(await source.create(draft), { sessionId, created: true })
  const { items } = await source.sessions(null)
  assert.deepEqual(items.map(row => row.id), [sessionId, 'session:shadow', 'session:delegated'])
  assert.equal(items[1].logicalSessionId, 'logical:shadow')
  assert.equal(items[2].logicalSessionId, undefined)
  assert.equal(items[2].sessionPurpose, 'coordinationShadow')
  await assert.rejects(source.changeSession(items[1].id, { action: 'archive', archived: true }), /TARGET_CHANGED/)
  assert.equal(items[0].logicalSessionId, workerSessionId)
  assert.equal(items[0].parentLogicalSessionId, 'logical:parent')
  owner = 'session:other'
  await assert.rejects(source.create(draft), /CREATION_UNCERTAIN/)
})

test('session changes verify advertised ownership and receipt, inspector and quotas allowlist fields', async () => {
  const owner = 'logical:owner'
  let changed = false
  let detailOwner = owner
  let writes = 0
  const connection = {
    origin: 'https://192.168.0.1',
    async call(path: string, body?: Record<string,unknown>) {
      if (path === 'capabilities') return { service: 'corptie', inventoryLists: true, workerSessionManagement: true, chatCreation: true }
      if (path === 'chats/create') {
        assert.deepEqual(body?.permissions, { sandbox:'read-only', approvalPolicy:'on-request' })
        return { status: 'completed', requestId: body?.requestId, entityResult: { sessionId:'new' } }
      }
      if (path.startsWith('sessions?')) return { items: [{ id: 's', workerSessionId: owner, title: 'Before', projectId:'p' }] }
      if (path === 'sessions/logical%3Aowner/management') return { logicalSessionId: changed ? 'logical:other' : undefined,
        workerSession: { id: detailOwner, title: 'Before', archived: false },
        actions: { rename: { available: true }, archive: { available: true }, unarchive: { available: false } } }
      if (path === 'sessions/logical%3Aowner/update') {
        assert.equal(body?.titleSessionId, 's')
        writes++
        return { requestId: body?.requestId, status: 'completed', entityResult: { workerSessionId: owner, title: body?.title, archived: false } }
      }
      if (path === 'sessions/s/usage') return { schemaVersion: 1, sessionId:'s', context:{ usedTokens: 3 },
        account: { available:true, accountScope:'hidden-scope', rateLimits:{ primary:{ usedPercent:0, windowDurationMins:300 } } } }
      if (path === 'sessions/s/inspector') return { schemaVersion: 1, sessionId: 's', taskDefinition: { title:'Task',
        mainAgentId: 'a', agents: [{ id:'a', name:'角色' }] }, sections: { memories:'hidden-scope', schedules:[],
        artifacts: { items:[{ title:'Entry', version:1, private:'hidden-scope' }], hasMore: true, nextOffset: 20 } } }
      if (path === 'sessions/s/inspector/read' && body?.resource === 'header') return { branchName:'feature' }
      throw new Error('unexpected path')
    }
  } as unknown as Connection
  const source = await Remote.create(connection)
  await assert.rejects(source.changeSession('s', { action:'rename', title:'After' }))
  await source.sessions(null)
  detailOwner = 'logical:other'
  await assert.rejects(source.changeSession('s', { action:'rename', title:'After' }), /TARGET_CHANGED/)
  assert.equal(writes, 0)
  detailOwner = owner
  await source.changeSession('s', { action:'rename', title:'After' })
  changed = true
  await assert.rejects(source.changeSession('s', { action:'archive', archived:true }), /TARGET_CHANGED/)
  assert.equal(writes, 1)
  const details = await source.inspect('s')
  const quota = await source.usage('s')
  assert.equal(details.role,'角色')
  assert.equal(details.files?.next,20)
  assert.deepEqual(details.missing,['会话能力'])
  assert.equal(quota.windows[0].usedPercent, 0)
  assert.ok(!JSON.stringify([details, quota]).includes('hidden-scope'))
  const id = await source.create({ projectId:null, title:'New', agentId:'a', providerId:'p', requestId:'new-chat', sandbox:'read-only' })
  assert.deepEqual(id, { sessionId: 'new', created: true })
})

test('window restore keeps windows visible after a monitor disappears', () => {
  const area = { x:-1280, y:30, width:1280, height:820 }
  assert.deepEqual(fitBounds({ x:2400, y:-580, width:550, height:710 },area,true),
    { x:-550, y:30, width:550, height:710 })
  assert.deepEqual(fitBounds({ x:10, y:20, width:1650, height:1000 },area,false),area)
})

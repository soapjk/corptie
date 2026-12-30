import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { RemoteManagement, readHealth } from '../src/main/management'
import { usageSummary, syncRestriction, isText, isHTML, readHTML, previewByteLimit, type AutomationRequest, type SyncRequest } from '../src/bridge/management'
import type { Host } from '../src/bridge/api'

const host: Host = { name: 'paired', scope: 'device', demo: false, online: true, chat: true, tasks: true,
  automationDetails: true, automationCreation: true, worktrees: true, resources: true }
const action: AutomationRequest = { id: 'scheduled:1', logicalSessionId: 'logical:target', expectedResourceVersion: 2, action: 'run', confirmed: true }

test('new features require explicit capabilities and engines only expose product fields', async () => {
  const old = await readHealth({ async call() { return { service: 'corptie', inventoryLists: true, controlWrite: true } } })
  assert.equal(old.automationDetails || old.worktrees || old.resources, false)
  const client = new RemoteManagement({ async call(path) {
    assert.equal(path, 'provider-settings/engines')
    return { defaultProviderId: 'engine', engines: [{ id: 'engine', name: 'Engine', enabled: true, controlled: false,
      accounts: [{ secret: 'private' }], programs: [{ path: '/private', effective: true }] }] }
  } }, { ...host, ...old })
  assert.deepEqual(await client.engines(), [{ id: 'engine', name: 'Engine', enabled: true, controlled: false, current: true, effective: true }])
  await assert.rejects(client.automation('id'), /CAPABILITY_UNAVAILABLE/)
})

test('lost response only reads the same receipt and cannot cross hosts', async () => {
  const calls: string[] = []
  let requestId = ''
  const client = new RemoteManagement({ async call(path, body) {
    calls.push(path)
    if (body) {
      assert.equal(path, 'control/automations/scheduled%3A1')
      const { requestId: req, ...rest } = body as Record<string,string>
      const { id, ...fields } = action
      assert.deepEqual(rest, fields)
      requestId = req
      throw new Error('offline')
    }
    return { requestId, kind: 'automation_run', status: 'completed', commandResult: { id: action.id, status: 'queued' } }
  } }, host)
  await assert.rejects(client.automationAction('old', action), /TARGET_CHANGED/)
  assert.equal(await client.automationAction(host.scope, action), 'queued')
  assert.deepEqual(calls, ['control/automations/scheduled%3A1', 'commands/' + requestId])
  const stale = new RemoteManagement({ async call(_path, body) {
    return { requestId: (body as Record<string,string>).requestId, kind: 'automation_run', status: 'rejected', errorCode: 'AUTOMATION_CHANGED' }
  } }, host)
  await assert.rejects(stale.automationAction(host.scope, action), /AUTOMATION_CHANGED/)
})

test('scheduling is bound to the advertised conversation and its current provider actions', async () => {
  let enabled = false
  const input = { sessionId: 'session', requestId: 'new-request', runAt: new Date(Date.now() + 3600000).toISOString(), text: 'hello', intervalSeconds: 3600 }
  let writes = 0
  const client = new RemoteManagement({ async call(path, body) {
    if (path === 'sessions/logical%3As/capabilities') return { send: { available: true }, stop: { available: false }, scheduleMessage: enabled }
    writes++
    assert.equal(path, 'sessions/logical%3As/messages')
    assert.deepEqual(body, { requestId: input.requestId, text: input.text, schedule: { runAt: input.runAt, intervalSeconds: 3600 } })
    return { requestId: input.requestId, status: 'accepted', kind: 'send' }
  } }, host, key => key === 'session' ? 'logical:s' : undefined)
  await assert.rejects(client.schedule(host.scope, { ...input, sessionId: 'other' }), /CAPABILITY_UNAVAILABLE/)
  await assert.rejects(client.schedule(host.scope, input), /SCHEDULE_UNAVAILABLE/)
  enabled = true
  await client.schedule(host.scope, input)
  assert.equal(writes, 1)
})

test('read-only inventory accepts unknown status and never forwards host paths', async () => {
  const client = new RemoteManagement({ async call(path) {
    assert.equal(path, 'control/repositories/repo')
    return { repository: { id: 'repo' }, worktrees: [{ id: 'w', isMain: false, branchName: 'test', availability: 'available',
      path: '/private', dirty: null, aheadOfMain: null, behindMain: null }] }
  } }, { ...host, worktrees: false })
  const result = await client.inventory('repo')
  assert.equal(result.trees[0].dirty, undefined)
  assert.equal(result.writable, false)
  assert.ok(!JSON.stringify(result).includes('private'))
  assert.ok(syncRestriction(result.trees[0], result.writable))
})

test('fresh synchronization guards changed, dirty, managed and maintenance worktrees', async () => {
  const input: SyncRequest = { repository: 'repo', tree: 'w', head: 'abc', branch: 'topic', confirmed: true }
  let extra = {}, writes = 0
  const client = new RemoteManagement({ async call(path, body) {
    if (!body) {
      assert.equal(path, 'worktrees/repositories/repo?forceFresh=true')
      return { repository: { id: 'repo' }, inventory: { worktrees: [{ worktreeId: 'w', isMain: false, availability: 'available',
        headOid: 'abc', branchName: 'topic', dirty: false, behindMain: 2, ...extra }] } }
    }
    assert.equal(path, 'worktrees/repositories/repo/workspaces/w/actions/synchronize')
    assert.deepEqual(body, { expectedBranchName: 'topic', expectedHeadOid: 'abc' })
    writes++
    return { repositoryId: 'repo', workspaceId: 'w', action: 'synchronize',
      result: { sourceWorktreeId: 'w', sourceBranch: 'topic', synchronized: true, alreadySynchronized: false } }
  } }, host)
  for (extra of [{ headOid: 'moved' }, { branchName: 'other' }, { dirty: null }, { dirty: true }, { isMain: true },
    { isProjectMaintenance: true }, { sessions: [{ id: 1 }] }, { workerSessionId: 'session:one' }, { ownerWorkerSessionId: 'logical:owner' }, { hierarchy: { role:'child' } }, { behindMain: 0 }]) {
    await assert.rejects(client.syncTree(host.scope, input), /WORKTREE_HEAD_CHANGED/)
  }
  extra = {}
  assert.equal(await client.syncTree(host.scope, input), 'synced')
  assert.equal(writes, 1)
})

test('resource pages are version-bound, paged and never expose private fields', async () => {
  const pin = { id: 'artifact:doc', version: 2, hash: 'hash' }
  const resource = { id: pin.id, title: 'design', revision: 4, currentVersion: 2, status: 'draft',
    capabilities: ['read','keep'], accounts: 'private' }
  let mismatch = false
  const client = new RemoteManagement({ async call(path, body) {
    if (path.startsWith('resources?')) {
      const params = new URLSearchParams(path.split('?')[1])
      assert.equal(params.get('query'), 'A & B')
      assert.equal(params.get('status'), 'kept')
      assert.equal(params.get('cursor'), 'k=')
      return { items: [resource], capabilities: ['create'], nextCursor: 'next' }
    }
    if (path.includes('/read?')) {
      assert.ok(path.startsWith('resources/artifact%3Adoc/read?version=2&hash=hash&offset=0&readId=request-01'))
      return { artifactId: pin.id, version: 2, encoding: 'utf-8', contentHash: mismatch ? 'wrong' : pin.hash,
        content: '你好', complete: false, range: { offset: 0, byteLength: 6, nextOffset: 6 } }
    }
    if (body) {
      assert.equal(path, 'resources/artifact%3Adoc/commands')
      assert.deepEqual(body, { action: 'keep', expectedRevision: 4, hash: 'hash', version: 2 })
    }
    return { resource, versions: [{ version: 2, contentHash: 'hash', mimeType: 'text/plain', byteLength: 6, isKept: false }],
      targets: ['private'], references: ['private'] }
  } }, host)
  const list = await client.resources('A & B', 'kept', 'k=')
  assert.ok(list.canCreate)
  assert.equal(list.nextCursor, 'next')
  assert.ok(!JSON.stringify([list, await client.resource(pin.id)]).includes('private'))
  await assert.rejects(client.resource(pin.id,{...pin,referenceId:'ref:one'}))
  assert.ok(!JSON.stringify(await client.resource(pin.id,pin)).includes('private'))
  assert.deepEqual(await client.readVersion(pin, 0, 'request-01'), { text: '你好', next: 6 })
  mismatch = true
  await assert.rejects(client.readVersion(pin, 0, 'request-01'), /TARGET_CHANGED/)
  await client.editResource(host.scope, { ...pin, action: 'keep', expectedRevision: 4 })
  assert.equal(isText('image/png'), false)
  assert.equal(isText('text/markdown'), true)
})

test('HTML previews join only complete UTF-8 pages for the current version', async () => {
  const first = '<!doctype html><!--' + '稿'.repeat(21837) + '-->'
  const next = Buffer.byteLength(first)
  const last = '<button>下一页</button><script>document.title = "就绪"</script>'
  const text = first + last
  const version = { version: 2, mimeType: 'Text/HTML; charset=utf-8', byteLength: Buffer.byteLength(text),
    contentHash: createHash('sha256').update(text).digest('hex'), isKept: false }
  assert.equal(isHTML('text/plain'), false)
  assert.equal(isHTML('text/html-example'), false)
  const calls: number[] = []
  const read = async (offset: number) => {
    calls.push(offset)
    return offset ? { text: last } : { text: first, next }
  }
  assert.equal((await readHTML(version, read, () => true)).text, text)
  assert.deepEqual(calls, [0, next])
  calls.length = 0
  await assert.rejects(readHTML(version, read, () => calls.length === 0), /HTML_PREVIEW_INCOMPLETE/)
  assert.deepEqual(calls, [0])
  await assert.rejects(readHTML({ ...version, byteLength: previewByteLimit + 1 }, read, () => true), /RESOURCE_INPUT_INVALID/)
  await assert.rejects(readHTML({ ...version, mimeType: 'text/plain' }, read, () => true), /RESOURCE_INPUT_INVALID/)
  assert.deepEqual(calls, [0])
  for (const result of [{ text: first }, { text: first, next: first.length }, { text: text.replace('就绪', '替换') }]) {
    await assert.rejects(readHTML(version, async () => result, () => true), /HTML_PREVIEW_INCOMPLETE/)
  }
})

test('token usage validates device, time period and missing counts without requesting conversation data', async () => {
  const seen: string[] = []
  const item = { providerId: 'codex-app-server', turns: 1, measured: 1, total: 600, input: 500, output: 100,
    cacheRead: 300, cacheWrite: 80, thought: 40 }
  const gap = { providerId: 'openclacky', turns: 1, measured: 0, total: null, input: null, output: null,
    cacheRead: null, cacheWrite: null, thought: null }
  const result = { schemaVersion: 1, serverId: 'server', days: 7, asOfMs: 123, sinceMs: 1,
    timeZone: 'Asia/Shanghai', status: 'ready', buckets: [{ startMs: 0, label: '12/23', engines: [item, gap] }] }
  const client = new RemoteManagement({ targetServerID: 'server', async call(path, body) {
    assert.equal(body, undefined)
    seen.push(path)
    return result
  } }, host)
  await assert.rejects(client.tokenUsage(7, 'wrong-scope'), /TARGET_CHANGED/)
  const report = await client.tokenUsage(7, host.scope)
  assert.deepEqual(seen, ['provider-settings/token-usage/7'])
  const summary = usageSummary(report.buckets[0].engines)
  assert.equal(summary.total, 600)
  assert.equal(summary.sum('cacheRead'), 300)
  assert.equal(summary.partial, true)
  assert.equal(usageSummary([gap]).total, null)
  assert.equal(usageSummary([{ ...gap, measured: 1, total: 0 }]).total, 0)
  assert.equal(usageSummary([item, { ...gap, measured: 1, total: 300 }]).sum('input'), null)
  await assert.rejects(client.tokenUsage(30, host.scope), /TARGET_CHANGED/)
  result.serverId = 'other-server'
  await assert.rejects(client.tokenUsage(7, host.scope), /TARGET_CHANGED/)
  result.serverId = 'server'
  item.measured = 2
  await assert.rejects(client.tokenUsage(7, host.scope))
})

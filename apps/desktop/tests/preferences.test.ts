import assert from 'node:assert/strict'
import test from 'node:test'
import { abilityChange, changeAbility, preferences, preferenceAction, type PreferenceAction } from '../src/main/preferences'

const host = { scope: 'primary', name: 'host', demo: false, online: true, tasks: true, chat: true }
const rows = [{ id: 'mcp:1', name: 'Computer Use', enabled: true }]
const gateway = (value: object) => ({ schemaVersion: 1, value })
function fixture(reply: object) {
  const visits: { path: string; body?: object }[] = []
  const call = async (path: string, body?: object) => { visits.push({ path, body }); return reply }
  const api = { call, put: call, serverID: 'server' }
  return { api, visits, run: (action: PreferenceAction) => preferences(api, host, host.scope, false, action) }
}

test('direct and relayed settings require a live selected device and a matching scope', async () => {
  const { api, visits } = fixture(gateway(rows))
  const action = { op: 'mcp', id: 'mcp:1', enabled: false } as const
  await assert.rejects(preferences(api, host, 'other', false, action), /TARGET_CHANGED/)
  for (const change of [{ readOnly: true }, { online: false }, { demo: true }]) {
    await assert.rejects(preferences(api, { ...host, ...change }, host.scope, false, action), /CAPABILITY_UNSUPPORTED/)
  }
  await assert.rejects(preferences(api, host, host.scope, true, action), /CAPABILITY_UNSUPPORTED/)
  assert.equal(visits.length, 0)
  assert.deepEqual(await preferences(api, host, host.scope, true, { op: 'mcps' }, 'peer'), { mcps: rows })
  assert.deepEqual(visits, [{ path: 'settings/mcps', body: undefined }])
  const target = fixture(gateway({ id: 'mcp:1' }))
  await preferences(target.api, host, host.scope, true, action, 'peer')
  assert.deepEqual(target.visits, [{ path: 'settings/mcps/mcp%3A1', body: { enabled: false } }])
  assert.equal(preferenceAction.safeParse({ ...action, path: '/login' }).success, false)
  assert.equal(preferenceAction.safeParse({ ...action, roleId: '../other' }).success, false)
})

test('role edits keep assignment versions, reject invalid names and select the named target', async () => {
  const role = { op: 'saveRole', id: 'role:1', name: 'Role_中', description: '', systemPrompt: 'work',
    skillIds: ['skill:2'], expectedSkillIds: ['skill:1'], expectedUpdatedAt: 'timestamp' } as const
  for (const name of ['1role','role name','role/2']) assert.equal(preferenceAction.safeParse({ ...role, name }).success, false)
  const { run, visits } = fixture(gateway({ id: role.id }))
  assert.equal((await run(preferenceAction.parse(role))).saved, role.id)
  assert.equal(visits[0].path, 'settings/roles/role%3A1')
  assert.deepEqual(visits[0].body, { name: role.name, description: '', systemPrompt: 'work',
    skillIds: ['skill:2'], expectedSkillIds: ['skill:1'], expectedUpdatedAt: 'timestamp', requestId: (visits[0].body as {requestId: string}).requestId })
  await assert.rejects(run({ op: 'role', id: 'role:2' }))
})

test('MCP assignment and enablement are separate; credential fields never leave the main process', async () => {
  const listing = fixture(gateway([{ ...rows[0], credential: 'ignored' }]))
  assert.deepEqual((await listing.run({ op: 'mcps' })).mcps, rows)
  const { run, visits } = fixture(gateway({ id: 'mcp:1' }))
  await run({ op: 'mcp', id: 'mcp:1', enabled: false, roleId: 'role:1' })
  await run({ op: 'mcp', id: 'mcp:1', enabled: true })
  assert.deepEqual(visits, [{ path: 'settings/roles/role%3A1/mcps/mcp%3A1', body: { enabled: false } },
    { path: 'settings/mcps/mcp%3A1', body: { enabled: true } }])
  await assert.rejects(run({ op: 'mcp', id: 'mcp:2', enabled: true }), /TARGET_CHANGED/)
  assert.equal(visits.length, 3)
})

test('proxy omits protected fields and memory search is encoded and versioned', async () => {
  const profile = { id: 'codex', revision: 'rev', enabled: true, noProxy: 'localhost' } as const
  const proxy = fixture(gateway(profile))
  await proxy.run({ op: 'saveProxy', profile })
  assert.deepEqual(proxy.visits[0], { path: 'settings/proxy', body: profile })
  const list = fixture(gateway({ items: [], nextCursor: 'a' }))
  await list.run({ op: 'memory', status: 'candidate', query: 'a&b', cursor: 'b' })
  assert.equal(list.visits[0].path, 'settings/memory?status=candidate&query=a%26b&cursor=b')
  const memory = fixture(gateway({ id: 'item' }))
  await memory.run({ op: 'edit', id: 'item', content: 'edited', expectedVersion: 2 })
  assert.deepEqual(memory.visits[0].body, { action: 'edit', expectedVersion: 2, content: 'edited' })
})

test('engine write checks server and applied receipt and never replays a failed save', async () => {
  const { run, visits } = fixture({ serverId: 'server', outcomes: [{ providerId: 'engine', field: 'enabled', state: 'notApplied' }] })
  await assert.rejects(run({ op: 'engine', id: 'engine', enabled: true }), /ENGINE_NOT_APPLIED/)
  assert.deepEqual(visits, [{ path: 'provider-settings/engines', body: { serverId: 'server',
    changes: [{ providerId: 'engine', before: { enabled: false }, values: { enabled: true } }] } }])
})

test('session capability updates carry a revision, reject stale receipts and use a single write', async () => {
  const fields = abilityChange.parse({ id: 'mcp:1', kind: 'mcp', expectedResourceVersion: 4, disabled: false })
  assert.equal(abilityChange.safeParse({ ...fields, expectedResourceVersion: -1 }).success, false)
  assert.equal(abilityChange.safeParse({ ...fields, reset: true }).success, false)
  const result = { resourceVersion: 5, abilities: [{ id: 'mcp:1', name: 'Computer Use', kind: 'mcp', disabled: false, available: true }] }
  let calls = 0
  const call = async (path: string, body?: object) => {
    calls++
    assert.equal(path, 'sessions/owner%3A1/inspector/commands')
    const { requestId, action, fields: posted } = body as { requestId: string; action: string; fields: object }
    assert.equal(action, 'abilities.update')
    assert.deepEqual(posted, fields)
    return calls === 1 ? { status: 'completed', requestId, inspectorResult: { preferences: result } } :
      { status: 'failed', requestId, errorCode: 'RESOURCE_VERSION_CONFLICT' }
  }
  assert.deepEqual(await changeAbility({ call }, 'owner:1', fields), result)
  await assert.rejects(changeAbility({ call }, 'owner:1', fields), /RESOURCE_VERSION_CONFLICT/)
  assert.equal(calls, 2)
})

test('workspace engine defaults bind exact target, preserve disabled budget and never return a credential', async () => {
  const before = { limit: 3, enabled: false }
  const { api, visits } = fixture({ serverId: 'peer', readOnly: false, enabled: false, limit: 7 })
  const edit = preferenceAction.parse({ op: 'saveBudget', enabled: false, limit: 7, before })
  await assert.rejects(preferences(api, host, host.scope, true, edit), /CAPABILITY_UNSUPPORTED/)
  assert.equal(visits.length, 0)
  const saved = await preferences(api, host, host.scope, true, edit, 'peer')
  assert.equal(saved.budget?.enabled, false)
  assert.deepEqual(visits, [{ path: 'settings/verification-budget', body: { serverId: 'peer', enabled: false, limit: 7, before } }])
  await assert.rejects(preferences(api, host, host.scope, true, { op: 'budget' }, 'other'), /TARGET_CHANGED/)
  assert.equal(preferenceAction.safeParse({ ...edit, serverId: 'spoofed' }).success, false)
  const value = { mode: 'api', providerId: '', model: 'text', reasoning: '', baseURL: 'https://example.invalid', hasApiKey: true }
  const model = fixture({ serverId: 'server', revision: 'v1', readOnly: false, canEditAPI: true, value: { ...value, apiKey: 'redact' } })
  const reply = await model.run({ op: 'foundation' })
  assert.deepEqual(reply.foundation?.value, value)
  assert.ok(!JSON.stringify(reply).includes('redact'))
})

test('scene writes reject arbitrary fields and cannot override shadow permissions', () => {
  const permissions = { sandbox: 'workspace-write', approvalPolicy: 'on-request' }
  const body = { op: 'saveCreation', value: { scenes: { shadow: { providerId: 'p' } } },
    permissions, permissionOverrides: { childTask: permissions }, revision: 'base' }
  assert.ok(preferenceAction.safeParse(body).success)
  for (const extra of [{ permissionOverrides: { shadow: permissions } }, { value: { apiKey: 'secret' } }, { route: 'settings' }]) {
    assert.equal(preferenceAction.safeParse({ ...body, ...extra }).success, false)
  }
})

test('memory history and exact version rollback are local, checked and redacted',async () => {
  const id = 'memory:1'
  const {api,visits,run} = fixture(gateway({id,version:4,history:[{id:'a:1',action:'update',createdAt:'now',previousContent:'prior',actorId:'private'}]}))
  const input = {op:'memoryHistory' as const,id,expectedVersion:4}
  const local = {...host,local:true}
  await assert.rejects(run(input),/CAPABILITY_UNSUPPORTED/)
  await assert.rejects(preferences(api,local,local.scope,true,input),/CAPABILITY_UNSUPPORTED/)
  assert.equal(visits.length,0)
  const response = await preferences(api,local,local.scope,false,input)
  assert.equal(response.audit?.history[0].previousContent,'prior')
  assert.ok(!JSON.stringify(response).includes('private'))
  await assert.rejects(preferences(api,local,local.scope,false,{...input,expectedVersion:3}),/TARGET_CHANGED/)
  const action = {...input,op:'rollbackMemory' as const,confirmed:true as const,auditId:'a:1'}
  assert.equal(preferenceAction.safeParse({...action,confirmed:false}).success,false)
  await preferences(api,local,local.scope,false,action)
  assert.deepEqual(visits.at(-1),{path:'settings/memory/memory%3A1/rollback',body:{expectedVersion:4,auditId:'a:1',confirmed:true}})
})

test('memory filters cannot return another owner, and task writes require the selected source',async () => {
  const {api,visits} = fixture(gateway({items:[{id:'m',ownerType:'agent',ownerId:'agent:1',content:'ok',kind:'fact',version:1,reviewable:false}],nextCursor:null}))
  const local = {...host,local:true}
  const owner = {ownerType:'workerSession' as const,ownerId:'session:1'}
  await assert.rejects(preferences(api,local,local.scope,false,{op:'memory',status:'active',query:'',owner}),/TARGET_CHANGED/)
  await assert.rejects(preferences(api,local,local.scope,false,{op:'newMemory',...owner,kind:'fact',content:'hello',requestId:'request'}),/TARGET_CHANGED/)
  assert.equal(visits.length,1)
})

test('merging and restoring memory require a local owner, confirmation and matching identities',async () => {
  const local = {...host,local:true}
  const {api,visits} = fixture(gateway({id:'result'}))
  const body = {confirmed:true as const,content:'merged',requestId:'b7c93770-4fbf-4ac1-9fe4-9d4058216434',
    sources:[{id:'m:1',expectedVersion:2},{id:'m:2',expectedVersion:3}]}
  const merge = {op:'mergeMemory' as const,...body}
  assert.equal(preferenceAction.safeParse({...merge,confirmed:false}).success,false)
  assert.equal(preferenceAction.safeParse({...merge,sources:[body.sources[0]]}).success,false)
  const restore = {op:'restoreMemory' as const,id:'result',expectedVersion:1,confirmed:true as const}
  const undo = {...restore,op:'undoMerge' as const,auditId:'audit:1'}
  for (const action of [merge,restore,undo]) {
    await assert.rejects(preferences(api,host,host.scope,false,action),/CAPABILITY_UNSUPPORTED/)
    await assert.rejects(preferences(api,local,local.scope,true,action),/CAPABILITY_UNSUPPORTED/)
  }
  await assert.rejects(preferences(api,local,local.scope,false,{...merge,sources:body.sources.map(() => body.sources[0])}),/INVALID_INPUT/)
  assert.equal(visits.length,0)
  for (const action of [merge,restore,undo]) await preferences(api,local,local.scope,false,action)
  assert.deepEqual(visits,[{path:'settings/memory/m%3A1/merge',body},
    {path:'settings/memory/result/restore',body:{expectedVersion:1,confirmed:true}},
    {path:'settings/memory/result/undo-merge',body:{expectedVersion:1,confirmed:true,auditId:'audit:1'}}])
  const revoked = {op:'memory' as const,status:'revoked' as const,query:''}
  const stale = fixture(gateway({items:[{id:'m',ownerType:'global',content:'old',kind:'fact',version:2,reviewable:false}],nextCursor:null}))
  await assert.rejects(stale.run(revoked),/CAPABILITY_UNSUPPORTED/)
  await assert.rejects(preferences(stale.api,local,local.scope,false,revoked),/TARGET_CHANGED/)
  await assert.rejects(preferences(api,local,local.scope,false,{...undo,id:'stale'}),/TARGET_CHANGED/)
})

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { roleName } from '../bridge/roleName'
import { id } from '../client/session'
import type { Connection } from './connection'
import type { Host } from '../bridge/api'
import { sessionPath } from './host'

const named = z.object({ id, name: z.string() })
const enabled = named.extend({ enabled: z.boolean() })
const roleFields = {
  name: z.string().regex(roleName),
  description: z.string().max(8192), systemPrompt: z.string().max(65536), skillIds: z.array(id).max(1024)
}
const role = named.extend({ description: z.string().nullish().transform(s => s ?? ''),
  systemPrompt: z.string().nullish().transform(s => s ?? ''), updatedAt: id, skillIds: z.array(id), mcpIds: z.array(id) })
const proxyField = z.string().max(2048).optional()
const proxy = z.strictObject({ id: z.enum(['codex','choiceParser','pty']), enabled: z.boolean(), revision: id,
  httpProxy: proxyField, httpsProxy: proxyField, allProxy: proxyField, noProxy: proxyField })
const bot = enabled.extend({ running: z.boolean(), connected: z.boolean() })
const gateway = z.object({ bots: z.array(bot), trustedWorkspaceCount: z.int().nonnegative() })
const memory = z.object({ items: z.array(z.object({ id, ownerType: z.string(), content: z.string(),
  kind: z.string(), version: z.int().positive(), reviewable: z.boolean() })).max(50), nextCursor: z.string().nullable() })

export const preferenceAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('role'), id }),
  z.strictObject({ op: z.literal('newRole'), ...roleFields }),
  z.strictObject({ op: z.literal('saveRole'), ...roleFields, id, expectedUpdatedAt: id, expectedSkillIds: z.array(id).max(1024) }),
  z.strictObject({ op: z.literal('mcps') }),
  z.strictObject({ op: z.literal('mcp'), id, enabled: z.boolean(), roleId: id.optional() }),
  z.strictObject({ op: z.literal('gateway') }),
  z.strictObject({ op: z.literal('bot'), id, enabled: z.boolean() }),
  z.strictObject({ op: z.literal('proxy') }),
  z.strictObject({ op: z.literal('saveProxy'), profile: proxy }),
  z.strictObject({ op: z.literal('memory'), status: z.enum(['active','candidate']),
    query: z.string().max(256), cursor: z.string().min(1).max(2048).optional(), roleId: id.optional() }),
  z.strictObject({ op: z.literal('review'), id, expectedVersion: z.int().positive(), action: z.enum(['confirm','reject','revoke']) }),
  z.strictObject({ op: z.literal('edit'), id, expectedVersion: z.int().positive(), content: z.string().trim().min(1).max(32768) }),
  z.strictObject({ op: z.literal('engine'), id, enabled: z.boolean() })
])
export type PreferenceAction = z.infer<typeof preferenceAction>
export type RoleSettings = z.infer<typeof role>
export type ProxySettings = z.infer<typeof proxy>
export type PreferenceReply = {
  role?: RoleSettings; mcps?: z.infer<typeof enabled>[]; gateway?: z.infer<typeof gateway>
  proxy?: ProxySettings[]; memory?: z.infer<typeof memory>; saved?: string
}

const enc = encodeURIComponent
const saved = z.object({ id })
function confirm(actual: string, expected: string) {
  if (actual !== expected) throw Error('TARGET_CHANGED')
  return { saved: actual }
}

// A settings write always addresses the direct host shown in the panel.
// Workspace grants carry no device-management authority.
export async function preferences(api: Pick<Connection,'call'|'serverID'|'put'>, host: Host, scope: string,
  delegated: boolean, input: PreferenceAction): Promise<PreferenceReply> {
  if (host.scope !== scope) throw Error('TARGET_CHANGED')
  if (delegated || host.demo || host.readOnly || !host.online) throw Error('CAPABILITY_UNSUPPORTED')
  async function send<T>(path: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    return z.object({ schemaVersion: z.literal(1), value: schema }).parse(await api.call('settings/' + path, body)).value
  }
  switch (input.op) {
    case 'role': {
      const data = await send('roles/' + enc(input.id), role)
      confirm(data.id, input.id)
      return { role: data }
    }
    case 'newRole': {
      const { op, ...fields } = input
      return { saved: (await send('roles', saved, { ...fields, requestId: randomUUID() })).id }
    }
    case 'saveRole': {
      const { op, id, ...fields } = input
      return confirm((await send('roles/' + enc(id), saved, { ...fields, requestId: randomUUID() })).id, id)
    }
    case 'mcps': return { mcps: await send('mcps', z.array(enabled)) }
    case 'mcp': {
      const root = input.roleId ? 'roles/' + enc(input.roleId) + '/' : ''
      return confirm((await send(root + 'mcps/' + enc(input.id), saved, { enabled: input.enabled })).id, input.id)
    }
    case 'gateway': return { gateway: await send('gateway', gateway) }
    case 'bot': return confirm((await send('gateway/' + enc(input.id), bot, { enabled: input.enabled })).id, input.id)
    case 'proxy': return { proxy: await send('proxy', z.array(proxy)) }
    case 'saveProxy': return confirm((await send('proxy', proxy, input.profile)).id, input.profile.id)
    case 'memory': {
      const query = new URLSearchParams({ status: input.status, query: input.query })
      if (input.cursor) query.set('cursor', input.cursor)
      if (input.roleId) query.set('roleId', input.roleId)
      return { memory: await send('memory?' + query, memory) }
    }
    case 'edit':
    case 'review': {
      const { op, id, ...fields } = input
      return confirm((await send('memory/' + enc(id), saved, op === 'edit' ? { ...fields, action: 'edit' } : fields)).id, id)
    }
    case 'engine': {
      if (!api.serverID) throw Error('TARGET_CHANGED')
      const row = z.object({ serverId: id, outcomes: z.array(z.object({ providerId: id, field: z.literal('enabled'),
        state: z.literal('applied') })).length(1) }).safeParse(await api.put('provider-settings/engines', {
          serverId: api.serverID, changes: [{ providerId: input.id, before: { enabled: !input.enabled }, values: { enabled: input.enabled } }]
        }))
      if (!row.success || row.data.serverId !== api.serverID) throw Error('ENGINE_NOT_APPLIED')
      return confirm(row.data.outcomes[0].providerId, input.id)
    }
  }
}

export const abilityList = z.object({ resourceVersion: z.int().nonnegative(),
  abilities: z.array(named.extend({ kind: z.enum(['skill','mcp']), disabled: z.boolean(), available: z.boolean() })) })
export const abilityChange = z.strictObject({ kind: z.enum(['skill','mcp']), id, disabled: z.boolean(),
  expectedResourceVersion: z.int().nonnegative() })
export type AbilityChange = z.infer<typeof abilityChange>
export async function changeAbility(api: Pick<Connection,'call'>, session: string, fields: AbilityChange) {
  const requestId = randomUUID()
  const reply = z.object({ requestId: id, status: z.string(), errorCode: z.string().nullish(),
    inspectorResult: z.object({ preferences: abilityList }).nullish() })
    .parse(await api.call(sessionPath(session) + 'inspector/commands', { action: 'abilities.update', requestId, fields }))
  if (reply.requestId !== requestId) throw Error('TARGET_CHANGED')
  if (reply.status !== 'completed' || !reply.inspectorResult) throw Error(reply.errorCode || 'INSPECTOR_OUTCOME_UNCERTAIN')
  const result = reply.inspectorResult.preferences
  if (result.resourceVersion !== fields.expectedResourceVersion + 1 ||
      !result.abilities.some(a => a.id === fields.id && a.kind === fields.kind && a.disabled === fields.disabled))
    throw Error('RESOURCE_VERSION_CONFLICT')
  return result
}

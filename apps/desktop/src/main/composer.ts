import { uiText } from '../bridge/locale'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ModelChange, ModelSettings } from '../bridge/api'

const key = z.string().trim().min(1).max(256)
const optional = key.nullish()
const capability = z.object({ available: z.boolean(), reason: z.string().nullish() }).nullish()
const choice = z.object({ id: key, name: z.string().max(512) })
const configuration = z.object({
  providerId: optional, routingVersion: z.int().nonnegative().nullish(),
  schemaVersion: z.literal(1), sessionId: z.string(), modelCatalogScope: z.string().nullish(),
  defaultModel: optional, defaultReasoningLevel: optional,
  currentModel: optional, currentReasoningLevel: optional, currentServiceTier: optional,
  models: z.array(choice.extend({
    audioInput: z.boolean().optional(), reasoningLevels: z.array(key).default([]), defaultReasoningLevel: optional,
    serviceTiers: z.array(choice).default([])
  })).max(2000),
  switchModel: capability, switchReasoning: capability, switchServiceTier: capability
})

function restriction(action: z.infer<typeof capability>) {
  if (action?.available) return undefined
  switch (action?.reason) {
    case 'SESSION_BUSY': case 'ACCESS_DENIED': case 'SESSION_NOT_READY': return action.reason
    default: return 'CAPABILITY_UNSUPPORTED'
  }
}

const target = z.object({ sessionId: key, logicalSessionId: key.nullish(), routingVersion: z.int().nonnegative().nullish(), providerId: optional })

export function composerRoute(id: string, capabilities: unknown) {
  const route = target.partial().parse(capabilities)
  if (route.sessionId && route.sessionId !== id && route.logicalSessionId !== id) throw Error('TARGET_CHANGED')
  return { runtime: route.sessionId ?? id, owner: route.logicalSessionId ?? id,
    version: route.routingVersion, provider: route.providerId }
}

// Authenticated desktop and SSH owners must write to the logical Session.
// A paired catalog deliberately omits the routing version.
export function modelRequest(route: ReturnType<typeof composerRoute>, raw: unknown, change: ModelChange) {
  const catalog = target.parse(raw)
  const settings = settingsFor(route.runtime, raw)
  checkChange(settings, change)
  const body = { [change.field]: change.value }
  if (catalog.routingVersion === undefined && catalog.providerId == null) return body
  if (route.version == null || route.version !== catalog.routingVersion || !route.provider || route.provider !== catalog.providerId)
    throw Error('STALE_SESSION_ROUTE')
  return { ...body, expectedRoutingVersion: route.version }
}

// Only the selected model's options cross the bridge. The paired-device
// endpoint accepts one field per request and has no general provider switch.
export function settingsFor(id: string, raw: unknown): ModelSettings {
  const result = configuration.safeParse(raw)
  if (!result.success) throw new Error('INVALID_CONFIGURATION')
  const c = result.data
  if (c.sessionId !== id) throw new Error('TARGET_CHANGED')
  const model = c.currentModel ?? c.defaultModel ?? undefined
  const item = c.models.find(m => m.id === model)
  const levels = item?.reasoningLevels ?? []
  const reasoningLevel = c.currentReasoningLevel ?? item?.defaultReasoningLevel ?? c.defaultReasoningLevel ?? undefined
  const serviceTier = c.currentServiceTier ?? 'default'
  const tiers = [...(item?.serviceTiers ?? [])]
  // A catalog may drop Fast while it is still selected. Keep the way back.
  if ((tiers.length || serviceTier !== 'default') && !tiers.some(t => t.id === 'default')) {
    tiers.unshift({ id: 'default', name: uiText('标准', "Standard") })
  }
  const current = { model, reasoningLevel, serviceTier }
  const settings = {
    current, ...(item?.audioInput && { audioInput: true }), models: c.models.map(({ id, name }) => ({ id, name: name || id })), levels, tiers,
    blocked: { model: restriction(c.switchModel), reasoningLevel: restriction(c.switchReasoning),
      serviceTier: restriction(c.switchServiceTier) }
  }
  // Detect stale choices from another window without exposing the server scope.
  const revision = createHash('sha256').update(JSON.stringify([id, c.modelCatalogScope, c.providerId, c.routingVersion, current])).digest('hex')
  return { ...settings, revision }
}

export function checkChange(settings: ModelSettings, change: ModelChange) {
  const { field, value } = change
  const reason = settings.blocked[field]
  if (reason) throw new Error(reason)
  if (settings.revision !== change.revision) throw new Error('CONFIGURATION_CHANGED')
  const valid = field === 'model' ? settings.models.some(v => v.id === value) :
    field === 'reasoningLevel' ? settings.levels.includes(value) : settings.tiers.some(v => v.id === value)
  if (!valid || settings.current[field] === value) throw new Error('INVALID_CONFIGURATION')
}

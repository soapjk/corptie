import type { Host } from './api'

export type Device = Host & {
  id: string
  deferred?: boolean
  kind: 'demo' | 'direct' | 'workspace' | 'projects'
}
export type Selection = string[] | null
export type Directory = {
  devices: Device[]
  selection: Selection
  error?: 'discovery' | 'authorization' | 'preference'
}
export const includes = (selection: Selection, id: string) => selection === null || selection.includes(id)
export function normalize(request: Selection, available: string[], complete = true): Selection {
  if (!request?.length) return null
  const allowed = new Set(available)
  const ids = [...new Set(request)].filter(id => id && (!complete || allowed.has(id)))
  return !ids.length || (complete && ids.length === allowed.size) ? null : ids.sort()
}
export function toggleDevice(selection: Selection, id: string, available: string[], complete = true) {
  const next = new Set(selection ?? available)
  if (!next.delete(id)) next.add(id)
  return normalize([...next], available, complete)
}

// Stable device IDs only identify a preference. IPC routes are per-grant random
// scopes. A raw server ID cannot contain a slash, even after decoding.
export function scoped(scope: string, raw: string) { return scope + '/' + raw }
export function scopeOf(value: string) { return value.split('/', 1)[0] }
export function rawID(value: string) { return value.slice(value.indexOf('/') + 1) }

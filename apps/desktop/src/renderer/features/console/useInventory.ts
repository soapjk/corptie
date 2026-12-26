import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Listing, SessionChange } from '../../../bridge/api'
import { scoped, scopeOf, type Device } from '../../../bridge/devices'
import { explain } from '../../ui/common'
import { combine, projectRow, sessionRow } from './inventory'

export async function readProjects(d: Device, cursor: string | null) {
  const page = await window.desktop.projects(cursor, d.scope)
  return { ...page, items: page.items.map(row => projectRow(d, row)) }
}
function sessions(archived: boolean) {
  return async (d: Device, cursor: string | null) => {
    if (d.kind === 'projects') return { items: [], nextCursor: null }
    const page = await window.desktop.sessions(cursor, archived, d.scope)
    return { ...page, items: page.items.map(row => sessionRow(d, row, archived)) }
  }
}
export const readSessions = sessions(false)
export const readArchive = sessions(true)
export async function readChatBots(d: Device) {
  const { agents } = await window.desktop.catalog(null, undefined, d.scope)
  return { items: agents.map(a => ({ id: scoped(d.scope, a.id), name: a.name,
    deviceName: d.demo ? undefined : d.name, deviceId: d.id, deviceIcon: d.deviceIcon })), nextCursor: null }
}
type Page<T> = { items: T[]; cursor?: string | null; busy?: boolean; error?: string }
type Row = { id: string }

// Keep each device's list, error, cursor and request lifetime independent.
// Filter synchronously during render, before an effect can clean up a removed scope.
export function useInventory<T extends Row>(devices: Device[], revision: number,
  read: (d: Device, cursor: string | null) => Promise<Listing<T>>, enabled = true, live: boolean | 'roles' = true) {
  const [pages, set] = useState<Map<string, Page<T>>>(new Map())
  const requests = useRef(new Map<string, symbol>())
  const depth = useRef(new Map<string, number>())
  const pending = useRef(new Set<string>())
  const dirty = useRef(new Set<string>())
  const write = useCallback((scope: string, transform: (prev: Page<T>) => Page<T>) => {
    set(old => new Map(old).set(scope, transform(old.get(scope) ?? { items: [] })))
  }, [])
  const fetch = useCallback(async (device: Device, cursor: string | null = null) => {
    const { scope } = device
    const token = Symbol()
    requests.current.set(scope, token)
    pending.current.add(scope)
    write(scope, prev => ({ ...prev, busy: true, error: undefined }))
    try {
      // Preserve the user's loaded window when an insertion moves page boundaries.
      let next: string | null = cursor
      let count = 0
      const limit = cursor ? 1 : depth.current.get(scope) ?? 1
      const rows: T[] = []
      do {
        const page: Listing<T> = await read(device, next)
        if (requests.current.get(scope) !== token) return
        rows.push(...page.items)
        next = page.nextCursor === next ? null : page.nextCursor
        count++
      } while (next && count < limit)
      depth.current.set(scope, (cursor ? depth.current.get(scope) ?? 1 : 0) + count)
      write(scope, prev => ({ items: combine(cursor ? prev.items : [], rows), cursor: next }))
    } catch (e) {
      if (requests.current.get(scope) === token)
        write(scope, prev => ({ ...prev, busy: false, error: device.name + ' · ' + explain(e) }))
    } finally {
      if (requests.current.get(scope) === token) {
        pending.current.delete(scope)
        if (dirty.current.delete(scope)) void fetch(device)
      }
    }
  }, [read, write])
  const refresh = useCallback(() => {
    if (enabled) for (const device of devices) void fetch(device)
  }, [devices, enabled, fetch])
  const last = useRef(-1)
  useEffect(() => {
    const keep = new Set(enabled ? devices.map(d => d.scope) : [])
    for (const scope of requests.current.keys()) if (!keep.has(scope)) {
      requests.current.delete(scope)
      depth.current.delete(scope)
      pending.current.delete(scope)
      dirty.current.delete(scope)
    }
    set(prev => [...prev.keys()].some(k => !keep.has(k)) ? new Map([...prev].filter(([k]) => keep.has(k))) : prev)
    if (enabled) for (const d of devices)
      if (last.current !== revision || !requests.current.has(d.scope)) void fetch(d)
    last.current = revision
  }, [devices, revision, enabled, fetch])
  useEffect(() => {
    if (!enabled || !live) return
    return window.desktop.onEvent(event => {
      if (event.kind !== 'inventoryChanged') return
      if (live === 'roles' ? !event.changes : event.changes === 'roles') return
      const device = devices.find(d => d.scope === event.scope)
      if (!device) return
      if (pending.current.has(device.scope)) dirty.current.add(device.scope)
      else void fetch(device)
    })
  }, [devices, enabled, live, fetch])
  useEffect(() => () => requests.current.clear(), [])
  const items = useMemo(() => devices.flatMap(d => pages.get(d.scope)?.items ?? []), [pages, devices])
  function include(row: T) {
    const scope = scopeOf(row.id)
    if (!requests.current.has(scope)) return
    write(scope, prev => prev.items.some(item => item.id === row.id)
      ? prev : { ...prev, items: [row, ...prev.items] })
  }
  function update(id: string, change: SessionChange) {
    const scope = scopeOf(id)
    if (!requests.current.has(scope)) return
    requests.current.set(scope, Symbol())
    pending.current.delete(scope)
    dirty.current.delete(scope)
    write(scope, prev => ({ ...prev, busy: false, items: change.action === 'archive' ? prev.items.filter(row => row.id !== id) :
      prev.items.map(row => row.id === id ? { ...row, title: change.title } : row) }))
  }
  const patch = useCallback((id: string, transform: (row: T) => T) => {
    const scope = scopeOf(id)
    if (!requests.current.has(scope)) return
    write(scope, prev => ({ ...prev, items: prev.items.map(row => row.id === id ? transform(row) : row) }))
  }, [write])
  function reload(device: Device) {
    if (requests.current.has(device.scope)) void fetch(device)
  }
  const errors = devices.flatMap(d => pages.get(d.scope)?.error ?? [])
  const busy = enabled && devices.some(d => !pages.has(d.scope) || pages.get(d.scope)?.busy)
  const more = devices.filter(d => pages.get(d.scope)?.cursor && !pages.get(d.scope)?.busy)
  function next(scope?: string) {
    for (const device of more) if (!scope || scope === device.scope) void fetch(device, pages.get(device.scope)?.cursor)
  }
  return { items, error: errors.join(' · '), busy, include, update, patch, reload, refresh, next, more: more.length > 0,
    hasMore: (scope: string) => more.some(d => d.scope === scope) }
}

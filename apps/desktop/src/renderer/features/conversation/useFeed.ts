import { baseline } from '../../app/baseline'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Update } from '../../../bridge/api'
import { explain } from '../../ui/common'
import { around, first, prepend, update, type View } from './timeline'

export function useFeed(id: string, scope: string, anchor?: { id: string; nonce: number }, floating = false) {
  const [data, set] = useState<View>()
  const [error, fail] = useState('')
  const [attempt, change] = useState(0)
  const dismissed = useRef<number | undefined>(undefined)
  const [jump, move] = useState<string>()
  const pending = useRef(false)
  const version = useRef(0)
  const api = window.desktop
  const [quick, recommend] = useState<string[]>([])
  useEffect(() => {
    let alive = true, ready = false, frame = 0
    const events: Update[] = []
    const started = baseline?.accepts(scope) ? performance.now() : undefined
    let updateStart: number | undefined
    const flush = () => {
      frame = 0
      const batch = events.splice(0)
      if (alive && batch.length) set(current => current && batch.reduce(update, current))
      if (updateStart !== undefined) {
        baseline?.afterFrame('stream', updateStart, () => alive)
        updateStart = undefined
      }
    }
    const off = api.onEvent(e => {
      if (e.kind !== 'feed' || e.value.interactionState || e.scope !== scope || e.value.sessionId !== id) return
      if (e.value.reset) { ++version.current; pending.current = false }
      if (baseline?.accepts(scope) && ready && updateStart === undefined && e.value.live
          && e.value.active && !e.value.reset && e.value.items.length) updateStart = performance.now()
      events.push(e.value)
      if (ready && !frame) frame = requestAnimationFrame(flush)
    })
    set(undefined); move(undefined); fail('')
    api.subscribe(id).then(feed => {
      if (!alive) return
      set(first(feed)); ready = true; flush()
      if (started !== undefined && feed.live && !feed.error && baseline?.accepts(scope))
        baseline.afterFrame('subscription', started, () => alive)
      if (!floating) void api.quick(id).then(v => { if (alive) recommend(v) }).catch(() => {})
    }).catch(e => { if (alive) fail(explain(e)) })
    return () => {
      alive = false; ++version.current; pending.current = false
      cancelAnimationFrame(frame); off(); void api.unsubscribe(id).catch(() => {})
    }
  }, [api, id, scope, attempt, floating])
  const loaded = !!data
  useEffect(() => {
    if (!anchor || !loaded || dismissed.current === anchor.nonce) return
    const sequence = ++version.current
    pending.current = false
    api.history(id, anchor.id, true).then(result => {
      if (version.current !== sequence) return
      set(v => v && around(v, result)); move(anchor.id)
    }).catch(e => { if (version.current === sequence) fail(explain(e)) })
  }, [id, anchor, api, loaded, attempt])
  const before = data?.before
  const earlier = useCallback(async () => {
    if (!before || pending.current) return
    pending.current = true
    const sequence = version.current
    try {
      const page = await api.history(id, before, false)
      if (version.current === sequence) {
        set(v => v?.before === before ? prepend(v, page) : v)
        fail('')
      }
    } catch (e) { if (version.current === sequence) fail(explain(e)) }
    finally { if (version.current === sequence) pending.current = false }
  }, [before, api, id])
  const resume = useCallback(() => {
    dismissed.current = anchor?.nonce
    ++version.current
    pending.current = false
    move(undefined)
    set(v => v?.latest ?? v)
  }, [anchor])
  return { data, error, earlier, quick, jump, resume, retry: () => {
    dismissed.current = anchor?.nonce
    change(n => n + 1)
  } }
}

import type { Feed, Message, Page, Update } from '../../../bridge/api'

export type View = Feed & { first: number; hidden: Set<string>; isolated: boolean; latest?: View }
export const startIndex = 1_000_000
export function first(feed: Feed): View {
  return { ...feed, first: startIndex, hidden: new Set(), isolated: false }
}
export function update(view: View, event: Update): View {
  if (view.sessionId !== event.sessionId) return view
  if (event.reset) return first({ ...event, before: event.before ?? null })
  // Keep one live window while the reader inspects a search result. Returning
  // to the tail must not unsubscribe or interrupt the current turn.
  if (view.latest) view = { ...view, latest: update(view.latest, event) }
  const { items, removed, before, ...meta } = event
  if (!items.length && !removed.length) return { ...view, ...meta }
  if (!removed.length && items.length === 1 && view.items.at(-1)?.id === items[0].id) {
    const rows = view.items.slice()
    rows[rows.length - 1] = items[0]
    return { ...view, ...meta, items: rows }
  }
  const hidden = new Set(view.hidden)
  for (const id of removed) hidden.add(id)
  for (const m of items) hidden.delete(m.id)
  const rows = new Map(view.items.map(m => [m.id, m]))
  for (const id of removed) rows.delete(id)
  for (const m of items) if (!view.isolated || rows.has(m.id)) rows.set(m.id, m)
  const cursor = view.before && !hidden.has(view.before) ? view.before :
    view.before ? before ?? null : null
  return { ...view, ...meta, items: [...rows.values()], hidden, before: cursor }
}
export function prepend(view: View, page: Page) {
  const ids = new Set(view.items.map(m => m.id))
  const earlier = page.items.filter(m => {
    if (ids.has(m.id) || view.hidden.has(m.id)) return false
    ids.add(m.id)
    return true
  })
  return { ...view, items: earlier.concat(view.items), before: page.before === view.before ? null : page.before,
    first: view.first - earlier.length }
}
export function around(view: View, page: Page): View {
  const current = new Map(view.items.map(m => [m.id, m]))
  const items: Message[] = []
  for (const row of page.items) if (!view.hidden.has(row.id)) items.push(current.get(row.id) ?? row)
  return { ...view, ...page, items, isolated: true, latest: view.latest ?? view, first: startIndex }
}

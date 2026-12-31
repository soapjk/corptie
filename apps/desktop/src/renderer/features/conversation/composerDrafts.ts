import type { Mention } from '../../../bridge/api'
import type { Recording } from './VoiceRecorder'

type Content = { text: string; files: File[]; mentions: Mention[]; voice?: Recording; runAt?: string }
export type Draft = Content & { request?: string; waiting?: Content[] }
const empty: Draft = { text: '', files: [], mentions: [] }
const drafts = new Map<string, Draft>()
const listeners = new Set<() => void>()

export function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function readDraft(key: string) { return drafts.get(key) ?? empty }

export function clearDrafts(scope?: string) {
  if (!scope) drafts.clear()
  else for (const key of drafts.keys()) if (key.startsWith(scope + '/')) drafts.delete(key)
  for (const fn of listeners) fn()
}

function hasContent(value: Content) {
  return !!(value.text || value.files.length || value.mentions.length || value.voice || value.runAt != null)
}

export function save(key: string, value: Draft) {
  const hadDraft = drafts.has(key)
  if (value.request || value.waiting?.length || hasContent(value)) drafts.set(key, value)
  else drafts.delete(key)
  // Share presence across windows, never the draft contents.
  if (hadDraft !== drafts.has(key)) void window.desktop.draftState(key, !hadDraft).catch(() => {})
  for (const fn of listeners) fn()
}

// A reopened discussion keeps its original role and provider. Do not send a
// creation form's input under that binding without a new, explicit send.
export function seedDraft(key: string, text: string, files: File[],
  { created, sendFirst, follow }: { created: boolean; sendFirst: boolean; follow: boolean }) {
  if (!text.trim() && !files.length) return 'empty'
  const existing = drafts.get(key)
  const incoming = { ...empty, text, files }
  if (existing) {
    save(key, { ...existing, waiting: [...(existing.waiting ?? []), incoming] })
    return 'conflict'
  }
  save(key, incoming)
  return created && sendFirst && follow ? 'send' : 'draft'
}

export function switchDraft(key: string) {
  const { waiting, request, ...current } = readDraft(key)
  if (request || !waiting?.length) return
  const [next, ...rest] = waiting
  if (hasContent(current)) rest.push(current)
  save(key, { ...next, waiting: rest })
}

export function finishDraft(key: string, request: string, accepted: boolean) {
  const current = drafts.get(key)
  if (current?.request !== request) return false
  save(key, accepted ? { ...empty, waiting: current.waiting } : { ...current, request: undefined })
  return true
}

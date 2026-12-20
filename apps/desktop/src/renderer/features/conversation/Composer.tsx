import { memo, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { ArrowUp, AtSign, CalendarClock, Check, CircleStop, ImagePlus, Square, X } from 'lucide-react'
import type { Feed, ImageDraft, Mention, Project, Session } from '../../../bridge/api'
import { cn, explain, IconButton } from '../../ui/common'
import { ModelPicker } from './ModelPicker'
import { kindNames, Mentions, UsageButton } from './ComposerOptions'
import { VoiceRecorder, type Recording } from './VoiceRecorder'
import type { Insert } from './MessageRow'

type Draft = { text: string; files: File[]; mentions: Mention[]; voice?: Recording; runAt?: string; request?: string }
const empty: Draft = { text: '', files: [], mentions: [] }
const drafts = new Map<string, Draft>()
const listeners = new Set<() => void>()
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function clearDrafts() { drafts.clear() }
// Seed only a newly acknowledged, device-scoped session in this renderer.
// Opening a session never sends its draft or overwrites an existing one.
export function seedDraft(key: string, text: string) {
  if (text.trim() && !drafts.has(key)) save(key, { ...empty, text })
}
function save(key: string, value: Draft) {
  if (value.text || value.files.length || value.request || value.mentions.length || value.voice || value.runAt != null)
    drafts.set(key, value)
  else drafts.delete(key)
  for (const fn of listeners) fn()
}

function readImage(file: File) {
  return new Promise<ImageDraft>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('IMAGE_READ_FAILED'))
    reader.onload = () => resolve({ fileName: file.name, dataBase64: String(reader.result).split(',')[1] })
    reader.readAsDataURL(file)
  })
}
const Playback = memo(function Playback({ data }: { data: string }) {
  return <audio controls aria-label="试听录音" src={'data:audio/wav;base64,' + data}/>
})
function Thumbnail({ file }: { file: File }) {
  const [url, show] = useState<string>()
  useEffect(() => {
    const src = URL.createObjectURL(file)
    show(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return <img alt={file.name} src={url}/>
}

export function Composer({ ref, feed, quick, demo, sent, projects, sessions }: {
  ref: Ref<Insert>; feed: Feed; quick: string[]; demo: boolean; sent: () => void
  projects: Project[]; sessions: Session[]
}) {
  const key = feed.sessionId
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const draft = useSyncExternalStore(subscribe, () => drafts.get(key) ?? empty)
  const { text, files, mentions, voice, request, runAt } = draft
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, record] = useState(false)
  const [stopping, stop] = useState<string>()
  const [mentionAt, show] = useState<number>()
  const [sentOnce, setSent] = useState(false)
  const composing = useRef(false)
  const { actions, active, sessionId, live } = feed
  const locked = !live || busy || recording || !!request || !!actions.configuring || !actions.send
  const scheduled = runAt !== undefined
  const filesSize = files.reduce((n,f) => n + f.size, 0)
  const canMention = !locked && !scheduled && actions.mentions && mentions.length < 8
  function edit(patch: Partial<Draft>) {
    const current = drafts.get(key) ?? empty
    if (!current.request && !busy) save(key, { ...current, ...patch })
  }
  useImperativeHandle(ref, () => (value: string, quote: boolean) => {
    if (request || busy) { fail('请先确认上一条消息的发送结果。'); return }
    const next = (text ? text + '\n\n' : '') + (quote ? value.split('\n').map(line => '> ' + line).join('\n') + '\n\n' : value)
    if (next.length > 16000) { fail('加入内容后超过 16,000 字，请选取其中一部分复制。'); return }
    edit({ text: next })
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(next.length, next.length))
  })
  function attach(incoming: File[]) {
    if (!incoming.length || locked) return
    if (!actions.images || scheduled) { fail('当前发送方式不支持图片。'); return }
    if (incoming.length + files.length + Number(!!voice) > 8 ||
        incoming.some(f => !f.size || f.name.length > 256 || !/^image\/(png|jpeg|webp|gif)$/.test(f.type)) ||
        incoming.reduce((n, f) => n + f.size, filesSize) > 20 * 1024 * 1024) {
      fail('最多 8 个附件。图片支持 PNG、JPEG、GIF 和 WebP，合计不超过 20 MB。')
      return
    }
    fail('')
    edit({ files: files.concat(incoming) })
  }
  function complete(id: string, accepted: boolean) {
    const current = drafts.get(key)
    if (current?.request !== id) return
    save(key, accepted ? empty : { ...current, request: undefined })
    if (accepted && input.current) {
      fail(''); sent(); setSent(true)
      setTimeout(() => setSent(false), 1000)
      input.current.focus()
    }
  }
  async function send(value = text) {
    if (locked || composing.current || (!value.trim() && !files.length && !voice) || drafts.get(key)?.request) return
    if (voice && !actions.audio) { fail('设备未开放语音，请移除录音后重试。'); return }
    if (scheduled && !(Date.parse(runAt) > Date.now())) { fail('请选择未来的发送时间。'); return }
    if (voice && actions.model !== voice.model) { fail('模型已变更，请切回录音时的模型或移除语音。'); return }
    const requestId = crypto.randomUUID()
    save(key, { ...draft, text: value, request: requestId })
    setBusy(true); fail('')
    try {
      const images = await Promise.all(files.map(readImage))
      if (drafts.get(key)?.request !== requestId) return
      await window.desktop.command(sessionId, { op: 'send', requestId, text: value, images,
        ...(mentions.length && { mentions }), ...(voice && { voice }),
        ...(scheduled && { schedule: { runAt: new Date(runAt).toISOString() } }) })
      complete(requestId, true)
    } catch (e) {
      if (!/COMMAND_OUTCOME_UNCERTAIN|CONNECTION_FAILED|INVALID_RESPONSE/.test(String(e))) complete(requestId, false)
      fail(explain(e))
    } finally { setBusy(false) }
  }
  async function lookup() {
    if (!request || busy) return
    setBusy(true)
    try {
      const status = await window.desktop.receipt(sessionId, request)
      if (['accepted','completed'].includes(status)) complete(request, true)
      else if (['rejected','failed'].includes(status)) { complete(request, false); fail('未能发送，草稿已保留。') }
      else fail('仍在等待回执，请稍后再查。')
    } catch { fail('暂未获取回执，请核对会话后再操作。') }
    finally { setBusy(false) }
  }
  async function interrupt() {
    if (!active || !actions.stop || !live || stopping === active) return
    stop(active); fail('')
    try { await window.desktop.command(sessionId, { op: 'stop', turnId: active, requestId: crypto.randomUUID() }) }
    catch (e) { fail(explain(e)); stop(undefined) }
  }
  return <div className="compose-wrap" onDragOver={e => e.preventDefault()} onDrop={e => {
    e.preventDefault()
    attach([...e.dataTransfer.files])
  }}>
    {(error || (request && !busy)) && <div className="warning" role="alert">{error || '发送结果待确认。'}
      {request && <button disabled={busy} onClick={lookup}>查询回执</button>}</div>}
    {!actions.send && !active && live && <div className="muted">此设备当前不允许发送消息</div>}
    {quick.length > 0 && <div className="quick">{quick.map((s, i) => <button key={i}
      disabled={locked || !!text || !!files.length || !!voice || scheduled || !!mentions.length}
      title={s} onClick={() => void send(s)}>{s}</button>)}</div>}
    <div className="composer">
      {(!!files.length || !!mentions.length || !!voice || scheduled) && <div className="draft-files">
        {files.map((file, i) => <button key={i} aria-label={'移除图片 ' + file.name} disabled={busy || !!request}
          onClick={() => edit({ files: files.filter((_, j) => i !== j) })}><Thumbnail file={file}/><X size={12}/></button>)}
        {mentions.map((m, i) => <button key={i} disabled={busy || !!request}
          onClick={() => edit({ mentions: mentions.filter((_, j) => i !== j) })}>
          <span className="clip">{kindNames[m.targetType]} · @{m.displayName}</span><X size={12}/></button>)}
        {voice && <><Playback data={voice.dataBase64}/>
          <IconButton label="删除录音" disabled={busy || !!request} onClick={() => edit({ voice: undefined })}><X size={13}/></IconButton></>}
        {scheduled && <><input aria-label="本地发送时间" type="datetime-local" value={runAt} disabled={busy || !!request}
          onChange={e => edit({ runAt: e.target.value })}/>
          <IconButton label="取消定时" onClick={() => edit({ runAt: undefined })}><X size={13}/></IconButton></>}
      </div>}
      <textarea ref={input} rows={1} maxLength={16000} placeholder={demo ? '输入消息，体验本地演示…' : '输入消息…'}
        aria-label="消息" value={text} readOnly={busy || !!request} onChange={e => {
          const { value, selectionStart } = e.currentTarget
          edit({ text: value })
          if (canMention && !composing.current && value.length === text.length + 1 && /(^|\s)@$/.test(value.slice(0, selectionStart)))
            show(selectionStart - 1)
        }}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
          e.preventDefault()
          if (!composing.current && !e.repeat) void send()
        }}
        onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); attach([...e.clipboardData.files]) } }}/>
      <div className={cn('tools', recording && 'recording')}>
        <input ref={picker} hidden type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={e => { attach([...(e.target.files ?? [])]); e.currentTarget.value = '' }}/>
        <IconButton label="添加图片" disabled={locked || !actions.images || scheduled} onClick={() => picker.current?.click()}><ImagePlus size={17}/></IconButton>
        {actions.mentions && <IconButton label="提及" disabled={!canMention} onClick={() => show(-1)}><AtSign size={16}/></IconButton>}
        <ModelPicker id={sessionId} actions={actions} active={active} live={live} disabled={busy || recording || !!request || !!voice}/>
        <UsageButton id={sessionId} actions={actions} live={live}/>
        {actions.schedule && <IconButton label="定时发送" aria-pressed={scheduled}
          disabled={locked || !!files.length || !!mentions.length || !!voice}
          onClick={() => edit({ runAt: scheduled ? undefined : '' })}><CalendarClock size={16}/></IconButton>}
        {actions.audio && !voice && <VoiceRecorder id={sessionId} disabled={locked || scheduled || files.length >= 8}
          busy={recording} onBusy={record} fail={fail} finish={v => edit({ voice: v })}/>}
        {active && <span className="running"><CircleStop size={12}/>{stopping === active ? '等待停止回执' : '执行中'}</span>}
        {active && actions.stop ? <IconButton label="停止当前轮次" className="send" disabled={!live || stopping === active} onClick={interrupt}><Square size={12} fill="currentColor"/></IconButton> :
          <IconButton label={scheduled ? '确认定时发送' : '发送'} className="send" disabled={locked || (!text.trim() && !files.length && !voice)} onClick={() => void send()}>
            {sentOnce ? <Check size={17}/> : scheduled ? <CalendarClock size={17}/> : <ArrowUp size={18}/>}</IconButton>}
      </div>
    </div>
    {mentionAt !== undefined && <Mentions id={sessionId} projects={projects} sessions={sessions} selected={mentions}
      close={() => show(undefined)} pick={m => {
        if (!canMention) return
        edit({ text: mentionAt < 0 ? text : text.slice(0, mentionAt) + text.slice(mentionAt + 1), mentions: [...mentions, m] })
        show(undefined)
        requestAnimationFrame(() => input.current?.focus())
      }}/>}
  </div>
}

import { uiText } from '../../../bridge/locale'
import { memo, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { ArrowUp, AtSign, CalendarClock, Check, CircleStop, ImagePlus, Scissors, Square, X } from 'lucide-react'
import type { Feed, ImageDraft, Mention, Project, Session } from '../../../bridge/api'
import { cn, explain, IconButton, Modal, useLoad, Status } from '../../ui/common'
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
export function clearDrafts(scope?: string) {
  if (!scope) drafts.clear()
  else for (const key of drafts.keys()) if (key.startsWith(scope + '/')) drafts.delete(key)
  for (const fn of listeners) fn()
}
// Seed only a newly acknowledged, device-scoped session in this renderer.
// Only an explicit create-and-send intent can claim this exact, unchanged draft.
export function seedDraft(key: string, text: string, files:File[]) {
  if ((!text.trim() && !files.length) || drafts.has(key)) return false
  save(key, { ...empty, text, files })
  return true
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
  return <audio controls aria-label={uiText("试听录音", "Preview recording")} src={'data:audio/wav;base64,' + data}/>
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

export function imageIssue(existing:File[], incoming:File[], audio = false) {
  if (existing.length + incoming.length + Number(audio) > 8 ||
      incoming.some(f => !f.size || f.name.length > 256 || !/^image\/(png|jpeg|webp|gif)$/.test(f.type)) ||
      [...existing,...incoming].reduce((total,f) => total + f.size,0) > 20 * 1024 * 1024)
    return uiText('最多 8 个附件。图片支持 PNG、JPEG、GIF 和 WebP，合计不超过 20 MB。', "Up to 8 attachments. PNG, JPEG, GIF and WebP images must total 20 MB or less.")
  return ''
}
export function ImagePicker({disabled,attach,editor,fail}:{
  disabled:boolean;attach:(files:File[])=>void;editor:{current:HTMLTextAreaElement|null};fail:(message:string)=>void
}) {
  const [snipping,setSnipping] = useState(false)
  async function snip() {
    if (disabled || snipping || !editor.current) return
    const target = editor.current
    target.focus()
    setSnipping(true)
    try { await window.desktop.snip() }
    catch { if (target.isConnected) fail(uiText('未能启动截图工具。请按 Win + Shift + S 截图，然后按 Ctrl + V 粘贴。', "Could not open Snipping Tool. Use Win + Shift + S and paste with Ctrl + V.")) }
    finally { setSnipping(false) }
  }
  const input = useRef<HTMLInputElement>(null)
  return <>
    <input ref={input} hidden type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif"
      onChange={e => { attach([...(e.target.files ?? [])]); e.currentTarget.value = '' }}/>
    {document.documentElement.dataset.platform === 'win32' &&
      <IconButton label={uiText("截图，完成后按 Ctrl + V 粘贴", "Capture screen, then paste with Ctrl + V")} disabled={disabled || snipping} onClick={snip}><Scissors size={16}/></IconButton>}
    <IconButton label={uiText("添加图片", "Add images")} disabled={disabled} onClick={() => input.current?.click()}><ImagePlus size={17}/></IconButton>
  </>
}
export function DraftImages({files,disabled,change}:{files:File[];disabled:boolean;change:(files:File[])=>void}) {
  return files.map((file,i) => <button type="button" key={i} aria-label={uiText('移除图片 ', "Remove image ") + file.name} disabled={disabled}
    onClick={() => change(files.filter((_, j) => i !== j))}><Thumbnail file={file}/><X size={12}/></button>)
}
export function Composer({ floating, claimFirst, ref, feed, quick, demo, sent, projects, sessions }: {
  floating?:boolean
  claimFirst?: (key: string, text: string, files:File[]) => boolean
  ref: Ref<Insert>; feed: Feed; quick: string[]; demo: boolean; sent: () => void
  projects: Project[]; sessions: Session[]
}) {
  const key = feed.sessionId
  const input = useRef<HTMLTextAreaElement>(null)
  const draft = useSyncExternalStore(subscribe, () => drafts.get(key) ?? empty)
  const { text, files, mentions, voice, request, runAt } = draft
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, record] = useState(false)
  const [stopping, stop] = useState<string>()
  const [mentionAt, show] = useState<number>()
  const [slash, confirmSlash] = useState<{ name: string; arguments: string; text: string }>()
  const [sentOnce, setSent] = useState(false)
  const composing = useRef(false)
  const { actions, active, sessionId, live } = feed
  const locked = !live || busy || recording || !!request || !!actions.configuring || !actions.send
  const scheduled = runAt !== undefined
  const canMention = !floating && !locked && !scheduled && actions.mentions && mentions.length < 8
  function edit(patch: Partial<Draft>) {
    const current = drafts.get(key) ?? empty
    if (!current.request && !busy) save(key, { ...current, ...patch })
  }
  useImperativeHandle(ref, () => (value: string, quote: boolean, restored?: File[]) => {
    const current = drafts.get(key) ?? empty
    if (current.request || busy || recording || composing.current) { fail(uiText('请先结束当前输入或确认上一条消息的发送结果。', "Finish composing or confirm the previous delivery first.")); return }
    if (restored?.length) {
      if (!actions.images || current.runAt != null) { fail(uiText('当前发送方式不支持图片，原草稿已保留。', "This sending mode does not support images. Draft saved.")); return }
      const issue = imageIssue(current.files, restored, !!current.voice)
      if (issue) { fail(issue); return }
    }
    const next = current.text + (current.text && value ? '\n\n' : '') + (quote ? value.split('\n').map(line => '> ' + line).join('\n') + '\n\n' : value)
    if (next.length > 16000) { fail(uiText('加入内容后超过 16,000 字，请选取其中一部分复制。', "That would exceed 16,000 characters. Copy a shorter selection.")); return }
    fail('')
    edit({ text: next, files: restored?.length ? current.files.concat(restored) : current.files })
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(next.length, next.length))
  })
  function attach(incoming: File[]) {
    if (!incoming.length || locked) return
    if (floating) { fail(uiText('请在主窗口添加附件。', "Add attachments in the main window.")); return }
    if (!actions.images || scheduled) { fail(uiText('当前发送方式不支持图片。', "This sending mode does not support images.")); return }
    const issue = imageIssue(files,incoming,!!voice)
    if (issue) {fail(issue); return}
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
  async function send(value = text, confirmed = false) {
    if (locked || composing.current || (!value.trim() && !files.length && !voice) || drafts.get(key)?.request) return
    const command = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(value.trim())
    if (command && !demo) {
      if (floating) { fail(uiText('请在主窗口确认斜杠命令。', "Confirm slash commands in the main window.")); return }
      if (voice || files.length || mentions.length || scheduled) { fail(uiText('请单独发送斜杠命令。', "Send slash commands separately.")); return }
      if (!confirmed) {
        confirmSlash({ name: command[1].toLowerCase(), arguments: command[2] ?? '', text: value })
        return
      }
    }
    if (files.length && (!actions.images || scheduled)) { fail(uiText('当前发送方式不支持图片。草稿已保留，可移除图片后再发送。', "Images are unavailable here. Draft saved. Remove images to send.")); return }
    if (voice && !actions.audio) { fail(uiText('设备未开放语音，请移除录音后重试。', "Voice is disabled. Remove the recording to retry.")); return }
    if (scheduled && !(Date.parse(runAt) > Date.now())) { fail(uiText('请选择未来的发送时间。', "Choose a future time.")); return }
    if (voice && actions.model !== voice.model) { fail(uiText('模型已变更，请切回录音时的模型或移除语音。', "The model changed. Restore the previous model or remove the recording.")); return }
    const requestId = crypto.randomUUID()
    save(key, { ...draft, text: value, request: requestId })
    setBusy(true); fail('')
    try {
      const images = await Promise.all(files.map(readImage))
      if (drafts.get(key)?.request !== requestId) return
      if (command && confirmed && !demo) {
        await window.desktop.sessionAction(sessionId, { op: 'slash', name: command[1].toLowerCase(), arguments: command[2] ?? '', confirmed: true, requestId })
      } else await window.desktop.command(sessionId, { op: 'send', requestId, text: value, images,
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
      else if (['rejected','failed'].includes(status)) { complete(request, false); fail(uiText('未能发送，草稿已保留。', "Could not send. Draft saved.")) }
      else fail(uiText('仍在等待回执，请稍后再查。', "Still waiting for a receipt. Check again later."))
    } catch { fail(uiText('暂未获取回执，请核对会话后再操作。', "No receipt yet. Check the session before continuing.")) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    if (!claimFirst || !live) return
    if (claimFirst(key, text, files) && !locked && !voice && !mentions.length && !scheduled && !active)
      void send()
  }, [claimFirst, key, live])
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
    {slash && <SlashConfirmation id={key} command={slash} close={() => confirmSlash(undefined)}
      run={() => { confirmSlash(undefined); void send(slash.text, true) }}/>}
    {(error || (request && !busy)) && <div className="warning" role="alert">{error || uiText('发送结果待确认。', "Delivery unconfirmed.")}
      {request && <button disabled={busy} onClick={lookup}>{uiText("查询回执", "Check receipt")}</button>}</div>}
    {!actions.send && !active && live && <div className="muted">{uiText("此设备当前不允许发送消息", "Messaging is disabled on this device")}</div>}
    {!floating && quick.length > 0 && <div className="quick">{quick.map((s, i) => <button key={i}
      disabled={locked || !!text || !!files.length || !!voice || scheduled || !!mentions.length}
      title={s} onClick={() => void send(s)}>{s}</button>)}</div>}
    <div className="composer">
      {(!!files.length || !!mentions.length || !!voice || scheduled) && <div className="draft-files">
        <DraftImages files={files} disabled={busy || !!request} change={next => edit({files:next})}/>
        {mentions.map((m, i) => <button key={i} disabled={busy || !!request}
          onClick={() => edit({ mentions: mentions.filter((_, j) => i !== j) })}>
          <span className="clip">{kindNames[m.targetType]} · @{m.displayName}</span><X size={12}/></button>)}
        {voice && <><Playback data={voice.dataBase64}/>
          <IconButton label={uiText("删除录音", "Delete recording")} disabled={busy || !!request} onClick={() => edit({ voice: undefined })}><X size={13}/></IconButton></>}
        {scheduled && <><input aria-label={uiText("本地发送时间", "Local send time")} type="datetime-local" value={runAt} disabled={busy || !!request}
          onChange={e => edit({ runAt: e.target.value })}/>
          <IconButton label={uiText("取消定时", "Cancel schedule")} onClick={() => edit({ runAt: undefined })}><X size={13}/></IconButton></>}
      </div>}
      <MessageInput ref={input} maxLength={16000} placeholder={floating ? uiText('输入消息，按 Enter 发送…', "Type a message, press Enter to send…") : demo ? uiText('输入消息，体验本地演示…', "Try a message in the local demo…") : uiText('输入消息…', "Type a message…")}
        aria-label={uiText("消息", "Message")} value={text} readOnly={busy || !!request} onChange={e => {
          const { value, selectionStart } = e.currentTarget
          edit({ text: value })
          if (canMention && !composing.current && value.length === text.length + 1 && /(^|\s)@$/.test(value.slice(0, selectionStart)))
            show(selectionStart - 1)
        }}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        submitMessage={()=>{if (!composing.current) void send()}}
        onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); attach([...e.clipboardData.files]) } }}/>
      {!floating && <div className={cn('tools', recording && 'recording')}>
        <ImagePicker disabled={locked || !actions.images || scheduled || files.length + Number(!!voice) >= 8} attach={attach} editor={input} fail={fail}/>
        {actions.mentions && <IconButton label={uiText("提及", "Mention")} disabled={!canMention} onClick={() => show(-1)}><AtSign size={16}/></IconButton>}
        <ModelPicker id={sessionId} actions={actions} active={active} live={live} disabled={busy || recording || !!request || !!voice}/>
        <UsageButton id={sessionId} actions={actions} live={live}/>
        {actions.schedule && <IconButton label={uiText("定时发送", "Schedule message")} aria-pressed={scheduled}
          disabled={locked || !!files.length || !!mentions.length || !!voice}
          onClick={() => edit({ runAt: scheduled ? undefined : '' })}><CalendarClock size={16}/></IconButton>}
        {actions.audio && !voice && <VoiceRecorder id={sessionId} disabled={locked || scheduled || files.length >= 8}
          busy={recording} onBusy={record} fail={fail} finish={v => edit({ voice: v })}/>}
        {active && <span className="running"><CircleStop size={12}/>{stopping === active ? uiText('等待停止回执', "Waiting for stop confirmation") : uiText('执行中', "Running")}</span>}
        {active && actions.stop ? <IconButton label={uiText("停止当前轮次", "Stop this turn")} className="send" disabled={!live || stopping === active} onClick={interrupt}><Square size={12} fill="currentColor"/></IconButton> :
          <IconButton label={scheduled ? uiText('确认定时发送', "Confirm schedule") : uiText('发送', "Send")} className="send" disabled={locked || (!text.trim() && !files.length && !voice)} onClick={() => void send()}>
            {sentOnce ? <Check size={17}/> : scheduled ? <CalendarClock size={17}/> : <ArrowUp size={18}/>}</IconButton>}
      </div>}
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

function SlashConfirmation({ id, command, close, run }: {
  id: string; command: { name: string; arguments: string; text: string }; close: () => void; run: () => void
}) {
  const [attempt, retry] = useState(0)
  const { value, error } = useLoad(() => window.desktop.sessionAction(id, { op:'catalog' }), id + '/' + attempt)
  const found = value?.kind === 'catalog' ? value.commands.find(c => c.name === command.name) : undefined
  return <Modal label={uiText("确认会话命令", "Confirm session command")} close={close}><div className="operation-panel">
    <strong>{command.text}</strong>
    {!value ? <Status error={error} retry={() => retry(v => v + 1)}/> : found ? <>
      <span>{found.summary}</span><small>{found.usage}</small>
      {!found.available && <span className="warning">{found.reason || uiText('当前会话无法使用该命令', "Command unavailable in this session")}</span>}
    </> : <p>{uiText("主机未提供此命令，消息未发送。", "Command unavailable on this host. Message not sent.")}</p>}
    <footer><button onClick={close}>{uiText("取消", "Cancel")}</button>
      <button disabled={!found?.available} className="primary" onClick={run}>{uiText("执行命令", "Run command")}</button></footer>
  </div></Modal>
}

export function MessageInput({submitMessage,...props}:React.ComponentPropsWithRef<'textarea'> & {submitMessage:()=>void}) {
  return <textarea {...props} rows={1} onKeyDown={e=>{
    if(e.key!=='Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode===229)return
    e.preventDefault()
    if(!e.repeat)submitMessage()
  }}/>
}

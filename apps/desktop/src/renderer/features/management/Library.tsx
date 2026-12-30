import { uiText, uiLanguage } from '../../../bridge/locale'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDownAZ, Bookmark, CheckCircle, ChevronLeft, Clock, ExternalLink, FilePenLine, FileText, Folder, Folders, LibraryBig, Plus, Send, FilePlus2 } from 'lucide-react'
import type { Project } from '../../../bridge/api'
import { type Pin, previewImage, documentSuffixes, isText, isHTML, previewByteLimit, previewURL, readHTML, type Resource, type ResourceFilter, type ResourceEdit, type ResourceDraft, type Version } from '../../../bridge/management'
import { useViewMode } from '../../app/Sidebar'
import { cn, explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { date, label, PageHeading, Panel, useDevicePages, type Operation } from './Panel'

import { type Device, scoped, scopeOf, rawID } from '../../../bridge/devices'
import { DeviceBadge } from '../../ui/DeviceBadge'

const clock = new Intl.DateTimeFormat(uiLanguage, { hour:'2-digit', minute:'2-digit', hourCycle:'h23' })
const day = new Intl.DateTimeFormat(uiLanguage, { year:'2-digit', month:'2-digit', day:'2-digit' })
function updatedAt(value: string | undefined, today: number, yesterday: number) {
  const time = value ? Date.parse(value) : NaN
  if (!Number.isFinite(time)) return '—'
  if (time < yesterday) return day.format(time)
  return (time >= today ? uiText('今天 ', "Today ") : uiText('昨天 ', "Yesterday ")) + clock.format(time)
}

const filters = [
  ['all',uiText('全部', "All"),LibraryBig], ['draft',uiText('草稿', "Draft"),FilePenLine], ['approved',uiText('已批准', "Approved"),CheckCircle],
  ['delivered',uiText('已交付', "Delivered"),Send], ['kept',uiText('已保留', "Kept"),Bookmark]
] as const
type Props = { hosts: Device[]; active: boolean; open: (id: string) => void; operation: Operation; tabs: ReactNode }
type Editor = { mode: 'create'; draft: ResourceDraft } | { mode: 'metadata'; item: Resource } |
  { mode: 'publish'; item: Resource; version: Version; text: string }
type Command = { mode: 'create'; draft: ResourceDraft } | { mode: 'edit'; change: ResourceEdit }
const newDraft = (): Editor => ({ mode: 'create', draft: { projectId: '', title: '', summary: '', content: '', requestId: crypto.randomUUID() } })

export function Library({ hosts, active, open, operation, tabs }: Props) {
  const [q, search] = useState('')
  const [debounced, update] = useState('')
  const [status, filter] = useState<ResourceFilter>('all')
  const [selected, select] = useState('')
  const [project, chooseProject] = useState('')
  const [byName, sort] = useState(false)
  const view = useViewMode('ui.resources.cards')
  const [revision, bump] = useState(0)
  type BoundEditor = { scope?: string; value: Editor }
  const [editor, edit] = useState<BoundEditor>()
  const [recovery, recover] = useState<BoundEditor>()
  useEffect(() => {
    const timer = setTimeout(() => update(q.trim()), 200)
    return () => clearTimeout(timer)
  }, [q])
  const directory = useDevicePages<Project>(hosts, 'projects:' + revision, (scope, cursor) => window.desktop.projects(cursor, scope))
  const target = hosts.find(host => host.scope === scopeOf(project))
  const ordered = (target ? [target] : hosts).every(h => h.resourceNameSort || h.demo)
  const key = JSON.stringify([debounced, status, revision, target && project, byName && ordered])
  const page = useDevicePages<Resource>(target ? [target] : hosts, key, (scope, cursor) =>
    window.desktop.resources(scope, debounced, status, cursor, {
      ...(target && { projectId:rawID(project) }), sort:byName && ordered ? 'name' : 'updated'
    }))
  const projects = new Map<string, string>()
  for (const { key, row, host } of directory.items)
    projects.set(key, row.name + (hosts.length > 1 ? ' · ' + host.name : ''))
  for (const { row, host } of page.items) {
    if (!row.projectId || !row.projectName) continue
    projects.set(scoped(host.scope, row.projectId), row.projectName + (hosts.length > 1 ? ' · ' + host.name : ''))
  }
  const selectedProject = projects.has(project) ? project : ''
  const items = page.items.filter(({ row, host }) => !selectedProject ||
    (row.projectId && scoped(host.scope, row.projectId) === selectedProject))
    .sort((a, b) => (byName ? a.row.title.localeCompare(b.row.title, uiLanguage) :
      (b.row.updatedAt ?? '').localeCompare(a.row.updatedAt ?? '')) || a.key.localeCompare(b.key))
  const item = items.find(row => row.key === selected)
  const midnight = new Date()
  const today = midnight.setHours(0, 0, 0, 0)
  const yesterday = midnight.setDate(midnight.getDate() - 1)
  const title = projects.get(selectedProject) ?? filters.find(([key]) => key === status)![1]
  const order = <IconButton label={byName ? uiText('按更新时间排序', "Sort by updated time") : uiText('按名称排序', "Sort by name")} onClick={() => sort(!byName)}>
    {byName ? <ArrowDownAZ size={16}/> : <Clock size={16}/>}
  </IconButton>
  const back = () => select('')
  function query(value: string) { search(value); chooseProject(''); back() }
  function refresh() { bump(n => n + 1) }
  function submit(command: Command, scope?: string, saved?: Editor) {
    const host = command.mode === 'create' ? page.creators.find(d => d.scope === scopeOf(command.draft.projectId)) :
      hosts.find(d => d.scope === scope && !d.readOnly)
    if (!host) return
    edit(undefined)
    void operation.run(uiText('正在保存交付物', "Saving artifact"), async () => {
      try {
        const data = command.mode === 'create' ? await window.desktop.addResource(host.scope, { ...command.draft, projectId: rawID(command.draft.projectId) })
          : await window.desktop.editResource(host.scope, command.change)
        if (command.mode === 'create') { filter('all'); query(''); update('') }
        select(scoped(host.scope, data.resource.id))
        if (saved) recover(undefined)
        return command.mode === 'create' ? uiText('已创建草稿', "Draft created") : ({ metadata: uiText('已更新交付物', "Artifact updated"), keep: uiText('已保留此版本', "Version retained"), unkeep: uiText('已取消保留', "Retention removed"), publish: uiText('已发布新草稿版本', "New draft version published") })[command.change.action]
      } catch (error) {
        if (saved) recover({ scope: host.scope, value: saved })
        throw error
      }
    }, refresh)
  }
  return <Panel tab="resources" refresh={refresh} view={!item ? view : undefined}
    search={{ label:uiText('搜索交付物', "Search artifacts"), value:q, onChange:query }}
    tools={page.creators.length > 0 && <IconButton label={uiText("新建交付物", "New artifact")} disabled={operation.busy || !!recovery}
      onClick={() => edit({ value: newDraft() })}><Plus size={16}/></IconButton>}
    navigation={<>
      {tabs}
      {recovery && <button disabled={operation.busy} onClick={() => edit(recovery)}>{uiText("继续编辑未保存的内容", "Continue unsaved edits")}</button>}
      {item ? <>
        <div className="reading-tools">
          <button aria-label={uiText("返回资源库", "Back to library")} onClick={back}><ChevronLeft size={14}/><span className="clip">{title}</span></button>{order}
        </div>
        <div className="scroller" onKeyDown={e => { if (e.key === 'Escape') back() }}>
          {items.map(({ key, row, host }) => <button key={key} className="nav-row document-row"
            aria-pressed={key === item.key} onClick={() => select(key)}>
            <FileText size={18}/>{!host.local && !host.demo && <DeviceBadge id={host.id} icon={host.deviceIcon} side={16}/>}
            <span className="clip"><strong className="clip">{row.title}</strong>
              <small className="clip">{row.projectName || host.name} · v{row.currentVersion}</small></span>
          </button>)}
          {page.footer}
        </div>
      </> : <div className="scroller categories">
        <h3>{uiText("资源库", "Library")}</h3>
        {filters.map(([value, name, Icon]) => <button key={value} className="nav-row" aria-pressed={status === value}
          onClick={() => { filter(value); chooseProject(''); back() }}><Icon size={16}/>{name}</button>)}
        <h3>{uiText("项目", "Project")}</h3>
        <button className="nav-row" aria-pressed={!selectedProject} onClick={() => chooseProject('')}><Folders size={16}/>{uiText("全部项目", "All projects")}</button>
        {[...projects].map(([id, name]) => <button className="nav-row" key={id} aria-pressed={selectedProject === id}
          onClick={() => chooseProject(id)}><Folder size={16}/><span className="clip">{name}</span></button>)}
        {directory.footer}
      </div>}
    </>}>
    {item ? <ResourceView scope={item.host.scope} active={active} key={JSON.stringify([key,item.key])} id={item.row.id}
      open={id => open(scoped(item.host.scope, id))} refresh={refresh} busy={operation.busy} back={back}
      edit={value => edit({ scope: item.host.scope, value })} recovering={!!recovery}
      keep={change => submit({ mode: 'edit', change }, item.host.scope)}/> :
      <>
        <PageHeading title={title} icon={<LibraryBig size={16}/>}>{order}</PageHeading>
        {byName && !ordered && <p className="caption">{uiText("部分主机只支持按更新时间分页，名称排序仅适用于已加载的资源。", "Some hosts only page by update time. Name sorting applies to loaded resources only.")}</p>}
        <div className={cn('resource-catalog', view.cards && 'cards')}>
          {!view.cards && !!items.length && <div className="resource-columns" aria-hidden="true">
            <span>{uiText("名称", "Name")}</span><span className="resource-project">{uiText("项目", "Project")}</span><span>{uiText("版本", "Version")}</span><span className="resource-time">{uiText("更新时间", "Updated")}</span>
          </div>}
          {items.map(({ key, row, host }) => <button key={key} className="catalog-row" onClick={() => select(key)}>
            <span className="resource-name"><FileText size={20}/>
              <span className="clip"><strong className="clip" title={row.title}>{row.title}</strong>
                <small className="clip">{hosts.length > 1 && host.name + ' · '}{row.summary || row.projectName || label(row.status)}</small>
              </span>
            </span>
            <span className="resource-project clip">{row.projectName || (row.projectId ? '—' : uiText('会话资源', "Session resource"))}</span>
            <span>v{row.currentVersion}</span>
            <time className="resource-time clip" dateTime={row.updatedAt}>{updatedAt(row.updatedAt, today, yesterday)}</time>
          </button>)}
        </div>
        {page.footer}
        {page.value && !items.length && <div className="empty"><FileText size={26}/>
          <p>{q || status !== 'all' ? uiText('没有符合条件的交付物', "No matching artifacts") : uiText('暂无交付物', "No artifacts")}</p>
          {q && <button onClick={() => query('')}>{uiText("清空搜索", "Clear search")}</button>}</div>}
      </>}
    {editor && <ResourceEditor editor={editor.value} hosts={page.creators}
      available={!editor.scope || hosts.some(h => h.scope === editor.scope && !h.readOnly)}
      submit={(command, saved) => submit(command, editor.scope, saved)} close={() => { edit(undefined); recover(undefined) }}/>}
  </Panel>
}

function ResourceView({ scope, active, id, open, back, refresh, edit, keep, busy, recovering }: {
  scope: string; active: boolean; id: string; back: () => void; open: (id: string) => void; refresh: () => void; edit: (editor: Editor) => void
  keep: (input: ResourceEdit) => void; busy: boolean; recovering: boolean
}) {
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [chosen, choose] = useState<number>()
  const [preview, show] = useState(false)
  const [history, browse] = useState<number[]>([])
  const before = history.at(-1)
  const { value, error } = useLoad(() => window.desktop.resource(scope, id, undefined, before), JSON.stringify([scope,id,before]))
  function jump(pages:number[]) {
    choose(undefined)
    show(false)
    setNotice('')
    browse(pages)
  }
  const heading = <PageHeading title={value?.resource.title ?? uiText('交付物', "Deliverables")}
    icon={<IconButton label={uiText("返回资源列表", "Back to resources")} onClick={back}><ChevronLeft size={16}/></IconButton>}/>
  if (!value) return <>{heading}<Status error={error} retry={refresh}/></>
  const { resource: item, versions } = value
  const version = versions.find(v => v.version === (chosen ?? (before ? versions[0]?.version : item.currentVersion)))
  const can = (action: string) => item.capabilities.includes(action)
  async function save(intent: 'save' | 'open') {
    if (!version || saving) return
    setSaving(true)
    setNotice('')
    try {
      const result = await window.desktop.exportVersion(scope, id, version.version, item.revision, intent,
        {id,version:version.version,hash:version.contentHash})
      if (result === 'openFailed') setNotice(uiText('副本已保存，未能使用系统 App 打开。', "The copy was saved, but could not be opened in the default app."))
      else if (result !== 'canceled') setNotice(uiText('已导出 v', "Exported v") + version.version)
    } catch { setNotice(uiText('导出未完成，请检查连接和文件权限后重试。', "Export incomplete. Check the connection and file permissions.")) }
    finally { setSaving(false) }
  }
  const html = !!version && can('read') && isHTML(version.mimeType) && version.byteLength > 0 && version.byteLength <= previewByteLimit
  return <>{heading}<div className={cn('settings-body', html && 'html-document')}>
    <div className="group">
      <section><FileText size={18}/><div><strong>{item.projectName || uiText('交付物', "Deliverables")} · {label(item.status)}</strong>
        <span>{uiText("更新于", "Updated")} {date(item.updatedAt)}</span></div>
        {can('metadata') && <button disabled={busy || recovering} onClick={() => edit({ mode: 'metadata', item })}>{uiText("编辑信息", "Edit details")}</button>}
      </section>
      {item.summary && <section className="resource-summary">{item.summary}</section>}
      {item.sourceSessionId && <button type="button" className="action-row" aria-label={uiText("打开会话", "Open session")}
        aria-description={item.sourceTitle} onClick={() => open(item.sourceSessionId!)}>
        {uiText("来源会话", "Source session")}<span>{item.sourceTitle}</span><span>{uiText("打开会话", "Open session")}</span>
      </button>}
    </div>
    <h3 className="subheading">{uiText("版本记录", "Version history")}</h3>
    {(before || value.nextBeforeVersion) && <div className="reading-tools">
      {history.length > 1 && <button disabled={saving || busy} onClick={() => jump([])}>{uiText("回到最新版本", "Latest version")}</button>}
      {before && <button disabled={saving || busy} onClick={() => jump(history.slice(0,-1))}>{uiText("较新版本", "Newer versions")}</button>}
      {versions.length > 0 && <span>v{versions[0].version} – v{versions.at(-1)!.version}</span>}
      {value.nextBeforeVersion && <button disabled={saving || busy}
        onClick={() => jump([...history,value.nextBeforeVersion!])}>{uiText("更早版本", "Earlier versions")}</button>}
    </div>}
    {version ? <>
      <div className="group"><section>
        <select className="version-choice" disabled={saving} aria-label={uiText("交付物版本", "Artifact version")} value={version.version}
          onChange={e => { choose(Number(e.target.value)); show(false) }}>
          {versions.map(v => <option key={v.version} value={v.version}>v{v.version}{v.version === item.currentVersion && uiText(' · 当前', " · Current")}{v.isKept && uiText(' · 已保留', " · Retained")}</option>)}
        </select>
        <div><strong>{date(version.createdAt)}</strong><span>{label(version.approvalStatus)} · {version.mimeType} · {version.byteLength.toLocaleString()} B</span></div>
        {can('export') && documentSuffixes(version.mimeType) &&
          <button aria-label={uiText("保存并打开…", "Save and Open…")} title={uiText("保存并打开…", "Save and Open…")} disabled={busy || saving || recovering}
            onClick={() => void save('open')}><ExternalLink size={14}/></button>}
        {can('export') && <button disabled={busy || saving || recovering} onClick={() => void save('save')}>
          {saving ? uiText('正在导出…', "Exporting…") : uiText('导出此版本…', "Export this version…")}</button>}
        {can('keep') && <button disabled={busy} onClick={() => keep({ id, action: version.isKept ? 'unkeep' : 'keep',
          expectedRevision: item.revision, hash: version.contentHash, version: version.version })}>
          <Bookmark size={13} fill={version.isKept ? 'currentColor' : 'none'}/>{version.isKept ? uiText('取消保留', "Stop retaining") : uiText('保留版本', "Keep version")}</button>}
      </section></div>
      {notice && <p role="status" className="caption">{notice}</p>}
      {value.versionsTruncated && !value.nextBeforeVersion && <p className="caption">{uiText("当前主机只提供最近 100 个版本，可从消息里的固定版本链接打开早期记录。", "Only the latest 100 versions are listed. Use a fixed link in a message to open an earlier version.")}</p>}
      {can('read') && isText(version.mimeType) ? preview || html ?
        <TextPreview scope={scope} key={version.version} item={item} version={version} edit={edit} html={html} active={active}
          canPublish={!busy && !recovering && can('publish') && version.version === item.currentVersion}/> :
        <button className="preview-btn" onClick={() => show(true)}>{uiText("预览此版本", "Preview version")}</button> :
        can('read') && previewImage(version) ? preview && active ?
          <ImagePreview key={version.version} scope={scope} title={item.title} pin={{id, version:version.version, hash:version.contentHash}}/> :
          <button className="preview-btn" onClick={() => show(true)}>{uiText("预览图片", "Preview image")}</button> :
          <p className="caption">{uiText("此版本暂不支持预览。", "Preview unavailable for this version.")}</p>}
    </> : <p className="caption">{uiText("此版本暂不可用，请刷新。", "Version unavailable. Refresh to retry.")}</p>}
  </div></>
}

export function PinnedResource({ scope, pin, close }: { scope: string; pin: Pin; close: () => void }) {
  const [revision, retry] = useState(0)
  const [busy, working] = useState(false)
  const [notice, note] = useState('')
  const { value, error } = useLoad(() => window.desktop.resource(scope, pin.id, pin), JSON.stringify([scope, pin, revision]))
  const item = value?.resource
  const selected = value?.versions.find(v => v.version === pin.version)
  async function save(intent: 'save' | 'open') {
    if (!item || !selected || busy) return
    working(true)
    try {
      const state = await window.desktop.exportVersion(scope, pin.id, pin.version, item.revision, intent, pin)
      note(state === 'canceled' ? '' : state === 'openFailed' ? uiText('已保存，未能打开。', "Saved but could not open.") : uiText('已导出 v', "Exported v") + pin.version)
    } catch (e) { note(explain(e)) } finally { working(false) }
  }
  return <Modal label={(item?.title || uiText('交付物', "Deliverables")) + ' · v' + pin.version} close={close}>
    <div className="pinned-resource">{item && selected ? <>
      <p className="caption">{[item.projectName, item.sourceTitle, selected.mimeType, selected.byteLength + ' B'].filter(Boolean).join(' · ')}</p>
      {isText(selected.mimeType) ? <TextPreview item={item} scope={scope} referenceId={pin.referenceId}
        version={selected} canPublish={false} edit={() => {}} html={isHTML(selected.mimeType) && selected.byteLength <= previewByteLimit} active/> :
        previewImage(selected) ? <ImagePreview scope={scope} pin={pin} title={item.title}/> :
        <p>{uiText("请保存此版本后在系统应用中查看。", "Save this version to view it in a system app.")}</p>}
      <footer>{item.capabilities.includes('export') && <>
        <button disabled={busy} onClick={() => void save('save')}>{uiText("保存此版本…", "Save version…")}</button>
        {documentSuffixes(selected.mimeType) && <button disabled={busy} onClick={() => void save('open')}>{uiText("保存并打开…", "Save and Open…")}</button>}
      </>}<button onClick={close}>{uiText("返回会话", "Back to session")}</button></footer>
      {notice && <p role="status">{notice}</p>}
    </> : <Status error={error} retry={() => retry(v => v + 1)}/>}</div>
  </Modal>
}

function ImagePreview({scope,pin,title}:{scope:string;pin:Pin;title:string}) {
  const [attempt,retry] = useState(0)
  const [failed,fail] = useState(false)
  const {value,error} = useLoad(() => window.desktop.resourceImage(scope,pin),JSON.stringify([scope,pin,attempt]))
  if (!value || failed) return <Status error={failed ? uiText('无法解码图片，请保存后查看。', "Cannot decode image. Save to view it.") : error}
    retry={() => { fail(false); retry(n => n + 1) }}/>
  return <img className="resource-image" alt={title} src={value} decoding="async" onError={() => fail(true)}/>
}

function TextPreview({ scope, item, version, canPublish, edit, html, active, referenceId }: {
  referenceId?: string
  scope: string; item: Resource; version: Version; canPublish: boolean; edit: (editor: Editor) => void; html: boolean; active: boolean
}) {
  const [readId] = useState(() => crypto.randomUUID())
  const [offset, change] = useState(0)
  const [revision, retry] = useState(0)
  const [source, showSource] = useState(false)
  const { value, error } = useLoad(isCurrent => {
    const pin = { id: item.id, version: version.version, hash: version.contentHash, referenceId }
    const read = (position: number) => window.desktop.readVersion(scope, pin, position, readId)
    return html ? readHTML(version, read, isCurrent) : read(offset)
  }, offset + ':' + revision)
  if (!value) return <Status error={error} retry={() => retry(n => n + 1)}/>
  return <>
    <div className="manage-actions operations">
      {html ? <div className="segmented" role="group" aria-label={uiText("HTML 视图", "HTML view")}>
        <button aria-pressed={!source} onClick={() => showSource(false)}>{uiText("预览", "Preview")}</button>
        <button aria-pressed={source} onClick={() => showSource(true)}>{uiText("源码", "Source")}</button>
      </div> : <span className="caption">v{version.version} {uiText("· 第", "· Revision ")} {offset.toLocaleString()} {uiText("至", "to")} {(value.next ?? version.byteLength).toLocaleString()} {uiText("字节", "bytes")}</span>}
      {offset > 0 && <button onClick={() => change(0)}>{uiText("回到开头", "Back to start")}</button>}
      {value.next !== undefined && <button onClick={() => change(value.next!)}>{uiText("下一段", "Next section")}</button>}
      {canPublish && offset === 0 && value.next == null && version.byteLength <= 131072 && <button onClick={() => edit({ mode: 'publish', item, version, text: value.text })}>
        <FilePlus2 size={14}/>{uiText("新建版本", "New version")}</button>}
    </div>
    {isHTML(version.mimeType) && version.byteLength > previewByteLimit && <p className="caption">{uiText("HTML 超过 2 MiB，按源码分段显示。", "This HTML file exceeds 2 MiB. Showing the source in sections.")}</p>}
    {html && !source ? active && <HTMLPreview text={value.text}/> : <pre key={offset} className="text-version">{value.text}</pre>}
  </>
}

function HTMLPreview({ text }: { text: string }) {
  const sent = useRef(false)
  return <iframe title={uiText("HTML 预览", "HTML preview")} className="html-preview" sandbox="allow-scripts" referrerPolicy="no-referrer"
    src={previewURL} onLoad={event => {
      // The isolated frame has an opaque origin. Only send to its initial load.
      if (sent.current) return
      sent.current = true
      event.currentTarget.contentWindow?.postMessage(text, '*')
    }}/>
}

function ProjectField({ hosts, value, change }: { hosts: Device[]; value: string; change: (id: string) => void }) {
  const page = useDevicePages<Project>(hosts, 'projects', (scope, cursor) => window.desktop.projects(cursor, scope))
  return <><label>{uiText("所属项目", "Project")}<select required value={value} onChange={e => change(e.target.value)}>
    <option value="">{uiText("选择项目", "Choose project")}</option>
    {page.items.map(p => <option value={p.key} key={p.key}>{p.host.name} · {p.row.name}</option>)}
  </select></label>{page.footer}</>
}
function ResourceEditor({ hosts, available, editor, close, submit }: { hosts: Device[]; available: boolean; editor: Editor; close: () => void; submit: (command: Command, saved: Editor) => void }) {
  const initial = editor.mode === 'create' ? editor.draft : editor.item
  const [projectId, project] = useState(initial.projectId ?? '')
  const [title, rename] = useState(initial.title)
  const [summary, describe] = useState(initial.summary ?? '')
  const [content, write] = useState(editor.mode === 'create' ? editor.draft.content : editor.mode === 'publish' ? editor.text : '')
  const tooLong = new TextEncoder().encode(content).length > 131072
  const caption = { create: uiText('新建交付物', "New artifact"), publish: uiText('新建版本', "New version"), metadata: uiText('编辑信息', "Edit details") }[editor.mode]
  function save() {
    if (editor.mode === 'create') {
      const original = editor.draft
      const changed = title !== original.title || projectId !== original.projectId || summary !== original.summary || content !== original.content
      const draft = { title, projectId, summary, content, requestId: changed ? crypto.randomUUID() : original.requestId }
      submit({ mode: 'create', draft }, { mode: 'create', draft })
    } else {
      const { id, revision: expectedRevision } = editor.item
      if (editor.mode === 'metadata') submit({ mode: 'edit', change: { action: 'metadata', id, expectedRevision, title, summary } },
        { ...editor, item: { ...editor.item, title, summary } })
      else submit({ mode: 'edit', change: { action: 'publish', id, expectedRevision, version: editor.version.version, hash: editor.version.contentHash, content } },
        { ...editor, text: content })
    }
  }
  return <Modal label={caption} close={close}>
    <form onSubmit={e => { e.preventDefault(); save() }}><fieldset>
      {editor.mode === 'create' && <ProjectField hosts={hosts} value={projectId} change={project}/>}
      {editor.mode !== 'publish' ? <>
        <label>{uiText("标题", "Title")}<input required maxLength={512} value={title} onChange={e => rename(e.target.value)}/></label>
        <label>{uiText("摘要", "Summary")}<input maxLength={1000} value={summary} onChange={e => describe(e.target.value)}/></label>
      </> : <p className="caption">{uiText("从「", "From 「")}{title}」v{editor.version.version} {uiText("创建草稿，原版本仍会保留。", "as a new draft. The original version is preserved.")}</p>}
      {editor.mode !== 'metadata' && <textarea className="version-editor" aria-label={uiText("正文", "Content")} required maxLength={131072} value={content}
        placeholder={uiText("正文", "Content")} rows={10} onChange={e => write(e.target.value)}/>}
      {!available && <p role="alert" className="warning">{uiText("来源设备已离线或未选中，内容仍保留在此处。", "Source device offline or unselected. Content kept here.")}</p>}
      {tooLong && <p className="warning">{uiText("正文需小于或等于 128 KiB。", "Content must be at most 128 KiB.")}</p>}
      <footer><button type="button" onClick={close}>{uiText("取消", "Cancel")}</button><button type="submit" className="primary"
        disabled={!available || (editor.mode === 'create' && !hosts.some(d => d.scope === scopeOf(projectId))) || tooLong || !title.trim() || (editor.mode !== 'metadata' && !content.trim())}>{editor.mode === 'metadata' ? uiText('保存', "Save") : uiText('保存草稿', "Save draft")}</button></footer>
    </fieldset></form>
  </Modal>
}

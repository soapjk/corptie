import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, FileText, Plus, Bookmark, FilePlus2 } from 'lucide-react'
import type { Project } from '../../../bridge/api'
import { documentSuffixes, isText, isHTML, previewByteLimit, previewURL, readHTML, type Resource, type ResourceFilter, type ResourceEdit, type ResourceDraft, type Version } from '../../../bridge/management'
import { cn, Field, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { date, label, Panel, useDevicePages, type Operation } from './Panel'

import { type Device, scoped, scopeOf, rawID } from '../../../bridge/devices'
import { DeviceBadge } from '../../ui/DeviceBadge'

const filters: [ResourceFilter, string][] = [['all','全部'],['draft','草稿'],['approved','已批准'],['delivered','已交付'],['kept','已保留']]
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
  const [revision, bump] = useState(0)
  type BoundEditor = { scope?: string; value: Editor }
  const [editor, edit] = useState<BoundEditor>()
  const [recovery, recover] = useState<BoundEditor>()
  useEffect(() => {
    const timer = setTimeout(() => update(q.trim()), 200)
    return () => clearTimeout(timer)
  }, [q])
  const key = JSON.stringify([debounced, status, revision])
  const page = useDevicePages<Resource>(hosts, key, (scope, cursor) => window.desktop.resources(scope, debounced, status, cursor))
  const items = page.items.sort((a, b) => (b.row.updatedAt ?? '').localeCompare(a.row.updatedAt ?? '') || a.key.localeCompare(b.key))
  const item = selected ? items.find(row => row.key === selected) : items[0]
  function refresh() { bump(n => n + 1) }
  function submit(command: Command, scope?: string, saved?: Editor) {
    const host = command.mode === 'create' ? page.creators.find(d => d.scope === scopeOf(command.draft.projectId)) :
      hosts.find(d => d.scope === scope && !d.readOnly)
    if (!host) return
    edit(undefined)
    void operation.run('正在保存交付物', async () => {
      try {
        const data = command.mode === 'create' ? await window.desktop.addResource(host.scope, { ...command.draft, projectId: rawID(command.draft.projectId) })
          : await window.desktop.editResource(host.scope, command.change)
        if (command.mode === 'create') { filter('all'); search(''); update('') }
        select(scoped(host.scope, data.resource.id))
        if (saved) recover(undefined)
        return command.mode === 'create' ? '已创建草稿' : ({ metadata: '已更新交付物', keep: '已保留此版本', unkeep: '已取消保留', publish: '已发布新草稿版本' })[command.change.action]
      } catch (error) {
        if (saved) recover({ scope: host.scope, value: saved })
        throw error
      }
    }, refresh)
  }
  return <Panel name="资源管理" refresh={refresh} tools={page.creators.length > 0 &&
      <IconButton label="新建交付物" disabled={operation.busy || !!recovery} onClick={() => edit({ value: newDraft() })}><Plus size={16}/></IconButton>} navigation={<>
    {tabs}
    <Field label="搜索交付物" value={q} onChange={search}/>
    <select className="manage-filter" aria-label="交付物状态" value={status} onChange={e => filter(e.target.value as ResourceFilter)}>
      {filters.map(([value,title]) => <option key={value} value={value}>{title}</option>)}
    </select>
    {recovery && <button disabled={operation.busy} onClick={() => edit(recovery)}>继续编辑未保存的内容</button>}
    <div className="scroller">
      {items.map(({key, row, host}) => <button key={key} className={cn('nav-row document-row', key === item?.key && 'selected')}
        aria-pressed={key === item?.key} onClick={() => select(key)}>
        <FileText size={16}/>{!host.local && <DeviceBadge id={host.id} icon={host.deviceIcon} side={16}/>}<span className="clip"><strong className="clip">{row.title}</strong>
          <small className="clip">{row.projectName} · v{row.currentVersion}</small></span></button>)}
      {page.value && !page.items.length && <p className="no-rows">{debounced ? '没有匹配的交付物' : '暂无交付物'}</p>}
      {page.footer}
    </div>
  </>}>
    {item ? <ResourceView scope={item.host.scope} active={active} key={JSON.stringify([key,item.key])} id={item.row.id}
      open={id => open(scoped(item.host.scope, id))} refresh={refresh} busy={operation.busy}
      edit={value => edit({ scope: item.host.scope, value })} recovering={!!recovery}
      keep={change => submit({ mode: 'edit', change }, item.host.scope)}/> :
      page.value && <div className="empty"><FileText size={26}/><p>{items.length ? '请选择交付物' : q || status !== 'all' ? '没有符合条件的交付物' : '暂无交付物'}</p></div>}
    {editor && <ResourceEditor editor={editor.value} hosts={page.creators}
      available={!editor.scope || hosts.some(h => h.scope === editor.scope && !h.readOnly)}
      submit={(command, saved) => submit(command, editor.scope, saved)} close={() => { edit(undefined); recover(undefined) }}/>}
  </Panel>
}

function ResourceView({ scope, active, id, open, refresh, edit, keep, busy, recovering }: {
  scope: string; active: boolean; id: string; open: (id: string) => void; refresh: () => void; edit: (editor: Editor) => void
  keep: (input: ResourceEdit) => void; busy: boolean; recovering: boolean
}) {
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [chosen, choose] = useState<number>()
  const [preview, show] = useState(false)
  const { value, error } = useLoad(() => window.desktop.resource(scope, id), id)
  if (!value) return <Status error={error} retry={refresh}/>
  const { resource: item, versions } = value
  const version = versions.find(v => v.version === (chosen ?? item.currentVersion))
  const can = (action: string) => item.capabilities.includes(action)
  async function save(intent: 'save' | 'open') {
    if (!version || saving) return
    setSaving(true)
    setNotice('')
    try {
      const result = await window.desktop.exportVersion(scope, id, version.version, item.revision, intent)
      if (result === 'openFailed') setNotice('副本已保存，未能使用系统 App 打开。')
      else if (result !== 'canceled') setNotice('已导出 v' + version.version)
    } catch { setNotice('导出未完成，请检查连接和文件权限后重试。') }
    finally { setSaving(false) }
  }
  const html = !!version && can('read') && isHTML(version.mimeType) && version.byteLength > 0 && version.byteLength <= previewByteLimit
  return <div className={cn('settings-body', html && 'html-document')}>
    <h1>{item.title}</h1>
    <div className="group">
      <section><FileText size={18}/><div><strong>{item.projectName || '交付物'} · {label(item.status)}</strong>
        <span>更新于 {date(item.updatedAt)}</span></div>
        {can('metadata') && <button disabled={busy || recovering} onClick={() => edit({ mode: 'metadata', item })}>编辑信息</button>}
      </section>
      {item.summary && <section className="resource-summary">{item.summary}</section>}
      {item.sourceSessionId && <button type="button" className="action-row" aria-label="打开会话"
        aria-description={item.sourceTitle} onClick={() => open(item.sourceSessionId!)}>
        来源会话<span>{item.sourceTitle}</span><span>打开会话</span>
      </button>}
    </div>
    <h3 className="subheading">版本记录</h3>
    {version ? <>
      <div className="group"><section>
        <select className="version-choice" disabled={saving} aria-label="交付物版本" value={version.version}
          onChange={e => { choose(Number(e.target.value)); show(false) }}>
          {versions.map(v => <option key={v.version} value={v.version}>v{v.version}{v.version === item.currentVersion && ' · 当前'}{v.isKept && ' · 已保留'}</option>)}
        </select>
        <div><strong>{date(version.createdAt)}</strong><span>{label(version.approvalStatus)} · {version.mimeType} · {version.byteLength.toLocaleString()} B</span></div>
        {can('export') && documentSuffixes(version.mimeType) &&
          <button aria-label="保存并打开…" title="保存并打开…" disabled={busy || saving || recovering}
            onClick={() => void save('open')}><ExternalLink size={14}/></button>}
        {can('export') && <button disabled={busy || saving || recovering} onClick={() => void save('save')}>
          {saving ? '正在导出…' : '导出此版本…'}</button>}
        {can('keep') && <button disabled={busy} onClick={() => keep({ id, action: version.isKept ? 'unkeep' : 'keep',
          expectedRevision: item.revision, hash: version.contentHash, version: version.version })}>
          <Bookmark size={13} fill={version.isKept ? 'currentColor' : 'none'}/>{version.isKept ? '取消保留' : '保留版本'}</button>}
      </section></div>
      {notice && <p role="status" className="caption">{notice}</p>}
      {value.versionsTruncated && <p className="caption">仅列出最近 100 个版本。</p>}
      {can('read') && isText(version.mimeType) ? preview || html ?
        <TextPreview scope={scope} key={version.version} item={item} version={version} edit={edit} html={html} active={active}
          canPublish={!busy && !recovering && can('publish') && version.version === item.currentVersion}/> :
        <button className="preview-btn" onClick={() => show(true)}>预览此版本</button> :
        <p className="caption">当前版本不支持文本预览。</p>}
    </> : <p className="caption">此版本暂不可用，请刷新。</p>}
  </div>
}

function TextPreview({ scope, item, version, canPublish, edit, html, active }: {
  scope: string; item: Resource; version: Version; canPublish: boolean; edit: (editor: Editor) => void; html: boolean; active: boolean
}) {
  const [readId] = useState(() => crypto.randomUUID())
  const [offset, change] = useState(0)
  const [revision, retry] = useState(0)
  const [source, showSource] = useState(false)
  const { value, error } = useLoad(isCurrent => {
    const pin = { id: item.id, version: version.version, hash: version.contentHash }
    const read = (position: number) => window.desktop.readVersion(scope, pin, position, readId)
    return html ? readHTML(version, read, isCurrent) : read(offset)
  }, offset + ':' + revision)
  if (!value) return <Status error={error} retry={() => retry(n => n + 1)}/>
  return <>
    <div className="manage-actions operations">
      {html ? <div className="segmented" role="group" aria-label="HTML 视图">
        <button aria-pressed={!source} onClick={() => showSource(false)}>预览</button>
        <button aria-pressed={source} onClick={() => showSource(true)}>源码</button>
      </div> : <span className="caption">v{version.version} · 第 {offset.toLocaleString()} 至 {(value.next ?? version.byteLength).toLocaleString()} 字节</span>}
      {offset > 0 && <button onClick={() => change(0)}>回到开头</button>}
      {value.next !== undefined && <button onClick={() => change(value.next!)}>下一段</button>}
      {canPublish && offset === 0 && value.next == null && version.byteLength <= 131072 && <button onClick={() => edit({ mode: 'publish', item, version, text: value.text })}>
        <FilePlus2 size={14}/>新建版本</button>}
    </div>
    {isHTML(version.mimeType) && version.byteLength > previewByteLimit && <p className="caption">HTML 超过 2 MiB，按源码分段显示。</p>}
    {html && !source ? active && <HTMLPreview text={value.text}/> : <pre key={offset} className="text-version">{value.text}</pre>}
  </>
}

function HTMLPreview({ text }: { text: string }) {
  const sent = useRef(false)
  return <iframe title="HTML 预览" className="html-preview" sandbox="allow-scripts" referrerPolicy="no-referrer"
    src={previewURL} onLoad={event => {
      // The isolated frame has an opaque origin. Only send to its initial load.
      if (sent.current) return
      sent.current = true
      event.currentTarget.contentWindow?.postMessage(text, '*')
    }}/>
}

function ProjectField({ hosts, value, change }: { hosts: Device[]; value: string; change: (id: string) => void }) {
  const page = useDevicePages<Project>(hosts, 'projects', (scope, cursor) => window.desktop.projects(cursor, scope))
  return <><label>所属项目<select required value={value} onChange={e => change(e.target.value)}>
    <option value="">选择项目</option>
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
  const caption = { create: '新建交付物', publish: '新建版本', metadata: '编辑信息' }[editor.mode]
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
        <label>标题<input required maxLength={512} value={title} onChange={e => rename(e.target.value)}/></label>
        <label>摘要<input maxLength={1000} value={summary} onChange={e => describe(e.target.value)}/></label>
      </> : <p className="caption">从「{title}」v{editor.version.version} 创建草稿，原版本仍会保留。</p>}
      {editor.mode !== 'metadata' && <textarea className="version-editor" aria-label="正文" required maxLength={131072} value={content}
        placeholder="正文" rows={10} onChange={e => write(e.target.value)}/>}
      {!available && <p role="alert" className="warning">来源设备已离线或未选中，内容仍保留在此处。</p>}
      {tooLong && <p className="warning">正文需小于或等于 128 KiB。</p>}
      <footer><button type="button" onClick={close}>取消</button><button type="submit" className="primary"
        disabled={!available || (editor.mode === 'create' && !hosts.some(d => d.scope === scopeOf(projectId))) || tooLong || !title.trim() || (editor.mode !== 'metadata' && !content.trim())}>{editor.mode === 'metadata' ? '保存' : '保存草稿'}</button></footer>
    </fieldset></form>
  </Modal>
}

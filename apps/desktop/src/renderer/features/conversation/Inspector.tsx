import { ArtifactButton, WorkspaceFiles } from './SessionFiles'
import { memo, useState } from 'react'
import { ChevronDown, Copy, FileText, GitBranch, RefreshCw } from 'lucide-react'
import type { Ability, Files } from '../../../bridge/api'
import { explain, Field, IconButton, Status, useLoad } from '../../ui/common'

function FileList({ id, first }: { id: string; first: Files }) {
  const [files, set] = useState(first)
  const [loading, busy] = useState(false)
  const [error, fail] = useState(false)
  async function more() {
    if (loading || !files.next) return
    busy(true); fail(false)
    try {
      const page = await window.desktop.files(id, files.next)
      set({ ...page, items: files.items.concat(page.items) })
    } catch { fail(true) }
    finally { busy(false) }
  }
  return <section><h3>交付物</h3>
    {!files.items.length && <span>暂无交付物</span>}
    {files.items.map((f, i) => <span className="detail-file" key={i}><FileText size={13}/>{f.pin ? <ArtifactButton id={id} pin={f.pin}>{f.title}</ArtifactButton> : f.title}
      {f.version && <small>v{f.version}</small>}</span>)}
    {files.next && <button disabled={loading} onClick={more}><ChevronDown size={14}/>{error ? '加载失败，重试' : '加载更多'}</button>}
  </section>
}

function AbilityPanel({ id, initial, revision }: { id: string; initial: Ability[]; revision?: number }) {
  const [state, set] = useState({ abilities: initial, resourceVersion: revision })
  const [busy, working] = useState(false)
  const [error, fail] = useState('')
  const [query, search] = useState('')
  const rows = state.abilities.filter(a => a.name.toLowerCase().includes(query.trim().toLowerCase()))
  async function toggle({ id: target, kind, disabled }: Ability) {
    if (busy || state.resourceVersion == null) return
    working(true)
    fail('')
    try {
      set(await window.desktop.changeAbility(id, { id: target, kind, disabled: !disabled, expectedResourceVersion: state.resourceVersion }))
    } catch (e) { fail(explain(e)) } finally { working(false) }
  }
  return <section><h3>会话能力</h3>
    {revision != null && <small>开启后从下一轮生效，关闭后立即限制调用。</small>}
    {initial.length > 8 && <Field label="搜索技能或 MCP" value={query} onChange={search}/>}
    {error && <p className="warning" role="alert">{error}</p>}
    {rows.map(a => <label className="ability-option" key={a.kind + a.id}>
      <span>{a.kind === 'skill' ? '技能' : 'MCP'} · {a.name}{!a.available && '（主机未启用）'}</span>
      <input type="checkbox" role="switch" checked={a.available && !a.disabled}
        disabled={revision == null || busy || !a.available} onChange={() => void toggle(a)}/>
    </label>)}
    {!rows.length && <span>{query ? '没有匹配的能力' : '主机没有可用技能或 MCP'}</span>}
  </section>
}

export const Inspector = memo(function Inspector({ id }: { id: string }) {
  const [version, reload] = useState(0)
  const [copied, note] = useState('')
  const { value, error } = useLoad(() => window.desktop.inspect(id), id + '/' + version)
  const task = value?.task
  return <>
    <div className="detail-title"><h3>关联信息</h3>
      <IconButton label="刷新会话详情" onClick={() => { note(''); reload(n => n + 1) }}><RefreshCw size={14}/></IconButton></div>
    {!value ? <Status error={error} retry={() => reload(n => n + 1)}/> : <>
      {value.summary && <section><h3>会话摘要</h3><span>{value.summary}</span></section>}
      {(value.projectDescription || value.role || value.branch || value.directory) && <section>
        {value.projectDescription && <p>{value.projectDescription}</p>}
        {value.role && <span>BOT · {value.role}</span>}
        {value.branch && <span><GitBranch size={13}/> {value.branch}</span>}
        {value.directory && <div className="detail-path"><span className="clip" title={value.directory} dir="auto">{value.directory}</span>
          <IconButton label="复制工作目录" onClick={() => void window.desktop.copy(value.directory!).then(() => note('已复制'), () => note('复制失败'))}>
            <Copy size={13}/></IconButton>{copied && <small role="status">{copied}</small>}</div>}
      </section>}
      {task && <section><h3>会话信息</h3><span>{task.title}</span>
        {task.revision != null && <span>版本 {task.revision}</span>}
        {task.coordinationEnabled != null && <span>协作模式 · {task.coordinationEnabled ? '已开启' : '未开启'}</span>}
      </section>}
      {!!value.focus?.length && <section><h3>进行中的工作</h3>{value.focus.map((t,i) => <span key={i}>{t}</span>)}</section>}
      {task && <WorkspaceFiles key={id} id={id}/>}
      {value.files && <FileList key={version} id={id} first={value.files}/>}
      {!!value.schedules?.length && <section><h3>计划</h3>{value.schedules.map((s,i) => <span key={i}>
        {s.name}{s.next && Number.isFinite(Date.parse(s.next)) && <small> · {new Date(s.next).toLocaleString()}</small>}</span>)}</section>}
      {value.abilities && <AbilityPanel key={id + '/' + version} id={id} initial={value.abilities} revision={value.abilityVersion}/>}
      {!!value.missing.length && <p className="warning" role="status">{value.missing.join('、')}暂时无法读取。</p>}
    </>}
  </>
})

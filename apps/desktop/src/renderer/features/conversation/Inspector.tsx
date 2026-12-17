import { memo, useState } from 'react'
import { ChevronDown, Copy, FileText, GitBranch, RefreshCw } from 'lucide-react'
import type { Files } from '../../../bridge/api'
import { IconButton, Status, useLoad } from '../../ui/common'

const priority = new Map(Object.entries({ urgent: '紧急', high: '高', medium: '中', low: '低' }))
const lifecycle = new Map(Object.entries({ todo: '待开始', in_progress: '进行中', done: '已完成' }))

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
    {files.items.map((f, i) => <span className="detail-file" key={i}><FileText size={13}/>{f.title}
      {f.version && <small>v{f.version}</small>}</span>)}
    {files.next && <button disabled={loading} onClick={more}><ChevronDown size={14}/>{error ? '加载失败，重试' : '加载更多'}</button>}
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
        {value.role && <span>角色 · {value.role}</span>}
        {value.branch && <span><GitBranch size={13}/> {value.branch}</span>}
        {value.directory && <div className="detail-path"><span className="clip" title={value.directory} dir="auto">{value.directory}</span>
          <IconButton label="复制工作目录" onClick={() => void window.desktop.copy(value.directory!).then(() => note('已复制'), () => note('复制失败'))}>
            <Copy size={13}/></IconButton>{copied && <small role="status">{copied}</small>}</div>}
      </section>}
      {task && <section><h3>关联任务</h3><span>{task.title}</span>
        <span>{[task.revision != null && '版本 ' + task.revision, task.priority && '优先级 ' + (priority.get(task.priority) ?? task.priority),
          task.lifecycleState && (lifecycle.get(task.lifecycleState) ?? task.lifecycleState)].filter(Boolean).join(' · ')}</span>
        {task.coordinationEnabled != null && <span>协作模式 · {task.coordinationEnabled ? '已开启' : '未开启'}</span>}
      </section>}
      {!!value.focus?.length && <section><h3>进行中的任务</h3>{value.focus.map((t,i) => <span key={i}>{t}</span>)}</section>}
      {value.files && <FileList key={version} id={id} first={value.files}/>}
      {!!value.schedules?.length && <section><h3>计划</h3>{value.schedules.map((s,i) => <span key={i}>
        {s.name}{s.next && Number.isFinite(Date.parse(s.next)) && <small> · {new Date(s.next).toLocaleString()}</small>}</span>)}</section>}
      {value.abilities && <section><h3>会话能力</h3>
        {value.abilities.filter(a => a.available && !a.disabled).map(a =>
          <span key={a.kind + a.id}>{a.kind === 'skill' ? '技能' : 'MCP'} · {a.name}</span>)}
        {!value.abilities.some(a => a.available && !a.disabled) && <span>未启用技能或 MCP</span>}
      </section>}
      {!!value.missing.length && <p className="warning" role="status">{value.missing.join('、')}暂时无法读取。</p>}
    </>}
  </>
})

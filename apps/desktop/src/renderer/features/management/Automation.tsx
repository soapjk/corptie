import { useState } from 'react'
import { CalendarClock, History, Play, RotateCcw, X } from 'lucide-react'
import type { Control, Host, Session } from '../../../bridge/api'
import type { Automation as Detail, AutomationAction, Schedule } from '../../../bridge/management'
import { Modal, Status, useLoad } from '../../ui/common'
import { Confirm, date, label, useDevicePages, type Operation } from './Panel'

const actions = { run: ['立即运行', Play], resume: ['恢复自动化', RotateCcw], cancel: ['取消自动化', X] } as const
const info = { run: '将向关联会话提交一次运行请求，保留原有计划。', resume: '恢复后将按计划继续运行，已到期的任务可能立即触发。',
  cancel: '停止后续触发，已发出的消息会保留。取消后无法恢复这项自动化。' }
export const filters = ['当前','运行中','失败','历史'] as const
export function matches(item: Control, filter: typeof filters[number]) {
  const running = ['claimed','queued','running'].includes(item.lastRunStatus || '')
  const active = item.status === 'active' || item.status === 'error' || running
  if (filter === '运行中') return running
  if (filter === '失败') return item.status === 'error' || item.lastRunStatus === 'failed'
  if (filter === '历史') return !active || !!item.lastRunStatus
  return active
}
function timing(data: Control, detail?: Detail) {
  const interval = detail?.intervalSeconds
  if (interval) {
    const unit = [[86400,'天'], [3600,'小时'], [60,'分钟'], [1,'秒']] as const
    const [n, name] = unit.find(([n]) => interval % n === 0)!
    return '每 ' + interval / n + ' ' + name
  }
  return ({ interval: '定期执行', at: '仅一次', after: '延迟执行', once: '仅一次', event: '事件触发', condition: '条件触发', processExit: '进程退出' } as Record<string,string>)[data.scheduleType || ''] || data.scheduleType || '自动化'
}
export function Automation({ item, host, open, operation, refresh }: {
  item: Control; host: Host; open: (id: string) => void; operation: Operation; refresh: () => void
}) {
  const [action, select] = useState<AutomationAction>()
  const { value: detail, error } = useLoad(() => host.automationDetails ? window.desktop.automation(host.scope, item.id) : Promise.resolve(null), item.id)
  const data = detail ?? item
  const session = data.sessionId ?? data.logicalSessionId
  function submit(detail: Detail, action: AutomationAction) {
    void operation.run('正在提交「' + data.name + '」', async () => {
      const result = await window.desktop.automationAction(host.scope, { id: detail.id, action, logicalSessionId: detail.logicalSessionId,
        expectedResourceVersion: detail.resourceVersion, confirmed: true })
      return action === 'run' ? '「' + data.name + '」' + (label(result) || '已提交') : action === 'cancel' ? '已取消自动化' : '已恢复自动化'
    }, refresh)
  }
  return <>
    <h1>{data.name}</h1>
    <div className="group">
      <section><CalendarClock size={19}/><div><strong>{timing(data, detail ?? undefined)}</strong>
        {item.description && <span>{item.description}</span>}</div><span>{label(data.status)}</span></section>
      {(data.nextRunAt || (detail?.runAt && data.status === 'active')) && <section>下次运行<time>{date(data.nextRunAt || detail?.runAt)}</time></section>}
      {data.expiresAt && <section>到期时间<time>{date(data.expiresAt)}</time></section>}
      {session && <button type="button" className="action-row" aria-label="打开会话" aria-description="关联会话"
        onClick={() => open(session)}>关联会话<span>打开会话</span></button>}
    </div>
    {!host.automationDetails ? <p className="caption">此主机只提供自动化概览。</p> :
      !detail ? <Status error={error} retry={refresh}/> : <>
        <div className="manage-actions operations">{detail.actions.map(key => {
          const [title, Icon] = actions[key]
          return <button key={key} disabled={operation.busy} onClick={() => select(key)} className={key === 'cancel' ? 'warning' : 'primary'}>
            <Icon size={14}/>{title}</button>
        })}</div>
        {!detail.actions.length && <p className="caption">当前状态或设备权限仅支持查看。</p>}
        <h3 className="subheading"><History size={15}/>运行记录 <span className="caption">{detail.runCount > detail.runs.length ? '最近 ' + detail.runs.length + ' 条，共 ' : ''}{detail.runCount} 条</span></h3>
        <div className="group">{!detail.runs.length && <section>暂无运行记录</section>}
          {detail.runs.map(r => <section key={r.runId}><div><strong>{r.triggerKind === 'manual' ? '手动运行' : '计划运行'}</strong>
            <span>{date(r.startedAt || r.scheduledFor)}{r.completedAt && ' → ' + date(r.completedAt)}</span></div>
            <span className={r.status === 'failed' ? 'warning' : ''}>{label(r.status)}</span></section>)}
        </div>
        {action && <Confirm title={actions[action][0]} close={() => select(undefined)} confirm={() => submit(detail, action)}>
          「{data.name}」{info[action]}</Confirm>}
      </>}
  </>
}

function localInput(iso?: string) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600000)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function CreateAutomation({ hosts, draft, close, submit }: {
  hosts: import('../../../bridge/devices').Device[]
  draft?: Schedule; close: () => void; submit: (input: Schedule) => void
}) {
  const page = useDevicePages<Session>(hosts, 'schedule-targets', (scope, cursor) => window.desktop.sessions(cursor, false, scope))
  const [target, choose] = useState(draft?.sessionId || '')
  const [text, change] = useState(draft?.text || '')
  const [start, first] = useState(() => localInput(draft?.runAt))
  const [interval, every] = useState((draft?.intervalSeconds ?? 0) / 60)
  const [end, until] = useState(draft?.expiresAt ? localInput(draft.expiresAt) : '')
  const [error, warn] = useState('')
  function save() {
    if (!(Date.parse(start) > Date.now())) { warn('首次运行时间需晚于当前时间。'); return }
    if (interval && end && !(Date.parse(end) > Date.parse(start))) { warn('到期时间需晚于首次运行。'); return }
    const runAt = new Date(start).toISOString()
    const expiresAt = interval && end ? new Date(end).toISOString() : undefined
    const intervalSeconds = interval ? interval * 60 : undefined
    const retry = draft && draft.sessionId === target && draft.text === text && draft.runAt === runAt &&
      draft.intervalSeconds === intervalSeconds && draft.expiresAt === expiresAt
    submit({ sessionId: target, text, runAt, expiresAt, intervalSeconds, requestId: retry ? draft.requestId : crypto.randomUUID() })
  }
  return <Modal label="创建自动化" close={close}>
    <form onSubmit={e => { e.preventDefault(); save() }}><fieldset>
      <label>目标会话<select required value={target} onChange={e => choose(e.target.value)}>
        <option value="">选择会话</option>
        {page.items.map(s => <option key={s.key} value={s.key}>{s.host.name} · {s.row.title}</option>)}
      </select></label>{page.footer}
      <label>首次运行<input required type="datetime-local" value={start} onChange={e => first(e.target.value)}/></label>
      <div className="segmented">{[[0,'仅一次'],[60,'每小时'],[1440,'每天'],[10080,'每周']].map(([n,title]) =>
        <button key={n} type="button" aria-pressed={n === interval} onClick={() => every(Number(n))}>{title}</button>)}</div>
      {interval > 0 && <label>到期时间<input type="datetime-local" value={end} onChange={e => until(e.target.value)}/></label>}
      <textarea className="version-editor" required maxLength={16000} rows={5} aria-label="自动化消息"
        placeholder="发送到目标会话的消息" value={text} onChange={e => change(e.target.value)}/>
      <p className="caption">按本地时间设置首次运行，消息开头会用作名称。{interval > 0 && '按固定间隔重复，到期时间留空表示长期运行。'}</p>
      {error && <p role="alert" className="warning">{error}</p>}
      <footer><button type="button" onClick={close}>取消</button><button className="primary" type="submit"
        disabled={!page.items.some(s => s.key === target) || !text.trim()}>创建</button></footer>
    </fieldset></form>
  </Modal>
}

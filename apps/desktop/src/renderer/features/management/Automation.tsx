import { memo, useState, type ReactNode } from 'react'
import { CalendarClock, ChevronDown, CirclePlay, History, Play, Plus, RotateCcw, TriangleAlert, X, Zap } from 'lucide-react'
import type { Control, Host, Session } from '../../../bridge/api'
import type { TimingChange, Automation as Detail, AutomationAction, Schedule } from '../../../bridge/management'
import { useViewMode } from '../../app/Sidebar'
import { rawID, scoped, scopeOf, type Device } from '../../../bridge/devices'
import { cn, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { Confirm, date, label, PageHeading, Panel, useDevicePages, type Operation } from './Panel'

const actions = { run: ['立即运行', Play], resume: ['恢复自动化', RotateCcw], cancel: ['取消自动化', X] } as const
const info = { run: '将向关联会话提交一次运行请求，保留原有计划。', resume: '恢复后将按计划继续运行，已到期的任务可能立即触发。',
  cancel: '停止后续触发，已发出的消息会保留。取消后无法恢复这项自动化。' }
const filters = ['当前任务','运行中','失败','历史'] as const
const symbols = { 当前任务: Zap, 运行中: CirclePlay, 失败: TriangleAlert, 历史: History }
function matches(item: Control, filter: typeof filters[number]) {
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
export function Automations({ hosts, tabs, open, operation }: {
  hosts: Device[]; tabs: ReactNode; open: (id: string) => void; operation: Operation
}) {
  const [q, search] = useState('')
  const [filter, setFilter] = useState<typeof filters[number]>('当前任务')
  const [selected, select] = useState('')
  const [owner, restrict] = useState<{key:string; device:string}>()
  const [version, bump] = useState(0)
  const refresh = () => bump(v => v + 1)
  const [creating, create] = useState(false)
  const [draft, save] = useState<Schedule>()
  const view = useViewMode('ui.automations.cards')
  const creators = hosts.filter(host => host.automationCreation && !host.readOnly)
  function schedule(input: Schedule) {
    const owner = creators.find(d => d.scope === scopeOf(input.sessionId))
    if (!owner) return
    create(false)
    void operation.run('正在创建自动化', async () => {
      try { await window.desktop.schedule(owner.scope, { ...input, sessionId: rawID(input.sessionId) }) }
      catch (error) { save(input); throw error }
      save(undefined)
      setFilter('当前任务')
      search('')
      select('')
      return '已创建自动化'
    }, refresh)
  }
  const page = useDevicePages<Control>(hosts, String(version),
    (scope, cursor) => window.desktop.control(scope, 'automations', cursor))
  const query = q.trim().toLocaleLowerCase()
  const rank = (item: Control) => item.status === 'error' ? 0 : item.lastRunStatus === 'running' ? 1 : 2
  const ownerKey = (host:Host, row:Control) => row.logicalSessionId || row.sessionId ?
    scoped(host.scope,(row.logicalSessionId ?? row.sessionId)!) : undefined
  const visible = owner ? page.items.filter(({row,host}) => ownerKey(host,row) === owner.key) : page.items
  const items = visible.filter(({ row, host }) => matches(row, filter) &&
    [row.name, row.description, row.logicalSessionId, row.sessionId, host.name].join(' ').toLocaleLowerCase().includes(query))
    .sort(({ row: a }, { row: b }) => rank(a) - rank(b) ||
      (filter === '历史' ? 0 : (a.nextRunAt || '9999').localeCompare(b.nextRunAt || '9999')) ||
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return <Panel tab="automations" view={view} refresh={refresh}
    search={{ label:'搜索自动化名称、消息或会话', value:q, onChange:search }}
    tools={creators.length > 0 && <IconButton label="创建自动化" disabled={operation.busy} onClick={() => create(true)}><Plus size={16}/></IconButton>}
    navigation={<>
      {tabs}
      {draft && <button disabled={operation.busy} onClick={() => create(true)}>继续编辑未提交的自动化</button>}
      <div className="scroller categories">
        {filters.map(name => {
          const Icon = symbols[name]
          const count = visible.filter(({ row }) => matches(row, name)).length
          return <button key={name} className="nav-row" aria-label={name} aria-description={'已加载 ' + count + ' 项'}
            aria-pressed={filter === name} onClick={() => { setFilter(name); select('') }}>
            <Icon size={16}/>{name} · {count}
          </button>
        })}
      </div>
    </>}>
    <PageHeading title={filter} icon={<Zap size={16}/>}/>
    {owner && <div className="reading-tools">
      <span className="clip">{owner.device} · {rawID(owner.key)} · 当前已加载 {visible.length} 项</span>
      <button onClick={() => {restrict(undefined);select('')}}>清除会话筛选</button>
    </div>}
    {creating && <CreateAutomation hosts={creators} draft={draft} close={() => { create(false); save(undefined) }} submit={schedule}/>}
    <div className={cn('automations', view.cards && 'cards')}>
      {items.map(({ row, key, host }) => {
        const expanded = selected === key
        return <article key={key} className="automation">
          <div className="automation-row">
            <div className="automation-name"><h2 title={row.name}>{row.name}</h2>
              <span className="clip">{hosts.length > 1 && host.name + ' · '}{row.description}</span></div>
            <div className="automation-time"><span><CalendarClock size={14}/>{timing(row)}</span>
              {row.nextRunAt && <time>下次执行 {date(row.nextRunAt)}</time>}</div>
            <div className="automation-tools">
              <span className="status-tag" data-state={row.status}>{label(row.status)}</span>
              <button aria-label={'详情 · ' + row.name} aria-expanded={expanded} onClick={() => select(expanded ? '' : key)}>
                详情<ChevronDown size={12}/></button>
            </div>
          </div>
          {/* Only the expanded plan requests run history and authorized actions. */}
          {expanded && <AutomationDetail key={version} item={row} host={host} operation={operation}
            narrow={!owner && ownerKey(host,row) ? () => {
              restrict({key:ownerKey(host,row)!,device:host.name})
              search('')
            } : undefined}
            refresh={refresh} open={id => open(scoped(host.scope, id))}/>}
        </article>
      })}
    </div>
    {page.footer}
    {page.value && !items.length && <div className="empty"><CalendarClock size={26}/>
      <p>{query || page.items.length ? '没有符合条件的结果' : '设备目前没有相关内容'}</p>
      <button onClick={() => query ? search('') : refresh()}>{query ? '清空搜索' : '刷新'}</button></div>}
  </Panel>
}

function AutomationDetail({ item, host, open, operation, refresh, narrow }: {
  narrow?:()=>void
  item: Control; host: Host; open: (id: string) => void; operation: Operation; refresh: () => void
}) {
  const [action, select] = useState<AutomationAction | 'takeover'>()
  const [editing, edit] = useState(false)
  const [cursor, seek] = useState<string>()
  function changeTiming(detail: Detail, changes: TimingChange) {
    edit(false)
    void operation.run('正在更新计划', async () => {
      await window.desktop.automationAction(host.scope, { id:detail.id, action:'edit', logicalSessionId:detail.logicalSessionId,
        expectedResourceVersion:detail.resourceVersion, edit:changes, confirmed:true })
      return '已更新计划'
    }, refresh)
  }
  const { value: detail, error } = useLoad(() => host.automationDetails ? window.desktop.automation(host.scope, item.id, cursor) : Promise.resolve(null), JSON.stringify([host.scope, item.id, cursor]))
  const data = detail ?? item
  const displayTime = (iso?:string) => {
    if (!iso || !detail?.timezone) return date(iso)
    const wall = wallTime(detail.timezone,iso)
    return wall ? wall.replace('T',' ')+' · '+detail.timezone : '无法识别计划时区'
  }
  const session = data.sessionId ?? data.logicalSessionId
  function submit(detail: Detail, action: AutomationAction | 'takeover') {
    void operation.run('正在提交「' + data.name + '」', async () => {
      const result = await window.desktop.automationAction(host.scope, { id: detail.id, action, logicalSessionId: detail.logicalSessionId,
        expectedResourceVersion: detail.resourceVersion, confirmed: true })
      return action === 'run' ? '「' + data.name + '」' + (label(result) || '已提交') : action === 'cancel' ? '已取消自动化' : '已恢复自动化'
    }, refresh)
  }
  return <div className="automation-detail">
    <div className="group">
      <section><CalendarClock size={19}/><div><strong>{timing(data, detail ?? undefined)}</strong>
        {item.description && <span>{item.description}</span>}</div><span>{label(data.status)}</span></section>
      {(data.nextRunAt || (detail?.runAt && data.status === 'active')) && <section>下次运行<time>{displayTime(data.nextRunAt || detail?.runAt)}</time></section>}
      {data.expiresAt && <section>到期时间<time>{displayTime(data.expiresAt)}</time></section>}
      {narrow && <button type="button" className="action-row" onClick={narrow}>仅看此会话的自动化</button>}
      {session && <button type="button" className="action-row" aria-label="打开会话" aria-description="关联会话"
        onClick={() => open(session)}>关联会话<span>打开会话</span></button>}
    </div>
    {!host.automationDetails ? <p className="caption">此主机只提供自动化概览。</p> :
      !detail ? <Status error={error} retry={refresh}/> : <>
        <div className="manage-actions operations">{detail.actions.map(key => {
          const [title, Icon] = actions[key]
          return <button key={key} disabled={operation.busy} onClick={() => select(key)} className={key === 'cancel' ? 'warning' : 'primary'}>
            <Icon size={14}/>{title}</button>
        })}
          {detail.canEdit && <button disabled={operation.busy} onClick={() => edit(true)}>编辑计划</button>}
          {detail.canTakeover && <button disabled={operation.busy} onClick={() => select('takeover')}>接管并恢复</button>}
        </div>
        {detail.timezone && <p className="caption">{detail.timezone} · {detail.missedPolicy === 'skip' ? '错过后跳过' :
          detail.missedPolicy === 'catchUp' ? '错过后补齐' : '错过后补执行一次'}</p>}
        {editing && <EditTiming detail={detail} close={() => edit(false)} save={changes => changeTiming(detail, changes)}/>}
        {!detail.actions.length && !detail.canEdit && !detail.canTakeover && <p className="caption">当前状态或设备权限仅支持查看。</p>}
        <h3 className="subheading"><History size={15}/>运行记录 <span className="caption">{detail.runCount > detail.runs.length ? '本页 ' + detail.runs.length + ' 条，共 ' : ''}{detail.runCount} 条</span></h3>
        <div className="group">{!detail.runs.length && <section>暂无运行记录</section>}
          {detail.runs.map(r => <section key={r.runId}><div><strong>{r.triggerKind === 'manual' ? '手动运行' : '计划运行'}</strong>
            <span>{date(r.startedAt || r.scheduledFor)}{r.completedAt && ' → ' + date(r.completedAt)}</span></div>
            <span className={r.status === 'failed' ? 'warning' : ''}>{label(r.status)}</span></section>)}
        </div>
        <div className="manage-actions operations">
          {cursor && <button onClick={() => seek(undefined)}>最新记录</button>}
          {detail.nextRunCursor && <button onClick={() => seek(detail.nextRunCursor)}>更早的运行</button>}
        </div>
        {action && <Confirm title={action === 'takeover' ? '接管并恢复' : actions[action][0]} close={() => select(undefined)} confirm={() => submit(detail, action)}>
          「{data.name}」{action === 'takeover' ? '将由当前用户接管，恢复后可能立即运行。' : info[action]}</Confirm>}
      </>}
  </div>
}

// The target Electron renderer provides Temporal. Keep this module's declarations local
// until TypeScript's ES library includes these methods.
declare const Temporal:{
  Instant:{from(iso:string):{toZonedDateTimeISO(zone:string):{toPlainDateTime():{toString(options:{smallestUnit:'minute'}):string}}}}
  ZonedDateTime:{from(input:string,options:{disambiguation:'reject'}):{epochMilliseconds:number}}
}
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
function wallTime(zone:string,iso?:string) {
  try {
    return Temporal.Instant.from(iso ?? new Date(Date.now()+3600000).toISOString())
      .toZonedDateTimeISO(zone).toPlainDateTime().toString({smallestUnit:'minute'})
  } catch { return '' }
}
function utcTime(clock:string,zone:string,original?:string) {
  // Preserve the original seconds and offset, including the repeated hour in autumn,
  // when a user edits only the name or the missed-run policy.
  if (original && clock && wallTime(zone,original) === clock) return original
  const time = Temporal.ZonedDateTime.from(clock+'['+zone+']',{disambiguation:'reject'})
  return new Date(time.epochMilliseconds).toISOString()
}
function scheduleTime(start:string,end:string,zone:string,original?:{timezone?:string;runAt?:string;expiresAt?:string}) {
  try {
    const source = (original?.timezone ?? localZone()) === zone ? original : undefined
    const runAt = utcTime(start,zone,source?.runAt)
    const expiresAt = end ? utcTime(end,zone,source?.expiresAt) : undefined
    if (Date.parse(runAt) <= Date.now()) return {error:'首次运行时间需晚于当前时间。'} as const
    if (expiresAt && Date.parse(expiresAt) <= Date.parse(runAt)) return {error:'到期时间需晚于首次运行。'} as const
    return {runAt,expiresAt} as const
  } catch { return {error:'所选时区内该时间不存在或重复，请另选时间，或改用 UTC 指定准确时刻。'} as const }
}
const ZoneField = memo(function ZoneField({zone,choose}:{zone:string;choose:(value:string)=>void}) {
  const choices = new Set([localZone(),'UTC',zone,...Intl.supportedValuesOf('timeZone')])
  return <label>计划时区<select value={zone} onChange={e=>choose(e.target.value)}>
    {Array.from(choices,z=><option key={z} value={z}>{z}</option>)}
  </select></label>
})

export function CreateAutomation({ hosts, draft, close, submit }: {
  hosts: Device[]
  draft?: Schedule; close: () => void; submit: (input: Schedule) => void
}) {
  const page = useDevicePages<Session>(hosts, 'schedule-targets', (scope, cursor) => window.desktop.sessions(cursor, false, scope))
  const [target, choose] = useState(draft?.sessionId || '')
  const advanced = hosts.some(host => host.scope === scopeOf(target) && host.automationOptions)
  const [name, rename] = useState(draft?.name ?? '')
  const [policy, choosePolicy] = useState<'skip'|'coalesce_once'>(draft?.missedPolicy ?? 'coalesce_once')
  const [chosen,chooseZone] = useState(() => draft?.timezone ?? localZone())
  const timezone = advanced ? chosen : localZone()
  const [text, change] = useState(draft?.text || '')
  const [start, first] = useState(() => wallTime(chosen,draft?.runAt))
  const [interval, every] = useState((draft?.intervalSeconds ?? 0) / 60)
  const [end, until] = useState(() => draft?.expiresAt ? wallTime(chosen,draft.expiresAt) : '')
  const [error, warn] = useState('')
  function save() {
    const timing = scheduleTime(start,interval ? end : '',timezone,draft)
    if (timing.runAt === undefined) { warn(timing.error); return }
    const {runAt,expiresAt} = timing
    const intervalSeconds = interval ? interval * 60 : undefined
    const options = advanced ? { name:name.trim() || undefined, timezone, missedPolicy:policy } : {}
    const retry = draft && draft.name === options.name && draft.timezone === options.timezone &&
      draft.missedPolicy === options.missedPolicy && draft.sessionId === target && draft.text === text && draft.runAt === runAt &&
      draft.intervalSeconds === intervalSeconds && draft.expiresAt === expiresAt
    submit({ ...options, sessionId: target, text, runAt, expiresAt, intervalSeconds, requestId: retry ? draft.requestId : crypto.randomUUID() })
  }
  return <Modal label="创建自动化" close={close}>
    <form onChange={()=>warn('')} onSubmit={e => { e.preventDefault(); save() }}><fieldset>
      <label>目标会话<select required value={target} onChange={e => choose(e.target.value)}>
        <option value="">选择会话</option>
        {page.items.map(s => <option key={s.key} value={s.key}>{s.host.name} · {s.row.title}</option>)}
      </select></label>{page.footer}
      {advanced && <label>计划名称<input maxLength={80} value={name} placeholder="默认使用消息开头" onChange={e => rename(e.target.value)}/></label>}
      {advanced && <ZoneField zone={timezone} choose={chooseZone}/>}
      <label>首次运行<input required type="datetime-local" value={start} onChange={e => first(e.target.value)}/></label>
      <div className="segmented">{[[0,'仅一次'],[60,'每小时'],[1440,'每天'],[10080,'每周']].map(([n,title]) =>
        <button key={n} type="button" aria-pressed={n === interval} onClick={() => every(Number(n))}>{title}</button>)}</div>
      {interval > 0 && <label>间隔分钟<input type="number" min={1} max={525600} required value={interval}
        onChange={e => every(Number(e.target.value))}/></label>}
      {advanced && <div className="segmented" role="group" aria-label="错过时间策略">
        <button type="button" aria-pressed={policy === 'coalesce_once'} onClick={() => choosePolicy('coalesce_once')}>补执行一次</button>
        <button type="button" aria-pressed={policy === 'skip'} onClick={() => choosePolicy('skip')}>跳过</button>
      </div>}
      {interval > 0 && <label>到期时间<input type="datetime-local" value={end} onChange={e => until(e.target.value)}/></label>}
      <textarea className="version-editor" required maxLength={16000} rows={5} aria-label="自动化消息"
        placeholder="发送到目标会话的消息" value={text} onChange={e => change(e.target.value)}/>
      <p className="caption">时间按 {timezone} 解释。{advanced && '切换时区时保留填写的钟点，执行时刻随之改变。'}执行主机需在线。{interval > 0 && '按固定间隔重复，到期时间留空表示长期运行。'}</p>
      {error && <p role="alert" className="warning">{error}</p>}
      <footer><button type="button" onClick={close}>取消</button><button className="primary" type="submit"
        disabled={!page.items.some(s => s.key === target) || !text.trim()}>创建</button></footer>
    </fieldset></form>
  </Modal>
}

function EditTiming({ detail, close, save }: { detail:Detail; close:()=>void; save:(input:TimingChange)=>void }) {
  const [name, rename] = useState(detail.name)
  const [timezone,chooseZone] = useState(() => detail.timezone ?? localZone())
  const [start, first] = useState(() => wallTime(timezone,detail.nextRunAt ?? detail.runAt))
  const [end, until] = useState(() => detail.expiresAt ? wallTime(timezone,detail.expiresAt) : '')
  const [error,warn] = useState('')
  const [interval, every] = useState(detail.intervalSeconds)
  const [policy, set] = useState<TimingChange['misfirePolicy']>(detail.missedPolicy === 'skip' ? 'skip' :
    detail.missedPolicy === 'catchUp' ? 'catchUp' : 'fireOnce')
  const valid = name.trim() && start && (!detail.intervalSeconds || !!interval)
  return <Modal label="编辑计划" close={close}>
    <form onChange={()=>warn('')} onSubmit={e => {
      e.preventDefault()
      const timing = scheduleTime(start,end,timezone,{timezone:detail.timezone,
        runAt:detail.nextRunAt ?? detail.runAt,expiresAt:detail.expiresAt})
      if (timing.runAt === undefined) { warn(timing.error); return }
      if (valid) save({ name:name.trim(), runAt:timing.runAt, intervalSeconds:interval,
        expiresAt:timing.expiresAt ?? null, timezone, misfirePolicy:policy })
    }}><fieldset>
      <label>名称<input required value={name} maxLength={80} onChange={e => rename(e.target.value)}/></label>
      <ZoneField zone={timezone} choose={chooseZone}/>
      <label>下次运行<input type="datetime-local" value={start} required onChange={e => first(e.target.value)}/></label>
      {detail.intervalSeconds && <label>固定间隔秒数<input type="number" min={60} max={31536000} required value={interval}
        onChange={e => every(Number(e.target.value))}/></label>}
      <label>到期时间<input type="datetime-local" value={end} onChange={e => until(e.target.value)}/></label>
      <div className="segmented" role="group" aria-label="错过时间策略">
        <button type="button" aria-pressed={policy==='fireOnce'} onClick={() => set('fireOnce')}>补执行一次</button>
        <button type="button" aria-pressed={policy==='skip'} onClick={() => set('skip')}>跳过</button>
        {detail.missedPolicy === 'catchUp' && <button type="button" aria-pressed={policy==='catchUp'} onClick={() => set('catchUp')}>补齐</button>}
      </div>
      <p className="caption">保留原消息和执行主机。切换时区时保留填写的钟点，执行时刻随之改变。</p>
      {error && <p className="warning" role="alert">{error}</p>}
      <footer><button type="button" onClick={close}>取消</button><button className="primary" disabled={!valid}>保存计划</button></footer>
    </fieldset></form>
  </Modal>
}

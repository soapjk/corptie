import { useMemo, useState } from 'react'
import { ArrowDownLeft, ArrowUpRight, ChartColumn, ChevronDown, Cpu, Info, Layers, List, RefreshCw, X } from 'lucide-react'
import type { Host } from '../../../bridge/api'
import { usageSummary, type UsagePeriod, type UsageReading, type UsageReport } from '../../../bridge/management'
import { cn, IconButton, Status, useLoad } from '../../ui/common'
import codex from '../../../../../macos/Sources/CopetsMac/Resources/ProviderIcons/codex.png?inline'
import claude from '../../../../../macos/Sources/CopetsMac/Resources/ProviderIcons/claude-code.png?inline'
import clacky from '../../../../../macos/Sources/CopetsMac/Resources/ProviderIcons/openclacky.png?inline'
import './TokenUsage.css'

const providers = new Map<string, [string, string?]>([['codex-app-server', ['Codex', codex]],
  ['claude-sdk', ['Claude Code', claude]], ['antigravity', ['Antigravity']], ['openclacky', ['OpenClacky', clacky]]])
const metrics = [['total', '已记录总量', Layers], ['input', '输入', ArrowDownLeft], ['output', '输出', ArrowUpRight]] as const
type Metric = typeof metrics[number][0]
const numbers = new Intl.NumberFormat('zh-CN')
const format = (n: number | null) => n === null ? '—' : numbers.format(n)
const share = (part: number, total: number, digits = 1) => Number((100 * part / total).toFixed(digits)) + '%'
function axis(value: number) {
  return value >= 1e8 ? format(value / 1e8) + ' 亿' : value >= 1e4 ? format(value / 1e4) + ' 万' : format(value)
}

export function TokenUsage({ active, device, issue }: { active: boolean; device?: Host; issue: string }) {
  const [days, change] = useState<UsagePeriod>(1)
  if (!active) return null
  if (device?.demo) return <p className="caption">本地演示不产生用量，请连接执行设备。</p>
  if (!device || device.readOnly || !device.online) return <p role="status" className="caption">{issue ||
    (device && !device.online ? '设备未连接，连接恢复后将自动更新' : '请选择有工作区权限的执行设备')}</p>
  return <UsageRequest key={device.scope} days={days} change={change} scope={device.scope}/>
}

function UsageRequest({ days, change, scope }: { days: UsagePeriod; change: (n: UsagePeriod) => void; scope: string }) {
  const [revision, refresh] = useState(0)
  const key = days + '/' + revision
  const { value, error } = useLoad(() => window.desktop.tokenUsage(days, scope), key)
  const date = useMemo(() => value && new Intl.DateTimeFormat('zh-CN',
    { dateStyle: 'short', timeStyle: 'short', timeZone: value.timeZone }), [value])
  return <>
    <div className="usage-toolbar">
      <div className="segmented" role="group" aria-label="统计范围">{([1, 7, 30] as const).map(n =>
        <button key={n} aria-pressed={days === n} onClick={() => change(n)}>{n === 1 ? '今天' : '近 ' + n + ' 天'}</button>)}</div>
      {value && <span>更新于 {date?.format(value.asOfMs)}</span>}
      <IconButton label="刷新用量" disabled={!value && !error} onClick={() => refresh(r => r + 1)}><RefreshCw size={15}/></IconButton>
    </div>
    {!value ? <Status error={error}/> : <>
      {value.status === 'rangeTooLarge' ? <p role="status">{days === 1 ? '今天的轮次过多，无法完整统计' : '轮次过多，请缩短统计范围'}</p>
        : !value.buckets.some(b => b.engines.length) ? <p className="caption">此时段没有记录到已结束的轮次</p>
        : <Breakdown key={key} report={value}/>}
      <div className="usage-foot"><span><Info size={13}/>仅统计可见的已结束轮次，未回报的轮次不计入用量和均值。</span>
        <span>开始记录 {date?.format(value.sinceMs)}</span></div>
    </>}
  </>
}

function slice(rows: UsageReading[]) {
  const summary = usageSummary(rows)
  const groups = new Map<string, UsageReading[]>()
  for (const row of rows) {
    const group = groups.get(row.providerId)
    if (group) group.push(row)
    else groups.set(row.providerId, [row])
  }
  const engines = Array.from(groups, ([id, readings]) => ({ id, ...(readings.length === rows.length ? summary : usageSummary(readings)) }))
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.id.localeCompare(b.id))
  const { sum } = summary
  const input = sum('input'), output = sum('output'), read = sum('cacheRead'), write = sum('cacheWrite'), thought = sum('thought')
  const restIn = input !== null && read !== null && write !== null && input >= read + write ? input - read - write : null
  const restOut = output !== null && thought !== null && output >= thought ? output - thought : null
  return { ...summary, engines, input, output, missing: !summary.turns ? '无记录' : !summary.measured ? '未回报' : '分项不全',
    cache: { 缓存读取: read, 缓存写入: write, 其余输入: restIn }, reasoning: { 推理: thought, 其余输出: restOut } }
}
type Slice = ReturnType<typeof slice>
type Point = Slice & { label: string; startMs: number }

function Breakdown({ report }: { report: UsageReport }) {
  const [index, choose] = useState<number>()
  const [table, show] = useState(false)
  const [metric, select] = useState<Metric>('total')
  const [expanded, expand] = useState<'input' | 'output'>()
  const { points, range, time } = useMemo(() => ({
    points: report.buckets.map(b => ({ label: b.label, startMs: b.startMs, ...slice(b.engines) })),
    range: slice(report.buckets.flatMap(b => b.engines)),
    time: new Intl.DateTimeFormat('zh-CN', { timeStyle: 'short', timeZone: report.timeZone }).format(report.asOfMs)
  }), [report])
  const current = index === undefined ? range : points[index]
  const selectPoint = (n: number) => { choose(n === index ? undefined : n); expand(undefined) }
  const { total, turns, measured } = current
  return <div className="usage-report">
    <div className="usage-overview">{metrics.map(([key, title, Icon]) => {
      const count = current[key]
      const sub = key === 'input' ? current.cache : current.reasoning
      const action = key === 'input' ? '缓存明细' : '推理明细'
      return <div key={key} className={cn('usage-tile', metric === key && 'active')}>
        <button className="usage-metric" aria-pressed={metric === key} onClick={() => { select(key); expand(undefined) }}>
          <span><Icon size={15}/>{title}{key !== 'total' && <small>{key === 'input' ? '含缓存' : '含推理'}</small>}</span>
          <strong>{format(count)}{key === 'total' && count !== null && <small>Token</small>}</strong>
        </button>
        <div className="usage-assist">
          {key === 'total' ? <>
            <span>{turns ? '已统计 ' + measured + ' / ' + turns + ' 轮' : '无记录'}</span>
            {turns > measured && <span className="usage-gap">{turns - measured} 轮未回报</span>}
          </> : <>
            <span>{count === null ? current.missing : total ? '占总量 ' + share(count, total, 2) : ''}</span>
            {Object.values(sub).some(n => n !== null) && <button aria-expanded={expanded === key}
              onClick={() => { select(key); expand(expanded === key ? undefined : key); show(false) }}>
              {action}<ChevronDown size={13}/></button>}
          </>}
        </div>
      </div>
    })}</div>
    {expanded && <div className="usage-breakout">{Object.entries(expanded === 'input' ? current.cache : current.reasoning)
      .map(([label, count]) => count !== null && <span key={label}>{label}<b>{format(count)}</b></span>)}</div>}
    <div className="usage-content">
      <div className="usage-heading">
        <h2>{report.days === 1 ? '每小时' : '每日'}{metric === 'total' ? '用量' : metric === 'input' ? '输入' : '输出'}</h2>
        {index === undefined ? <span>{report.timeZone}</span> : <button className="usage-selected"
          aria-label="全部时段" title="全部时段" onClick={() => selectPoint(index)}>{points[index].label}<X size={13}/></button>}
        <div className="segmented" role="group" aria-label="展示方式">
          <IconButton label="趋势" aria-pressed={!table} onClick={() => show(false)}><ChartColumn size={15}/></IconButton>
          <IconButton label="明细" aria-pressed={table} onClick={() => show(true)}><List size={15}/></IconButton>
        </div>
      </div>
      {table ? <div className="usage-details">
        <div><span>时段</span><span>已统计轮次</span><span>总量</span><span>输入</span><span>输出</span></div>
        {points.map((p, i) => <button key={p.startMs} aria-pressed={index === i} onClick={() => selectPoint(i)}>
          <span>{p.label}</span><span>{p.coverage}</span>{metrics.map(([key]) =>
            <span key={key} className={metric === key ? 'emphasis' : ''}>{format(p[key])}</span>)}
        </button>)}
      </div> : <>
        <Trend {...{ points, metric, index, selectPoint }} hourly={report.days === 1}/>
        <div className="usage-key"><i/>{report.days === 1 ? '本小时' : '今天'}截至 {time}<span>点选时段查看详情</span></div>
      </>}
    </div>
    <Engines current={current}/>
  </div>
}

function Trend({ points, metric, index, selectPoint, hourly }: {
  points: Point[]; metric: Metric; index?: number; selectPoint: (index: number) => void; hourly: boolean
}) {
  const values = points.map(p => p[metric])
  const peak = Math.max(0, ...values.map(n => n ?? 0))
  const focus = index ?? (peak ? values.indexOf(peak) : -1)
  const target = Math.max(1, peak / 4)
  const base = 10 ** Math.floor(Math.log10(target))
  const step = ([1, 2, 5, 10].find(n => n * base >= target) ?? 10) * base
  const amount = values[focus]
  const end = hourly && points[focus + 1] ? ' – ' + points[focus + 1].label : ''
  return <div className="usage-plot">
    {[0, 1, 2, 3, 4].map(i => <div key={i} className="usage-axis" style={{ bottom: i * 25 + '%' }}>
      <span>{axis(i * step)}</span></div>)}
    {points.map((p, i) => {
      const n = values[i]
      const title = p.label + ' · ' + (n === null ? p.missing : format(n) + ' Token') + ' · ' + p.coverage
      return <button key={p.startMs} aria-pressed={index === i} title={title} aria-label={title}
        className={cn('usage-slot', i === focus && 'strong', i === points.length - 1 && 'current')}
        onClick={() => selectPoint(i)}>
        {n ? <i style={{ height: (25 * n / step) + '%' }}/> : n === 0 ? '0' :
          points.length <= 7 ? <small>{p.missing}</small> : p.turns > 0 && '—'}
        <span className={cn(i % Math.ceil(points.length / 8) === 0 && 'wide-tick',
          i % Math.ceil(points.length / 4) === 0 && 'small-tick')}>{p.label.slice(0, 5)}</span>
      </button>
    })}
    {!!amount && <b className="usage-marker" style={{ left: 'clamp(79px,' + 100 * (focus + .5) / points.length + '%,100% - 79px)', bottom: 25 * amount / step + '%' }}>
      {index === undefined ? '峰值  ' + points[focus].label + end : points[focus].label + ' · ' + format(amount)}
    </b>}
  </div>
}

function EngineName({ id }: { id: string }) {
  const [name, logo] = providers.get(id) ?? [id]
  return <strong>{logo ? <img src={logo} width="20" height="20" alt=""/> : <Cpu size={17}/>}{name}</strong>
}

function Engines({ current }: { current: Slice }) {
  const { engines, total, measured } = current
  if (!engines.length) return null
  if (engines.length === 1) return <div className="usage-single">
    <span>执行引擎</span><EngineName id={engines[0].id}/>
    <span>{total !== null && measured ? '每轮平均 ≈ ' + format(Math.round(total / measured)) + ' Token' : '未回报'}</span>
  </div>
  return <div className="usage-engines">
    <h2>执行引擎</h2>
    <div><span>名称</span><span>已统计轮次</span><span>总量</span><span>占比</span></div>
    {engines.map(engine => {
      const n = engine.total
      return <div key={engine.id}>
        <EngineName id={engine.id}/><span>{engine.measured} / {engine.turns}</span><b>{format(n)}</b>
        <span>{n === null ? '未回报' : total ?
          <><meter min={0} max={total} value={n} aria-hidden="true"/>{share(n, total)}</> : '—'}</span>
      </div>
    })}
  </div>
}

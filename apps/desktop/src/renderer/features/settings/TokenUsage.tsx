import { uiText, uiLanguage } from '../../../bridge/locale'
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
const metrics = [['total', uiText('已记录总量', "Recorded total"), Layers], ['input', uiText('输入', "Input"), ArrowDownLeft], ['output', uiText('输出', "Output"), ArrowUpRight]] as const
type Metric = typeof metrics[number][0]
const numbers = new Intl.NumberFormat(uiLanguage)
const format = (n: number | null) => n === null ? '—' : numbers.format(n)
const share = (part: number, total: number, digits = 1) => Number((100 * part / total).toFixed(digits)) + '%'
function axis(value: number) {
  if (uiLanguage==='en') return value>=1e6 ? format(value/1e6)+'M' : value>=1e3 ? format(value/1e3)+'K' : format(value)
  return value >= 1e8 ? format(value / 1e8) + ' 亿' : value >= 1e4 ? format(value / 1e4) + ' 万' : format(value)
}

export function TokenUsage({ active, device, issue }: { active: boolean; device?: Host; issue: string }) {
  const [days, change] = useState<UsagePeriod>(1)
  if (!active) return null
  if (device?.demo) return <p className="caption">{uiText("本地演示不产生用量，请连接执行设备。", "Local demo has no usage. Connect an execution device.")}</p>
  if (!device || device.readOnly || !device.online) return <p role="status" className="caption">{issue ||
    (device && !device.online ? uiText('设备未连接，连接恢复后将自动更新', "Device offline. Usage will update when it reconnects.") : uiText('请选择有工作区权限的执行设备', "Select a device with workspace access"))}</p>
  return <UsageRequest key={device.scope} days={days} change={change} scope={device.scope}/>
}

function UsageRequest({ days, change, scope }: { days: UsagePeriod; change: (n: UsagePeriod) => void; scope: string }) {
  const [revision, refresh] = useState(0)
  const key = days + '/' + revision
  const { value, error } = useLoad(() => window.desktop.tokenUsage(days, scope), key)
  const date = useMemo(() => value && new Intl.DateTimeFormat(uiLanguage,
    { dateStyle: 'short', timeStyle: 'short', timeZone: value.timeZone }), [value])
  return <>
    <div className="usage-toolbar">
      <div className="segmented" role="group" aria-label={uiText("统计范围", "Time range")}>{([1, 7, 30] as const).map(n =>
        <button key={n} aria-pressed={days === n} onClick={() => change(n)}>{n === 1 ? uiText('今天', "Today") : uiText('近 ', "Last ") + n + uiText(' 天', " d")}</button>)}</div>
      {value && <span>{uiText("更新于", "Updated")} {date?.format(value.asOfMs)}</span>}
      <IconButton label={uiText("刷新用量", "Refresh usage")} disabled={!value && !error} onClick={() => refresh(r => r + 1)}><RefreshCw size={15}/></IconButton>
    </div>
    {!value ? <Status error={error}/> : <>
      {value.status === 'rangeTooLarge' ? <p role="status">{days === 1 ? uiText('今天的轮次过多，无法完整统计', "Too many turns to report today’s full usage.") : uiText('轮次过多，请缩短统计范围', "Too many turns. Choose a shorter period.")}</p>
        : !value.buckets.some(b => b.engines.length) ? <p className="caption">{uiText("此时段没有记录到已结束的轮次", "No completed turns recorded in this period.")}</p>
        : <Breakdown key={key} report={value}/>}
      <div className="usage-foot"><span><Info size={13}/>{uiText("仅统计可见的已结束轮次，未回报的轮次不计入用量和均值。", "Only visible completed turns are shown. Totals and averages exclude unreported turns.")}</span>
        <span>{uiText("开始记录", "Recording since")} {date?.format(value.sinceMs)}</span></div>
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
  return { ...summary, engines, input, output, missing: !summary.turns ? uiText('无记录', "No records") : !summary.measured ? uiText('未回报', "Not reported") : uiText('分项不全', "Incomplete breakdown"),
    cache: { [uiText('缓存读取','Cache reads')]: read, [uiText('缓存写入','Cache writes')]: write, [uiText('其余输入','Other input')]: restIn },
    reasoning: { [uiText('推理','Reasoning')]: thought, [uiText('其余输出','Other output')]: restOut } }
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
    time: new Intl.DateTimeFormat(uiLanguage, { timeStyle: 'short', timeZone: report.timeZone }).format(report.asOfMs)
  }), [report])
  const current = index === undefined ? range : points[index]
  const selectPoint = (n: number) => { choose(n === index ? undefined : n); expand(undefined) }
  const { total, turns, measured } = current
  return <div className="usage-report">
    <div className="usage-overview">{metrics.map(([key, title, Icon]) => {
      const count = current[key]
      const sub = key === 'input' ? current.cache : current.reasoning
      const action = key === 'input' ? uiText('缓存明细', "Cache details") : uiText('推理明细', "Reasoning details")
      return <div key={key} className={cn('usage-tile', metric === key && 'active')}>
        <button className="usage-metric" aria-pressed={metric === key} onClick={() => { select(key); expand(undefined) }}>
          <span><Icon size={15}/>{title}{key !== 'total' && <small>{key === 'input' ? uiText('含缓存', "incl. cache") : uiText('含推理', "incl. reasoning")}</small>}</span>
          <strong>{format(count)}{key === 'total' && count !== null && <small>Token</small>}</strong>
        </button>
        <div className="usage-assist">
          {key === 'total' ? <>
            <span>{turns ? uiText('已统计 ', "Recorded ") + measured + ' / ' + turns + uiText(' 轮', " turns") : uiText('无记录', "No records")}</span>
            {turns > measured && <span className="usage-gap">{turns - measured} {uiText("轮未回报", " unreported turns")}</span>}
          </> : <>
            <span>{count === null ? current.missing : total ? uiText('占总量 ', "Share of total ") + share(count, total, 2) : ''}</span>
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
        <h2>{report.days === 1 ? uiText('每小时', "Hourly") : uiText('每日', "Daily")}{metric === 'total' ? uiText('用量', "Usage") : metric === 'input' ? uiText('输入', "Input") : uiText('输出', "Output")}</h2>
        {index === undefined ? <span>{report.timeZone}</span> : <button className="usage-selected"
          aria-label={uiText("全部时段", "Entire period")} title={uiText("全部时段", "Entire period")} onClick={() => selectPoint(index)}>{points[index].label}<X size={13}/></button>}
        <div className="segmented" role="group" aria-label={uiText("展示方式", "View")}>
          <IconButton label={uiText("趋势", "Chart")} aria-pressed={!table} onClick={() => show(false)}><ChartColumn size={15}/></IconButton>
          <IconButton label={uiText("明细", "Table")} aria-pressed={table} onClick={() => show(true)}><List size={15}/></IconButton>
        </div>
      </div>
      {table ? <div className="usage-details">
        <div><span>{uiText("时段", "Period")}</span><span>{uiText("已统计轮次", "Turns reported")}</span><span>{uiText("总量", "Total")}</span><span>{uiText("输入", "Input")}</span><span>{uiText("输出", "Output")}</span></div>
        {points.map((p, i) => <button key={p.startMs} aria-pressed={index === i} onClick={() => selectPoint(i)}>
          <span>{p.label}</span><span>{p.coverage}</span>{metrics.map(([key]) =>
            <span key={key} className={metric === key ? 'emphasis' : ''}>{format(p[key])}</span>)}
        </button>)}
      </div> : <>
        <Trend {...{ points, metric, index, selectPoint }} hourly={report.days === 1}/>
        <div className="usage-key"><i/>{report.days === 1 ? uiText('本小时', "This hour") : uiText('今天', "Today")}{uiText("截至", "As of")} {time}<span>{uiText("点选时段查看详情", "Select a period for details")}</span></div>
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
      {index === undefined ? uiText('峰值  ', "Peak ") + points[focus].label + end : points[focus].label + ' · ' + format(amount)}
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
    <span>{uiText("执行引擎", "Provider")}</span><EngineName id={engines[0].id}/>
    <span>{total !== null && measured ? uiText('每轮平均 ≈ ', "Per turn ≈ ") + format(Math.round(total / measured)) + ' Token' : uiText('未回报', "Not reported")}</span>
  </div>
  return <div className="usage-engines">
    <h2>{uiText("执行引擎", "Provider")}</h2>
    <div><span>{uiText("名称", "Name")}</span><span>{uiText("已统计轮次", "Turns reported")}</span><span>{uiText("总量", "Total")}</span><span>{uiText("占比", "Share")}</span></div>
    {engines.map(engine => {
      const n = engine.total
      return <div key={engine.id}>
        <EngineName id={engine.id}/><span>{engine.measured} / {engine.turns}</span><b>{format(n)}</b>
        <span>{n === null ? uiText('未回报', "Not reported") : total ?
          <><meter min={0} max={total} value={n} aria-hidden="true"/>{share(n, total)}</> : '—'}</span>
      </div>
    })}
  </div>
}

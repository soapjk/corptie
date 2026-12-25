import { useState } from 'react'
import { ChevronDown, Monitor, RefreshCw } from 'lucide-react'
import { usageSummary, type UsagePeriod, type UsageReport } from '../../../bridge/management'
import { Modal, Status, useLoad } from '../../ui/common'
import { useDevices } from '../console/Devices'

const providers = new Map([['codex-app-server', 'Codex'], ['claude-sdk', 'Claude Code'],
  ['antigravity', 'Antigravity'], ['openclacky', 'OpenClacky']])
const fields = [['input', '输入（含缓存）'], ['output', '输出（含推理）'], ['cacheRead', '缓存读取'],
  ['cacheWrite', '缓存写入'], ['thought', '推理']] as const
const format = (n: number | null) => n?.toLocaleString('zh-CN') ?? '—'

export function TokenUsage() {
  const { selected, issue } = useDevices()
  const devices = selected.filter(d => d.kind !== 'projects' && !d.readOnly)
  const [target, select] = useState<string>()
  const [picker, show] = useState(false)
  const [days, change] = useState<UsagePeriod>(7)
  const device = target ? devices.find(d => d.id === target) : devices[0]
  return <>
    <h1>用量统计</h1>
    <div className="usage-toolbar">
      <div className="segmented">{([1, 7, 30] as const).map(n =>
        <button key={n} aria-pressed={days === n} onClick={() => change(n)}>{n === 1 ? '今天' : '近 ' + n + ' 天'}</button>)}</div>
      <button onClick={() => show(true)} disabled={!devices.length}>
        <Monitor size={15}/>{device?.name ?? '选择设备'}<ChevronDown size={12}/>
      </button>
    </div>
    {picker && <Modal label="选择设备" close={() => show(false)}>
      {devices.map(d => <button key={d.id} aria-pressed={d.id === device?.id}
        onClick={() => { select(d.id); show(false) }}>{d.name}{!d.online && ' · 离线'}</button>)}
    </Modal>}
    {device?.demo ? <p className="caption">本地演示不产生用量，请连接执行设备。</p>
      : device?.online ? <UsageRequest key={device.scope + '/' + days} days={days} scope={device.scope}/>
      : <p role="status" className="caption">{issue || (device ? '设备未连接，连接恢复后将自动更新' : '请选择有工作区权限的执行设备')}</p>}
  </>
}

function UsageRequest({ days, scope }: { days: UsagePeriod; scope: string }) {
  const [revision, refresh] = useState(0)
  const { value, error } = useLoad(() => window.desktop.tokenUsage(days, scope), String(revision))
  const reload = () => refresh(r => r + 1)
  if (!value) return <Status error={error} retry={reload}/>
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: value.timeZone })
  return <>
    <div className="usage-toolbar">
      <span className="caption">更新于 {date.format(value.asOfMs)} · {value.timeZone}</span>
      <button onClick={reload}><RefreshCw size={14}/>刷新</button>
    </div>
    {value.status === 'rangeTooLarge' ? <p role="status">{days === 1 ? '今天的轮次过多，无法完整统计' : '轮次过多，请缩短统计范围'}</p>
      : !value.buckets.some(b => b.engines.length) ? <p className="caption">此时段没有记录到已结束的轮次</p>
      : <Breakdown report={value}/>}
    <p className="caption">开始记录 {date.format(value.sinceMs)} · {value.timeZone} · 仅含当前可见的保留记录</p>
  </>
}

function Breakdown({ report }: { report: UsageReport }) {
  const [index, choose] = useState<number>()
  const [table, show] = useState(false)
  const [expanded, expand] = useState(false)
  const points = report.buckets.map(b => ({ ...b, ...usageSummary(b.engines) }))
  const max = Math.max(1, ...points.map(p => p.total ?? 0))
  const rows = index === undefined ? points.flatMap(p => p.engines) : points[index].engines
  const summary = usageSummary(rows)
  const hasTrend = points.some(p => p.total !== null)
  const details = table || !hasTrend
  const engines = [...new Set(rows.map(r => r.providerId))].map(id =>
    ({ id, ...usageSummary(rows.filter(r => r.providerId === id)) })).sort((a, b) => (b.total ?? -1) - (a.total ?? -1))
  return <>
    <div className="usage-toolbar">
      <strong>{index === undefined ? '所选时段' : points[index].label} · {format(summary.total)} Token</strong>
      {index !== undefined && <button onClick={() => choose(undefined)}>全部时段</button>}
      {hasTrend && <div className="segmented">
        <button aria-pressed={!table} onClick={() => show(false)}>趋势</button>
        <button aria-pressed={table} onClick={() => show(true)}>明细</button>
      </div>}
    </div>
    <p className="caption">{summary.coverage}{summary.partial && ' · 部分轮次未提供用量'}</p>
    {summary.total !== null && <div className="usage-fields">{fields.map(([key, name]) => {
      const n = summary.sum(key)
      return (n === null || !expanded) && key !== 'input' && key !== 'output' ? null
        : <div key={key}><div className="caption">{name}</div>{format(n)}</div>
    })}{fields.slice(2).some(([key]) => summary.sum(key) !== null) &&
      <button aria-expanded={expanded} onClick={() => expand(!expanded)}>缓存与推理<ChevronDown size={12}/></button>}</div>}
    <div className={details ? 'group' : 'usage-plot'}>
      {points.map((point, i) => {
        const title = point.label + ' · ' + format(point.total) + ' Token · ' + point.coverage
        return <button key={point.startMs} aria-pressed={index === i} title={title} aria-label={title}
          className={details ? 'action-row' : 'usage-slot'} onClick={() => choose(index === i ? undefined : i)}>
          {details ? <>{point.label}<span>{point.coverage}</span><span>{format(point.total)}</span></>
            : point.total !== null && <span style={{ height: (100 * point.total / max) + '%' }}/>}
        </button>
      })}
    </div>
    {!details && <div className="usage-toolbar caption"><span>{points[0].label}</span>
      {points.length > 1 && <span>{points[points.length - 1].label}</span>}</div>}
    <p className="caption">仅统计引擎回报的逐轮用量。缓存和推理已包含在输入和输出中。</p>
    {!!engines.length && <><h3 className="subheading">执行引擎</h3>
      <div className="group">{engines.map(({ id, total, coverage }) => {
        return <section key={id}><div><strong>{providers.get(id) ?? id}</strong><span>{coverage}</span></div>
          {summary.total && total !== null ? <span>{(total / summary.total).toLocaleString('zh-CN',
            { style: 'percent', maximumFractionDigits: 1 })}</span> : null}
          <strong>{format(total)}</strong></section>
      })}</div></>}
  </>
}

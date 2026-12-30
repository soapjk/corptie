import { uiText } from '../../../bridge/locale'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, CircleAlert, Ellipsis, FileText, Minimize2, PencilLine, Search, Terminal, Wrench } from 'lucide-react'
import { cn } from '../../ui/common'
import { CopyText } from './MessageRow'
import { actionLabel, command, elapsed, seconds, stepState, type ActivityRow } from './activity'

const icons = { terminal: Terminal, file: FileText, edit: PencilLine, search: Search, tool: Wrench,
  analysis: Ellipsis, history: CheckCircle2 }

function Clock({ start, live }: { start: number; live: boolean }) {
  const [now, update] = useState(Date.now)
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => update(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live])
  return <div className="message activity-line"><span className="activity-clock">{uiText("已工作", "Worked for")} {elapsed(now - start)}</span></div>
}

function Field({ title, text }: { title: string; text: string }) {
  return <div className="activity-field">
    <span>{title}</span><pre tabIndex={0} aria-label={title}>{text}</pre>
    <CopyText text={text} label={uiText('复制', "Copy") + title}/>
  </div>
}

type Line = Exclude<ActivityRow, { kind: 'message' }>
export const ActivityLine = memo(function ActivityLine({ item, live, focused, toggle }: {
  item: Line; live: boolean; focused: boolean; toggle: (key: string, open: boolean) => void
}) {
  const control = useRef<HTMLButtonElement>(null)
  const row = item.kind === 'action' ? item.row : undefined
  const ordinal = item.kind === 'action' ? item.ordinal : undefined
  const action = useMemo(() => row && actionLabel(row, ordinal), [row, ordinal])
  if (item.kind === 'time') return <Clock start={item.start} live={live}/>
  const heading = item.kind === 'heading'
  const label = heading ? { icon: item.icon, verb: item.title, target: undefined } : action!
  const status = heading ? '' : stepState(item.row, item.live)
  const failed = heading ? item.failed : status === uiText('失败', "Failed")
  const Icon = failed ? CircleAlert : icons[label.icon]
  const tool = row?.tool
  const input = tool?.input
  const output = tool ? tool.result : row?.text
  const spent = tool?.durationMs ?? row?.durationMs
  if (row?.type === 'contextCompaction' && !row.text) {
    const StatusIcon = failed ? CircleAlert : Minimize2
    return <div className={cn('message', 'activity-line', focused && 'match')} data-message={row.id}>
      <span className={cn('activity-context', failed && 'warning')}>
        <StatusIcon size={14} aria-hidden/>
        {[label.verb, status, spent != null && seconds(spent)].filter(Boolean).join(' · ')}
      </span>
    </div>
  }
  return <div className={cn('message', 'activity-line', focused && 'match')} data-message={row?.id}
    onKeyDown={e => {
      if (e.key === 'Escape' && item.open) {
        e.preventDefault()
        e.stopPropagation()
        control.current?.focus({ preventScroll: true })
        toggle(item.key, false)
      }
    }}>
    <div className={cn('activity-content', !heading && item.nested && 'nested')}>
      <button ref={control} type="button" className={cn('activity-toggle', heading && 'summary', failed && 'warning')}
        aria-expanded={item.open} onClick={() => toggle(item.key, !item.open)}>
        <Icon size={14} aria-hidden/>
        {label.verb && <span className={heading ? undefined : 'clip'}>{label.verb}</span>}
        {label.target && <code className="clip">{label.target}</code>}
        {!heading && <>
          {status && <span className="activity-status">{status}</span>}
          <span className="activity-metrics">
            {spent != null && <span>{seconds(spent)}</span>}
            {item.open && tool?.exitCode != null && <span>{uiText("退出码", "Exit code")} {tool.exitCode}</span>}
          </span>
        </>}
        <ChevronRight size={12} className="chevron" aria-hidden/>
      </button>
      {item.open && row && <div className="activity-detail">
        {input && <Field title={command(row) ? uiText('命令', "Command") : uiText('输入', "Input")} text={input}/>}
        {output && <Field title={row.type === 'reasoning' ? uiText('分析', "Analysis") : uiText('输出', "Output")} text={output}/>}
        {!input && !output && <span>{status === uiText('执行中', "Running") ? uiText('等待输出', "Waiting for output") : uiText('没有可显示的执行详情', "No execution details available")}</span>}
      </div>}
    </div>
  </div>
})

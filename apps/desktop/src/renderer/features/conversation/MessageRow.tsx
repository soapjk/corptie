import { uiText } from '../../../bridge/locale'
import { EditUndelivered, ReviewTurn } from './MessageOperations'
import { ForkButton } from './SessionActions'
import { isValidElement, lazy, memo, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { Check, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDot, Copy, ListChecks, PencilLine, Quote, Terminal } from 'lucide-react'
import { isStreamingStatus, type Message } from '../../../bridge/api'
import { cn, IconButton } from '../../ui/common'
import { CancelQueued, Decision } from './Decision'
import { artifactPin } from '../../../bridge/management'
import { ArtifactButton, FileButton, messagePath } from './SessionFiles'
import { Attachment } from './Attachment'

const plugins = [gfm]
export function CopyText({ text, label = uiText('复制消息', "Copy message") }: { text: string; label?: string }) {
  const [done, set] = useState(false)
  const [error, fail] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return <IconButton label={error ? uiText('请选中文字复制', "Select text to copy") : done ? uiText('已复制', "Copied") : label}
    onClick={async () => {
      try {
        await window.desktop.copy(text)
        fail(false); set(true); clearTimeout(timer.current)
        timer.current = window.setTimeout(() => set(false), 1200)
      } catch { fail(true) }
    }}>{done ? <Check size={13}/> : <Copy size={13}/>}</IconButton>
}
const markdown = {
  pre({ children }: { children?: ReactNode }) {
    if (!isValidElement<{ className?: string; children?: ReactNode }>(children) ||
        typeof children.props.children !== 'string') return <pre>{children}</pre>
    const language = children.props.className?.match(/language-(\S+)/)?.[1]
    return <div className="code-block"><div><span>{language ?? uiText('代码', "Code")}</span>
      <CopyText text={children.props.children.replace(/\n$/, '')} label={uiText("复制代码", "Copy code")}/></div>
      <pre>{children}</pre></div>
  }
}
const statusText = new Map(Object.entries({ running: uiText('执行中', "Running"), inProgress: uiText('进行中', "In progress"), pending: uiText('待处理', "Needs attention"),
  blocked: uiText('受阻', "Blocked"), failed: uiText('失败', "Failed"), cancelled: uiText('已取消', "Cancelled"), stopped: uiText('已停止', "Stopped"), completed: uiText('已完成', "Completed"), skipped: uiText('已跳过', "Skipped") }))
function Execution({ row }: { row: Message }) {
  const [open, expand] = useState(false)
  const Icon = row.steps ? ListChecks : Terminal
  const status = row.tool?.status ?? row.status
  const summary = row.text || row.tool?.name || (row.steps ? uiText('执行清单', "Execution checklist") : uiText('工具执行', "Tool execution"))
  const count = row.steps?.filter(step => step.status === 'completed').length
  return <div className="execution">
    <button aria-expanded={open} onClick={() => expand(!open)}><Icon size={15}/>
      <span className="plain">{summary}</span>
      {row.steps && <span className="count">{count} / {row.steps.length}</span>}
      {status === 'completed' ? <CircleCheck size={14} aria-label={uiText("已完成", "Completed")}/> :
        status && <small className={cn((status === 'failed' || status === 'blocked') && 'warning')}>{statusText.get(status)}</small>}
      <ChevronRight size={13} className="chevron"/>
    </button>
    {open && <div className="steps">
      {row.plan?.explanation && <p>{row.plan.explanation}</p>}
      {row.steps?.map((step, i) => {
        const Mark = step.status === 'completed' ? Check : step.status === 'inProgress' ? CircleDot :
          ['failed','blocked'].includes(step.status) ? CircleAlert : Circle
        return <div key={i}><Mark size={14} aria-label={statusText.get(step.status) ?? uiText('状态未知', "Unknown status")}/>
          <span>{step.text}{step.condition && <small>{step.condition}</small>}
            {step.reason && <small className="warning">{step.reason}</small>}</span></div>
      })}
      {row.plan?.stopReason && <p className="warning">{row.plan.stopReason}</p>}
      {row.tool ? <>
        <strong>{row.tool.name}</strong>
        {row.tool.input && <><small>{uiText("输入", "Input")}</small><pre>{row.tool.input}</pre></>}
        {row.tool.result && <><small>{uiText("结果", "Result")}</small><pre>{row.tool.result}</pre></>}
      </> : !row.steps && <small>{statusText.get(status ?? '') ?? uiText('暂无更多执行信息', "No further execution details")}</small>}
    </div>}
  </div>
}

const InteractionCard = lazy(() => import('./InteractionCard'))

export type Insert = (value: string, quoted: boolean, files?: File[]) => void
export const MessageRow = memo(function MessageRow({ withdraw, deleteUnreceived, changeRoute, canManage, row, id, focused, live, collaboration, cancelQueued, insert }: {
  withdraw?:boolean; deleteUnreceived?:boolean; changeRoute?:number
  canManage:boolean; row: Message; id: string; focused: boolean; live: boolean; collaboration: boolean; cancelQueued: boolean; insert: Insert
}) {
  const user = row.type === 'userMessage'
  const execution = row.steps || row.tool || ['toolCall','toolExecution','toolResult','commandExecution','coordinationProgress'].includes(row.type)
  const progress = row.presentationRole === 'commentary' || (row.status === 'running' && row.presentationRole !== 'final_answer')
  const running = progress || (row.type === 'agentMessage' && isStreamingStatus(row.status))
  const decision = row.options?.length || row.question || row.type === 'collaborationConfirmation' || row.presentationRole === 'collaboration_confirmation'
  return <div className={cn('message', user && 'mine', focused && 'match')} data-message={row.id}>
    {row.withdrawn ? <><small className="muted">{uiText("消息已撤回", "Message withdrawn")}</small>
      {live && user && canManage && withdraw && <EditUndelivered id={id} row={row} insert={insert} withdraw/>}</> : decision ?
      <Decision row={row} id={id} live={live} collaboration={collaboration}/> : execution ? <Execution row={row}/> :
    <article className={cn(user ? 'bubble' : 'reply', progress && 'progress-text', row.presentationRole === 'commentary' && 'commentary')}>
      {!!row.attachments?.length && <div className="media-grid">{row.attachments.map((file, index) =>
        <Attachment id={id} item={row.id} key={index + file} index={index} label={file}/>)}</div>}
      {row.audio?.map((clip, index) => <Attachment id={id} item={row.id} key={index} index={index}
        label={uiText("语音消息", "Voice message")} seconds={Math.ceil(clip.sampleCount / 24000)}/>)}
      {user || running || row.text.length > 16000 ? <PlainMessage text={row.text}/> :
        <Markdown skipHtml remarkPlugins={plugins} disallowedElements={['input']} unwrapDisallowed
          urlTransform={url => artifactPin(url) ? url : messagePath(url)} components={{ ...markdown,
            img: ({ src, alt }) => {
              const pin = typeof src === 'string' && artifactPin(src)
              return pin && canManage ? <ArtifactButton id={id} pin={pin}>{alt || uiText('查看图片', "View image")} · v{pin.version}</ArtifactButton> : <>{alt}</>
            },
            a: ({ href, children }) => {
              if (!href || row.withdrawn) return <>{children}</>
              const pin = artifactPin(href)
              if (pin && !canManage) return <>{children}</>
              return pin ? <ArtifactButton id={id} pin={pin}>{children}</ArtifactButton> :
                <FileButton id={id} file={{ source: 'message', itemId: row.id, path: href }}>{children}</FileButton>
            } }}>{row.text}</Markdown>}
      {row.type === 'agentMessage' && !running && row.interaction &&
        <Suspense fallback={<small className="muted">{uiText("正在加载记录…", "Loading history…")}</small>}>
          <InteractionCard id={id} messageId={row.id} card={row.interaction} live={live}/>
        </Suspense>}
      {row.status === 'stopped' && <small>{uiText("已停止", "Stopped")}</small>}
      {['queued','paused'].includes(row.userMessageStatus ?? '') && <CancelQueued row={row} id={id} enabled={live && cancelQueued}/>}
      {live && user && canManage && ((withdraw && row.withdrawalAvailable) || (deleteUnreceived && row.deletionAvailable)) &&
        <EditUndelivered id={id} row={row} insert={insert} withdraw={withdraw} deleteUnreceived={deleteUnreceived}/>}
      {row.text && !running && <div className="message-actions">
        {live && canManage && changeRoute != null && row.turnId && row.type === 'agentMessage' && row.presentationRole === 'final_answer' &&
          ['complete','completed','succeeded','interrupted','cancelled','failed','stopped'].includes(row.turnStatus ?? '') &&
          <ReviewTurn id={id} itemId={row.id} route={changeRoute} turnId={row.turnId}/>}
        <CopyText text={row.text}/>
        {live && canManage && row.type === 'agentMessage' && row.presentationRole === 'final_answer' &&
          ['complete','completed','succeeded','interrupted','cancelled','failed'].includes(row.turnStatus ?? '') &&
          <ForkButton id={id} itemId={row.id}/>}
        <IconButton label={uiText("引用消息", "Quote message")} onClick={() => insert(row.text, true)}><Quote size={13}/></IconButton>
        {user && <IconButton label={uiText("再次编辑", "Edit again")} onClick={() => insert(row.text, false)}><PencilLine size={13}/></IconButton>}
      </div>}
    </article>}
  </div>
})

export function PlainMessage({text}:{text:string}) {
  return <div className="plain">{text}</div>
}

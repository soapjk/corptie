import { useMemo, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Gauge, X } from 'lucide-react'
import { rawID } from '../../../bridge/devices'
import type { Actions, Mention, Project, Session } from '../../../bridge/api'
import { Field, Modal, Status, useLoad } from '../../ui/common'

export const kindNames = { project: '项目', session: '会话', skill: '技能', mcp: 'MCP' } as const
const equal = (a: Mention, b: Mention) => a.targetType === b.targetType && a.targetId === b.targetId
type Candidate = Mention & { hint?: string }

export function Mentions({ id, projects, sessions, selected, pick, close }: {
  id: string; projects: Project[]; sessions: Session[]; selected: Mention[]; pick: (m: Mention) => void; close: () => void
}) {
  const [query, search] = useState('')
  const [type, filter] = useState<Mention['targetType']>()
  const [version, reload] = useState(0)
  const { value, error } = useLoad(() => window.desktop.abilities(id), id + '/' + version)
  const candidates = useMemo(() => {
    const result: Candidate[] = []
    for (const p of projects) if (p.id) result.push({ targetType: 'project', targetId: rawID(p.id), displayName: p.name })
    const names = new Map(projects.map(p => [p.id, p.name]))
    for (const s of sessions) if (s.id !== id) result.push({ targetType: 'session',
      targetId: rawID(s.logicalSessionId ?? s.id), displayName: s.title, hint: s.projectId ? names.get(s.projectId) : '聊天' })
    for (const item of value ?? []) if (item.available) result.push({ targetType: item.kind,
      targetId: item.id, displayName: item.name, hint: item.disabled ? '发送时启用' : '' })
    return result.filter(m => m.targetId.length <= 200 && m.displayName.length > 0 && m.displayName.length <= 200)
  }, [id, projects, sessions, value])
  const term = query.trim().toLocaleLowerCase()
  const matches = candidates.filter(m => (!type || m.targetType === type) && m.displayName.toLocaleLowerCase().includes(term))
  const [limit, show] = useState(30)
  return <Modal label="添加提及" close={close}>
    <Field value={query} onChange={v => { search(v); show(30) }} label="搜索项目、会话、技能或 MCP" autoFocus/>
    <div className="segmented mention-types">
      {([undefined, 'project','session','skill','mcp'] as const).map(t => <button key={t ?? 'all'}
        aria-pressed={t === type} onClick={() => { filter(t); show(30) }}>{t ? kindNames[t] : '全部'}</button>)}
    </div>
    <div className="mention-list">
      {matches.slice(0, limit).map(({ hint, ...m }) => <button key={m.targetType + '/' + m.targetId}
        disabled={selected.some(s => equal(s, m))} onClick={() => pick(m)}>
        <small>{kindNames[m.targetType]}</small><span>{m.displayName}</span>{hint && <small>{hint}</small>}</button>)}
      {matches.length > limit && <button onClick={() => show(limit + 30)}>显示更多</button>}
      {!matches.length && value && <p className="muted">没有匹配项</p>}
      {!value && <Status error={error && '技能和 MCP 列表读取失败'} retry={() => reload(v => v + 1)}/>}
    </div>
    <small className="muted">仅列出已加载的项目和会话。发送时会在当前会话启用所选技能或 MCP。</small>
  </Modal>
}

function Quota({ id, actions }: { id: string; actions: Actions }) {
  const [version, reload] = useState(0)
  const { value, error } = useLoad(() => window.desktop.usage(id), JSON.stringify([id, actions.provider, actions.model, version]))
  const ctx = value?.context
  const used = ctx?.usedPercent ?? (ctx?.usedTokens != null && ctx.contextWindow ? ctx.usedTokens / ctx.contextWindow * 100 : undefined)
  return <>
    {!value ? <Status error={error} retry={() => reload(v => v + 1)}/> : <>
      <div className="usage-line">上下文<span>{ctx?.usedTokens != null && ctx?.contextWindow ?
        ctx.usedTokens.toLocaleString() + ' / ' + ctx.contextWindow.toLocaleString() + ' tokens' : used != null ? used.toFixed(1) + '%' : '暂未提供'}</span></div>
      {used != null && <progress aria-label="上下文已使用" max={100} value={used}/>}
      {value.windows.map(({ minutes, usedPercent }, i) => <div key={i}>
        <div className="usage-line">{minutes ? (minutes % 1440 === 0 ? minutes / 1440 + ' 天' :
          minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟') : '账户额度'}
          <span>已用 {usedPercent.toFixed(1)}%</span></div>
        <progress aria-label="账户额度已使用" max={100} value={usedPercent}/>
      </div>)}
      {!value.windows.length && <small>当前 Provider 暂未提供账户额度。</small>}
    </>}
    <div className="usage-line">图片 / 语音通道<span>{actions.images ? '已开放' : '未开放'} / {actions.audio ? '已开放' : '未开放'}</span></div>
    <footer>实际语音支持取决于模型。已配对会话的权限及超级智能体模式由目标设备管理。</footer>
  </>
}
export function UsageButton({ id, actions, live }: { id: string; actions: Actions; live: boolean }) {
  return <Popover.Root>
    <Popover.Trigger className="icon" aria-label="用量与权限" title="用量与权限" disabled={!live}><Gauge size={16}/></Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="top" align="end" className="model-position" sideOffset={8}>
        <Popover.Popup className="model-popup quota">
          <div className="model-heading"><Popover.Title>用量与权限</Popover.Title>
            <span className="clip">{actions.provider}</span>
            <Popover.Close className="icon" aria-label="关闭用量"><X size={14}/></Popover.Close></div>
          {live ? <Quota id={id} actions={actions}/> : <p>等待设备重新连接</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

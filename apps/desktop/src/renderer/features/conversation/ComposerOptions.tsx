import { uiText } from '../../../bridge/locale'
import { useMemo, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Gauge, X } from 'lucide-react'
import { rawID } from '../../../bridge/devices'
import type { Actions, Mention, Project, Session } from '../../../bridge/api'
import { Field, Modal, Status, useLoad } from '../../ui/common'

export const kindNames = { project: uiText('项目', "Project"), session: uiText('会话', "Session"), skill: uiText('技能', "Skill"), mcp: 'MCP' } as const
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
      targetId: rawID(s.logicalSessionId ?? s.id), displayName: s.title, hint: s.projectId ? names.get(s.projectId) : uiText('聊天', "Chat") })
    for (const item of value ?? []) if (item.available) result.push({ targetType: item.kind,
      targetId: item.id, displayName: item.name, hint: item.disabled ? uiText('发送时启用', "Enable on send") : '' })
    return result.filter(m => m.targetId.length <= 200 && m.displayName.length > 0 && m.displayName.length <= 200)
  }, [id, projects, sessions, value])
  const term = query.trim().toLocaleLowerCase()
  const matches = candidates.filter(m => (!type || m.targetType === type) && m.displayName.toLocaleLowerCase().includes(term))
  const [limit, show] = useState(30)
  return <Modal label={uiText("添加提及", "Add mention")} close={close}>
    <Field value={query} onChange={v => { search(v); show(30) }} label={uiText("搜索项目、会话、技能或 MCP", "Search projects, sessions, Skills or MCPs")} autoFocus/>
    <div className="segmented mention-types">
      {([undefined, 'project','session','skill','mcp'] as const).map(t => <button key={t ?? 'all'}
        aria-pressed={t === type} onClick={() => { filter(t); show(30) }}>{t ? kindNames[t] : uiText('全部', "All")}</button>)}
    </div>
    <div className="mention-list">
      {matches.slice(0, limit).map(({ hint, ...m }) => <button key={m.targetType + '/' + m.targetId}
        disabled={selected.some(s => equal(s, m))} onClick={() => pick(m)}>
        <small>{kindNames[m.targetType]}</small><span>{m.displayName}</span>{hint && <small>{hint}</small>}</button>)}
      {matches.length > limit && <button onClick={() => show(limit + 30)}>{uiText("显示更多", "Show more")}</button>}
      {!matches.length && value && <p className="muted">{uiText("没有匹配项", "No matches")}</p>}
      {!value && <Status error={error && uiText('技能和 MCP 列表读取失败', "Unable to load Skills and MCPs")} retry={() => reload(v => v + 1)}/>}
    </div>
    <small className="muted">{uiText("仅列出已加载的项目和会话。发送时会在当前会话启用所选技能或 MCP。", "Only loaded projects and sessions are listed. Selected Skills and MCPs are enabled in this session when you send.")}</small>
  </Modal>
}

function Quota({ id, actions }: { id: string; actions: Actions }) {
  const [version, reload] = useState(0)
  const { value, error } = useLoad(() => window.desktop.usage(id), JSON.stringify([id, actions.provider, actions.model, version]))
  const ctx = value?.context
  const used = ctx?.usedPercent ?? (ctx?.usedTokens != null && ctx.contextWindow ? ctx.usedTokens / ctx.contextWindow * 100 : undefined)
  return <>
    {!value ? <Status error={error} retry={() => reload(v => v + 1)}/> : <>
      <div className="usage-line">{uiText("上下文", "Context")}<span>{ctx?.usedTokens != null && ctx?.contextWindow ?
        ctx.usedTokens.toLocaleString() + ' / ' + ctx.contextWindow.toLocaleString() + ' tokens' : used != null ? used.toFixed(1) + '%' : uiText('暂未提供', "Unavailable")}</span></div>
      {used != null && <progress aria-label={uiText("上下文已使用", "Context used")} max={100} value={used}/>}
      {value.windows.map(({ minutes, usedPercent }, i) => <div key={i}>
        <div className="usage-line">{minutes ? (minutes % 1440 === 0 ? minutes / 1440 + uiText(' 天', " d") :
          minutes % 60 === 0 ? minutes / 60 + uiText(' 小时', " h") : minutes + uiText(' 分钟', " min")) : uiText('账户额度', "Account quota")}
          <span>{uiText("已用", "Used")} {usedPercent.toFixed(1)}%</span></div>
        <progress aria-label={uiText("账户额度已使用", "Account quota used")} max={100} value={usedPercent}/>
      </div>)}
      {!value.windows.length && <small>{uiText("当前 Provider 暂未提供账户额度。", "Account quota is unavailable from this Provider.")}</small>}
    </>}
    <div className="usage-line">{uiText("图片 / 语音通道", "Image / voice")}<span>{actions.images ? uiText('已开放', "Enabled") : uiText('未开放', "Disabled")} / {actions.audio ? uiText('已开放', "Enabled") : uiText('未开放', "Disabled")}</span></div>
    <footer>{uiText("实际语音支持取决于模型。已配对会话的权限及超级智能体模式由目标设备管理。", "Voice support depends on the model. The target device manages permissions and super agent mode for paired sessions.")}</footer>
  </>
}
export function UsageButton({ id, actions, live }: { id: string; actions: Actions; live: boolean }) {
  return <Popover.Root>
    <Popover.Trigger className="icon" aria-label={uiText("用量与权限", "Usage and permissions")} title={uiText("用量与权限", "Usage and permissions")} disabled={!live}><Gauge size={16}/></Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="top" align="end" className="model-position" sideOffset={8}>
        <Popover.Popup className="model-popup quota">
          <div className="model-heading"><Popover.Title>{uiText("用量与权限", "Usage and permissions")}</Popover.Title>
            <span className="clip">{actions.provider}</span>
            <Popover.Close className="icon" aria-label={uiText("关闭用量", "Close usage")}><X size={14}/></Popover.Close></div>
          {live ? <Quota id={id} actions={actions}/> : <p>{uiText("等待设备重新连接", "Waiting for device to reconnect")}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

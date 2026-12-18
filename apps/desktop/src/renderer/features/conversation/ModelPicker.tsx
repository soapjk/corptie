import { reasoningWheel } from './reasoningWheel'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Check, ChevronDown, Cpu, X, Zap } from 'lucide-react'
import type { Actions, ModelField, ModelSettings, Selection } from '../../../bridge/api'
import { explain, Field, Status } from '../../ui/common'

const names = new Map(Object.entries({
  none: '关闭', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', auto: '自动'
}))
const levelName = (id: string) => names.get(id) ?? id
const fast = (id?: string) => id === 'fast' || id === 'priority'
const signature = (s: Selection) => JSON.stringify([s.model, s.reasoningLevel, s.serviceTier ?? 'default'])

type Props = { id: string; live: boolean; actions: Actions; active: string | null; disabled: boolean }
function Options({ id, actions, active, disabled }: Props) {
  const [settings, set] = useState<ModelSettings>()
  const [failure, fail] = useState('')
  const [saving, save] = useState(false)
  const [filter, search] = useState('')
  const [retry, refresh] = useState(0)
  const seen = useRef<string | undefined>(undefined)
  const submitting = useRef(false)
  const selected = signature(actions)
  const context = JSON.stringify([id, actions.provider, active, retry])
  const syncing = actions.configuring || saving
  // Fetch on demand only, never for a transcript delta. The other window
  // can change the selection or start a turn while this picker stays open.
  useEffect(() => {
    if (submitting.current || actions.configuring || seen.current === context + selected) return
    let current = true
    set(undefined)
    fail('')
    window.desktop.composer(id, null).then(value => {
      if (!current) return
      seen.current = context + signature(value.current)
      set(value)
    }, e => { if (current) fail(explain(e)) })
    return () => { current = false }
  }, [id, selected, context, actions.configuring])

  async function apply(field: ModelField, value: string) {
    if (!settings || submitting.current || disabled || syncing || settings.blocked[field] || settings.current[field] === value) return
    submitting.current = true
    save(true)
    fail('')
    try {
      const result = await window.desktop.composer(id, { field, value, revision: settings.revision })
      seen.current = context + signature(result.current)
      set(result)
      if (field === 'model') search('')
    } catch (e) {
      fail(/CONFIGURATION_CHANGED|SESSION_BUSY|ACCESS_DENIED|CAPABILITY_UNSUPPORTED/.test(String(e)) ? explain(e) :
        '未能确认更改结果。重试只会读取当前设置。')
      set(undefined)
    } finally { submitting.current = false; save(false) }
  }
  if (!settings) return <Status error={failure} retry={() => refresh(n => n + 1)}/>
  const { current, models, levels, tiers, blocked } = settings
  const matching = models.filter(m => (m.name + ' ' + m.id).toLowerCase().includes(filter.trim().toLowerCase()))
  const busy = disabled || syncing
  const reason = [blocked.model, levels.length ? blocked.reasoningLevel : undefined, tiers.length ? blocked.serviceTier : undefined]
    .find(r => r && r !== 'CAPABILITY_UNSUPPORTED')
  return <>
    {models.length > 6 && <Field value={filter} onChange={search} label="搜索模型"/>}
    <div className="model-options scroller" role="group" aria-label="模型">
      {matching.map(m => <button key={m.id} disabled={busy || !!blocked.model} aria-pressed={m.id === current.model}
        onClick={() => void apply('model',m.id)} title={m.id}>
        <span className="clip">{m.name}</span>{m.id === current.model && <Check size={14}/>}
      </button>)}
      {!matching.length && <p className="muted">{filter ? '没有匹配的模型' : '当前设备未提供模型列表'}</p>}
    </div>
    {levels.length > 0 && <div className="model-setting">
      <span>推理强度</span>
      <div className="segmented" role="group" aria-label="推理强度">
        {levels.map(value => <button key={value} disabled={busy || !!blocked.reasoningLevel}
          aria-pressed={current.reasoningLevel === value} onClick={() => void apply('reasoningLevel',value)}
          title={value}>{levelName(value)}</button>)}
      </div>
    </div>}
    {tiers.length > 0 && <div className="model-setting">
      <span>服务档位</span>
      <div className="segmented" role="group" aria-label="服务档位">
        {tiers.map(t => <button key={t.id} disabled={busy || !!blocked.serviceTier}
          aria-pressed={current.serviceTier === t.id} onClick={() => void apply('serviceTier',t.id)}>
          {fast(t.id) && <Zap size={12}/>}{fast(t.id) ? '快速' : t.id === 'default' ? '标准' : t.name}
        </button>)}
      </div>
    </div>}
    <footer role="status">
      {syncing ? '正在应用设置…' : reason ? explain(reason) :
        blocked.model && (!levels.length || blocked.reasoningLevel) && (!tiers.length || blocked.serviceTier) ?
          '当前会话仅支持查看配置。' : '更改从下一轮生效。'}
      {tiers.some(t => fast(t.id)) && !blocked.serviceTier && ' 快速模式可能消耗更多额度。'}
    </footer>
  </>
}

export function ModelPicker(props: Props) {
  const { actions, live, id, disabled, active } = props
  const trigger = useRef<HTMLButtonElement>(null)
  const [badgeState, display] = useState<{ levels: string[]; value?: string; error?: string }>({ levels: [] })
  const configuring = useRef(actions.configuring)
  const controller = useRef<ReturnType<typeof reasoningWheel> | undefined>(undefined)
  useLayoutEffect(() => { configuring.current = actions.configuring }, [actions.configuring])
  useLayoutEffect(() => {
    const button = trigger.current
    display({ levels: [] })
    if (!button || disabled || !live || !actions.composer) return
    const control = reasoningWheel(change => window.desktop.composer(id, change),
      (levels, value) => display({ levels, value }), error => display({ levels: [], error: explain(error) }))
    controller.current = control
    const allowed = () => !button.hasAttribute('data-popup-open') && (!configuring.current || control.busy)
    const hover = () => { if (allowed()) control.prepare() }
    const wheel = (event: WheelEvent) => { if (allowed()) control.wheel(event) }
    button.addEventListener('pointerenter', hover)
    button.addEventListener('wheel', wheel, { passive: false })
    return () => {
      control.dispose()
      controller.current = undefined
      button.removeEventListener('pointerenter', hover)
      button.removeEventListener('wheel', wheel)
    }
  }, [id, active, live, disabled, actions.composer, actions.provider, actions.model, actions.serviceTier])
  useLayoutEffect(() => {
    controller.current?.sync(actions.reasoningLevel)
    if (!controller.current?.busy) display(state => state.value ? { ...state, value: undefined } : state)
  }, [actions.reasoningLevel])
  const level = badgeState.value ?? actions.reasoningLevel
  const index = badgeState.levels.indexOf(level ?? '')
  const model = actions.model ?? actions.provider ?? (live ? '设备默认' : '连接中')
  const badge = <><Cpu size={14}/><span className="clip">{model}</span>
    {level && <span className="reasoning" data-short={levelName(level).length <= 2} aria-label={levelName(level)}>
      {index < 0 || badgeState.levels.length > 16 ? levelName(level) :
        <span className="level-strip" aria-hidden style={{ transform: 'translateY(-' + index * 16 + 'px)' }}>
          {badgeState.levels.map(value => <span key={value}>{levelName(value)}</span>)}
        </span>}
    </span>}
    {fast(actions.serviceTier) && <Zap size={12} aria-label="快速"/>}</>
  if (!actions.composer) return <span className="model" title="此设备未开放会话模型设置">{badge}</span>
  return <Popover.Root>
    <Popover.Trigger ref={trigger} className="model" aria-label="模型与推理" title={badgeState.error ?? model} disabled={!live}>
      {badge}<ChevronDown size={12}/>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="model-position" side="top" align="start" sideOffset={8}>
        <Popover.Popup className="model-popup">
          <div className="model-heading">
            <Popover.Title>模型与推理</Popover.Title>
            <span className="clip">{actions.provider}</span>
            <Popover.Close className="icon" aria-label="关闭模型选择"><X size={14}/></Popover.Close>
          </div>
          {live ? <Options {...props}/> : <p role="status">连接恢复后可更改模型。</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

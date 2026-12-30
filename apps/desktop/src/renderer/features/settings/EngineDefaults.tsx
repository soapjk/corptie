import { uiText } from '../../../bridge/locale'
import { permission } from '../../ui/SessionPermissions'
import { useEffect, useState } from 'react'
import type { Host } from '../../../bridge/api'
import type { CreationDefaults, BudgetDefaults, FoundationDefaults, PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { explain, Status } from '../../ui/common'

type Group = 'creation' | 'budget' | 'foundation'
type Choice = CreationDefaults['permissions']
type Model = Omit<CreationDefaults['value'], 'scenes'>
const names = { chat: uiText('聊天会话', "Chat session"), task: uiText('普通任务会话', "Task session"), childTask: uiText('子任务会话', "Subtask session"), shadow: uiText('影子任务会话', "Shadow task session"),
  projectChat: uiText('项目讨论会话', "Project discussion"), temporaryProcessing: uiText('临时处理会话', "Temporary session") }
type Scene = keyof typeof names
const scenes = Object.keys(names) as Scene[]
function Permissions({ value, scene, change }: { value?: Choice; scene?: string; change: (value: string) => void }) {
  return <select aria-label={(scene ?? uiText('设备默认', "Device default")) + uiText('权限', "Permission")} value={value?.sandbox ?? ''} onChange={e => change(e.target.value)}>
    {scene && <option value="">{uiText("设备默认权限", "Default permissions")}</option>}
    <option value="read-only">{uiText("只读", "Read Only")}</option><option value="workspace-write">{uiText("工作区可写", "Workspace Write")}</option>
    <option value="danger-full-access">{uiText("完全访问", "Full Access")}</option>
  </select>
}

function Models({ host, settings, selection, change, background = false }: {
  host: Host; settings: CreationDefaults; selection: Model; change: (next: Model) => void; background?: boolean
}) {
  const [catalog, show] = useState<CreationDefaults>()
  const [error, fail] = useState('')
  const id = selection.providerId
  const provider = settings.providers.find(p => p.id === id)
  const loaded = catalog?.selectedProviderId === id ? catalog : undefined
  const model = loaded?.models.find(m => m.id === selection.model)
  useEffect(() => { fail('') }, [id])
  async function load() {
    if (!id || loaded) return
    try {
      const { creation } = await window.desktop.preferences(host.scope, { op: 'creation', providerId: id })
      if (!creation || creation.modelError) throw Error('MODEL_CATALOG_UNAVAILABLE')
      show(creation)
    } catch (e) { fail(explain(e)) }
  }
  return <>
    <select aria-label="Provider" value={id ?? ''} onChange={e => change({ providerId: e.target.value || null })}>
      <option value="">{background ? uiText('请选择引擎', "Choose engine") : uiText('默认引擎', "Default engine")}</option>
      {settings.providers.filter(p => !background || p.supportsBackground).map(p =>
        <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}
    </select>
    {provider?.supportsModels && (!loaded ?
      <button type="button" onClick={load}>{selection.model || uiText('选择模型', "Choose model")} · {selection.reasoningLevel || uiText('默认推理', "Default reasoning")}</button> :
      <><select aria-label={uiText("模型", "Model")} value={selection.model ?? ''} onChange={e => change({ providerId: id, model: e.target.value || null })}>
        <option value="">{uiText("引擎默认模型", "Engine default model")}</option>
        {selection.model && !model && <option disabled value={selection.model}>{selection.model} {uiText("· 已不可用", "· Unavailable")}</option>}
        {loaded.models.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}
      </select>
      {model && provider.supportsReasoning && <select aria-label={uiText("推理强度", "Reasoning")} value={selection.reasoningLevel ?? ''}
        onChange={e => change({ ...selection, reasoningLevel: e.target.value || null })}>
        <option value="">{uiText("默认推理", "Default reasoning")}</option>{model.reasoningLevels.map(r => <option key={r}>{r}</option>)}
      </select>}
      {!background && model && provider.supportsServiceTier && <select aria-label={uiText("服务等级", "Service tier")} value={selection.serviceTier ?? 'default'}
        onChange={e => change({ ...selection, serviceTier: e.target.value as Model['serviceTier'] })}>
        <option value="default">{uiText("标准", "Standard")}</option>{model.serviceTiers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>}</>)}
    {error && <span role="alert">{error}</span>}
  </>
}

function Creation({ host, data, change }: { host: Host; data: CreationDefaults; change: (value: CreationDefaults) => void }) {
  const { scenes: saved = {}, ...task } = data.value
  function update(scene: Scene, next: Model) {
    if (scene !== 'task') return change({ ...data, value: { ...task, scenes: { ...saved, [scene]: next } } })
    change({ ...data, value: { ...next, scenes: { chat: task, childTask: task, projectChat: task, temporaryProcessing: task, ...saved } } })
  }
  return <>
    <section>{uiText("设备默认权限", "Default permissions")}<Permissions value={data.permissions} change={v => change({ ...data, permissions: permission(v as Choice['sandbox']) })}/></section>
    {scenes.map(scene => {
      const selection: Model = scene === 'task' ? task : saved[scene] ?? (scene === 'shadow' ? {} : task)
      const provider = data.providers.find(p => p.id === (selection.providerId || data.defaultProviderId))
      return <section key={scene} aria-label={names[scene]}>
        <strong>{names[scene]}</strong>
        <Models host={host} settings={data} selection={selection} change={next => update(scene, next)}/>
        {scene === 'shadow' ? <span>{uiText("未单独选择引擎时跟随主会话，权限始终跟随主会话", "Inherit the main session engine unless specified. Permissions always follow the main session.")}</span> :
          provider?.supportsPermissions || data.permissionOverrides[scene] ?
            <Permissions scene={names[scene]} value={data.permissionOverrides[scene]} change={v => {
              const overrides = { ...data.permissionOverrides }
              if (v) overrides[scene] = permission(v as Choice['sandbox'])
              else delete overrides[scene]
              change({ ...data, permissionOverrides: overrides })
            }}/> : <span>{uiText("引擎不支持权限设置", "This engine does not support permission settings.")}</span>}
      </section>
    })}
  </>
}

export function EngineDefaults({ host, revision, lock }: { host: Host; revision: number; lock: (value: boolean) => void }) {
  const [creation, setCreation] = useState<CreationDefaults>()
  const [budget, setBudget] = useState<BudgetDefaults>()
  const [baseline, initial] = useState<{ enabled: boolean; limit: number }>()
  const [foundation, setFoundation] = useState<FoundationDefaults>()
  const [secret, key] = useState<string>()
  const [dirty, edit] = useState<Group>()
  const [busy, wait] = useState(false)
  const [notice, report] = useState('')
  const [errors, errorsFor] = useState<Partial<Record<Group, string>>>({})
  const [refresh, reload] = useState(0)
  useEffect(() => { lock(!!dirty || busy); return () => lock(false) }, [dirty, busy, lock])
  function accept(data: PreferenceReply) {
    if (data.creation) setCreation(data.creation)
    if (data.budget) { setBudget(data.budget); initial({ enabled: data.budget.enabled, limit: data.budget.limit }) }
    if (data.foundation) { setFoundation(data.foundation); key(undefined) }
  }
  useEffect(() => {
    if (dirty || busy) return
    let live = true
    setCreation(undefined); setBudget(undefined); setFoundation(undefined)
    for (const op of ['creation','budget','foundation'] as const) {
      window.desktop.preferences(host.scope, { op }).then(result => {
        if (live) { accept(result); errorsFor(e => ({ ...e, [op]: undefined })) }
      }, error => { if (live) errorsFor(e => ({ ...e, [op]: explain(error) })) })
    }
    return () => { live = false }
  }, [host.scope, refresh, revision])
  function start(section: Group) { edit(section); report('') }
  function disabled(section: Group) {
    return busy || host.readOnly || (!!dirty && dirty !== section)
  }
  async function save() {
    let action: PreferenceAction
    if (dirty === 'creation' && creation) {
      const { revision, permissions, permissionOverrides, value } = creation
      action = { op: 'saveCreation', revision, permissions, permissionOverrides, value }
    } else if (dirty === 'budget' && budget && baseline) {
      action = { op: 'saveBudget', enabled: budget.enabled, limit: budget.limit, before: baseline }
    } else if (dirty === 'foundation' && foundation) {
      const { hasApiKey, ...value } = foundation.value
      action = { op: 'saveFoundation', revision: foundation.revision, value, apiKey: secret }
    } else return
    wait(true)
    try {
      const next = await window.desktop.preferences(host.scope, action)
      accept(next)
      edit(undefined)
      report(uiText('已保存到 ', "Saved to ") + host.name + (next.foundation?.refreshFailed ? uiText('，部分后台任务未能刷新', ", some background tasks could not refresh") : ''))
    } catch (e) { report(explain(e) + uiText(' 已保留修改。', " Edits preserved.")) } finally { wait(false) }
  }
  const bg = foundation?.value
  function background(fields: Partial<FoundationDefaults['value']>) {
    if (!foundation) return
    start('foundation')
    setFoundation({ ...foundation, value: { ...foundation.value, ...fields } })
  }
  return <div className="engine-defaults">
    <h3 className="subheading">{uiText("新会话默认模型与权限", "Default model and permissions for new sessions")}</h3>
    {creation ? <fieldset className="group" disabled={disabled('creation') || creation.readOnly}>
      <Creation host={host} data={creation} change={data => { start('creation'); setCreation(data) }}/>
    </fieldset> : <Status error={errors.creation}/>}
    <h3 className="subheading">{uiText("指令验证预算", "Verification budget per instruction")}</h3>
    {budget ? <fieldset className="group" disabled={disabled('budget') || budget.readOnly}><section>
      <label>{uiText("启用验证预算", "Enable verification budget")} <input type="checkbox" role="switch" checked={budget.enabled} onChange={e => {
        start('budget'); setBudget({ ...budget, enabled: e.target.checked })
      }}/></label>
      <label>{uiText("默认次数", "Default limit")} <input type="number" min={1} max={100} value={budget.limit} disabled={!budget.enabled}
        onChange={e => { start('budget'); setBudget({ ...budget, limit: Number(e.target.value) }) }}/></label>
      <span>{uiText("只影响新建预算", "Only affects new budgets")}</span>
    </section></fieldset> : <Status error={errors.budget}/>}
    <h3 className="subheading">{uiText("底层能力模型", "Background model")}</h3>
    {foundation && bg ? <fieldset className="group" disabled={disabled('foundation') || foundation.readOnly}>
      <section><select aria-label={uiText("模型来源", "Model source")} value={bg.mode} onChange={e => {
        key(undefined); background({ mode: e.target.value as typeof bg.mode, model: '', reasoning: '' })
      }}>
        <option value="default">{uiText("默认引擎", "Default engine")}</option><option value="provider">{uiText("指定引擎", "Specify engine")}</option>
        <option value="api" disabled={!foundation.canEditAPI}>{uiText("第三方 API", "Third-party API")}</option>
      </select>
      {bg.mode === 'provider' && creation && <Models background host={host} settings={creation}
        selection={{ providerId: bg.providerId, model: bg.model, reasoningLevel: bg.reasoning }}
        change={v => background({ providerId: v.providerId ?? '', model: v.model ?? '', reasoning: v.reasoningLevel ?? '' })}/>}
      {bg.mode === 'api' && foundation.canEditAPI && <>
        <label>{uiText("API 地址", "API URL")} <input value={bg.baseURL} onChange={e => background({ baseURL: e.target.value })}/></label>
        <label>{uiText("模型 ID", "Model ID")} <input value={bg.model} onChange={e => background({ model: e.target.value })}/></label>
        <label>{uiText("推理强度", "Reasoning")} <input value={bg.reasoning} onChange={e => background({ reasoning: e.target.value })}/></label>
        <label>{uiText("密钥", "Credential")} <input type="password" autoComplete="new-password" value={secret ?? ''} placeholder={bg.hasApiKey ? uiText('已保存', "Saved") : uiText('可选', "Optional")}
          onChange={e => { start('foundation'); key(e.target.value || undefined) }}/></label>
        {bg.hasApiKey && <button onClick={() => { start('foundation'); key('') }}>{secret === '' ? uiText('保存时清除密钥', "Clear key on save") : uiText('清除密钥', "Clear key")}</button>}
        <span>{uiText("后台任务文本将发送到此地址。更换地址会清除原密钥，除非输入新密钥。", "Background task text will be sent here. Changing the URL clears the old key unless you enter a new one.")}</span>
      </>}
      {bg.mode === 'api' && !foundation.canEditAPI && <span>{uiText("当前授权不能编辑第三方 API。", "You cannot edit third-party APIs.")}</span>}
      </section>
    </fieldset> : <Status error={errors.foundation}/>}
    {dirty && <section className="device-actions"><button className="primary" disabled={busy} onClick={save}>{uiText("保存到", "Save to ")} {host.name}</button>
      <button disabled={busy} onClick={() => { key(undefined); edit(undefined); reload(n => n + 1); report('') }}>{uiText("放弃并重新读取", "Discard and reload")}</button></section>}
    {notice && <p className="caption" role="status">{notice}</p>}
  </div>
}
